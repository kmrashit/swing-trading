import { calculateZerodhaCncRoundTrip } from "./charges.ts";
import {
  MAX_OPEN_POSITIONS,
  MAX_RISK_INR,
  MIN_RISK_REWARD,
  TARGET_ALLOCATION_INR,
  TOTAL_CAPITAL_INR,
  normalizeNseSymbol,
} from "./common.ts";
import { DuckDBClient } from "./db.ts";

export interface PositionSizingResult {
  symbol: string;
  approved: boolean;
  reason: string;
  qty: number;
  entry_price: number;
  stop_loss: number;
  target: number | null;
  risk_per_share: number;
  reward_per_share: number | null;
  risk_reward_ratio: number | null;
  position_value_inr: number;
  max_risk_inr: number;
  estimated_charges_inr: number;
  net_risk_inr: number;
  net_reward_inr: number | null;
  net_risk_reward_ratio: number | null;
  open_positions_count: number;
  available_cash_inr: number;
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

export function formatCncTicket(result: PositionSizingResult): string {
  if (!result.approved) {
    return `REJECTED (${result.symbol}): ${result.reason} [Open positions: ${result.open_positions_count}/${MAX_OPEN_POSITIONS}]`;
  }
  const targetStr = result.target !== null ? `₹${result.target.toFixed(2)}` : "N/A";
  const rrStr =
    result.risk_reward_ratio !== null ? `1 : ${result.risk_reward_ratio.toFixed(2)}` : "N/A";
  const netRrStr =
    result.net_risk_reward_ratio !== null
      ? `1 : ${result.net_risk_reward_ratio.toFixed(2)}`
      : "N/A";

  return [
    "### CNC Order & GTT Ticket (Read-Only Suggestion)",
    `- **Symbol:** ${result.symbol} (NSE Cash \`CNC\`)`,
    `- **Qty:** ${result.qty} shares`,
    `- **Limit Entry:** ₹${result.entry_price.toFixed(2)} (Est. Value: ₹${result.position_value_inr.toFixed(2)})`,
    `- **GTT Stop-Loss:** ₹${result.stop_loss.toFixed(2)}`,
    `- **GTT Target:** ${targetStr} (Gross R:R ${rrStr} | Net R:R ${netRrStr})`,
    `- **Max ₹ Risk:** ₹${result.max_risk_inr.toFixed(2)} (Cap: ₹${MAX_RISK_INR.toFixed(2)}) | Est. Zerodha Fees: ~₹${result.estimated_charges_inr.toFixed(2)}`,
  ].join("\n");
}

export function countOpenPositions(db: DuckDBClient): number {
  const rows = db.query<{ cnt: number }>(
    "SELECT COUNT(*) AS cnt FROM trade_log WHERE UPPER(status) IN ('OPEN', 'ACTIVE')"
  );
  return rows.length > 0 ? Number(rows[0].cnt) : 0;
}

export function calculatePositionSize(params: {
  symbol: string;
  entryPrice: number;
  stopLoss: number;
  target?: number | null;
  openPositionsCount?: number;
  availableCashInr?: number;
  maxAllocationInr?: number;
  maxRiskInr?: number;
  minRr?: number;
}): PositionSizingResult {
  const normSymbol = normalizeNseSymbol(params.symbol);
  const entry = params.entryPrice;
  const stop = params.stopLoss;
  const target = params.target ?? null;
  const openCount = params.openPositionsCount ?? 0;
  const availableCash = params.availableCashInr ?? TOTAL_CAPITAL_INR;
  const maxAllocation = params.maxAllocationInr ?? TARGET_ALLOCATION_INR;
  const maxRisk = params.maxRiskInr ?? MAX_RISK_INR;
  const minRr = params.minRr ?? MIN_RISK_REWARD;

  if (entry <= 0 || stop <= 0) {
    throw new Error("entryPrice and stopLoss must be positive");
  }

  const baseFail = (reason: string, rr: number | null = null, rps = 0, rew: number | null = null): PositionSizingResult => ({
    symbol: normSymbol,
    approved: false,
    reason,
    qty: 0,
    entry_price: round2(entry),
    stop_loss: round2(stop),
    target: target !== null ? round2(target) : null,
    risk_per_share: round2(rps),
    reward_per_share: rew !== null ? round2(rew) : null,
    risk_reward_ratio: rr !== null ? round2(rr) : null,
    position_value_inr: 0,
    max_risk_inr: 0,
    estimated_charges_inr: 0,
    net_risk_inr: 0,
    net_reward_inr: null,
    net_risk_reward_ratio: null,
    open_positions_count: openCount,
    available_cash_inr: round2(availableCash),
  });

  if (stop >= entry) {
    return baseFail("Stop-loss must be strictly below entry_price for CNC long swing trades.");
  }

  const riskPerShare = entry - stop;
  let rewardPerShare: number | null = null;
  let rr: number | null = null;

  if (target !== null) {
    if (target <= entry) {
      return baseFail("Target must be strictly above entry_price.", 0, riskPerShare, target - entry);
    }
    rewardPerShare = target - entry;
    rr = rewardPerShare / riskPerShare;
    if (rr + 1e-9 < minRr) {
      return baseFail(
        `Risk-to-Reward 1:${rr.toFixed(2)} is below minimum 1:${minRr.toFixed(2)}.`,
        rr,
        riskPerShare,
        rewardPerShare
      );
    }
  }

  if (openCount >= MAX_OPEN_POSITIONS) {
    return baseFail(
      `Max concurrent positions (${MAX_OPEN_POSITIONS}) already open.`,
      rr,
      riskPerShare,
      rewardPerShare
    );
  }

  const effectiveBudget = Math.min(maxAllocation, Math.max(0, availableCash));
  const qtyByRisk = Math.floor(maxRisk / riskPerShare);
  const qtyByCapital = Math.floor(effectiveBudget / entry);
  const qty = Math.min(qtyByRisk, qtyByCapital);

  if (qty < 1) {
    const reason =
      qtyByCapital < 1
        ? `Share price ₹${entry.toFixed(2)} exceeds position budget ₹${effectiveBudget.toFixed(2)}.`
        : `Risk per share ₹${riskPerShare.toFixed(2)} exceeds max risk cap ₹${maxRisk.toFixed(2)} for 1 share.`;
    return baseFail(reason, rr, riskPerShare, rewardPerShare);
  }

  const posVal = round2(qty * entry);
  const grossRisk = round2(qty * riskPerShare);
  const rtAtTarget = calculateZerodhaCncRoundTrip(posVal, qty * (target ?? entry));
  const rtAtStop = calculateZerodhaCncRoundTrip(posVal, qty * stop);
  const netRisk = round2(grossRisk + rtAtStop.total_charges_inr);
  const netReward =
    rewardPerShare !== null ? round2(qty * rewardPerShare - rtAtTarget.total_charges_inr) : null;
  const netRr = netReward !== null && netRisk > 0 ? round2(netReward / netRisk) : null;

  if (netReward !== null && netReward <= 0) {
    return baseFail(
      `Expected gross profit ₹${(qty * (rewardPerShare ?? 0)).toFixed(2)} does not cover Zerodha CNC fees (~₹${rtAtTarget.total_charges_inr.toFixed(2)}).`,
      rr,
      riskPerShare,
      rewardPerShare
    );
  }

  return {
    symbol: normSymbol,
    approved: true,
    reason: "Approved within capital, 2% max risk, R:R, and net-of-fee bounds.",
    qty,
    entry_price: round2(entry),
    stop_loss: round2(stop),
    target: target !== null ? round2(target) : null,
    risk_per_share: round2(riskPerShare),
    reward_per_share: rewardPerShare !== null ? round2(rewardPerShare) : null,
    risk_reward_ratio: rr !== null ? round2(rr) : null,
    position_value_inr: posVal,
    max_risk_inr: grossRisk,
    estimated_charges_inr: rtAtTarget.total_charges_inr,
    net_risk_inr: netRisk,
    net_reward_inr: netReward,
    net_risk_reward_ratio: netRr,
    open_positions_count: openCount,
    available_cash_inr: round2(availableCash),
  };
}
