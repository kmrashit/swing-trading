import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import {
  calculateZerodhaCncBuyCharges,
  calculateZerodhaCncSellCharges,
} from "./charges.ts";
import {
  DEFAULT_SANDBOX_PATH,
  MAX_OPEN_POSITIONS,
  MAX_RISK_PCT,
  TOTAL_CAPITAL_INR,
  getIstParts,
  normalizeNseSymbol,
} from "./common.ts";
import { evaluateHoldGuard, type OpenTradeRecord } from "./hold_guard.ts";
import { calculatePositionSize } from "./sizing.ts";

export interface SandboxOpenPosition {
  trade_id: string;
  symbol: string;
  qty: number;
  entry_price: number;
  stop_loss: number;
  target: number;
  entry_date: string;
  buy_charges_inr: number;
  risk_inr: number;
  notes: string;
}

export interface SandboxClosedTrade {
  trade_id: string;
  symbol: string;
  qty: number;
  entry_date: string;
  exit_date: string;
  entry_price: number;
  exit_price: number;
  gross_pnl_inr: number;
  charges_inr: number;
  net_pnl_inr: number;
  r_multiple: number;
  days_held: number;
  exit_reason:
    | "STOP_LOSS_EXIT"
    | "TARGET_HIT"
    | "TIME_STOP_REVIEW"
    | "AI_SELL_TREND"
    | "MANUAL_EXIT";
}

export interface SandboxEquityPoint {
  date: string;
  equity_inr: number;
  cash_inr: number;
  open_count: number;
}

export interface SandboxPortfolio {
  started_at: string;
  starting_capital_inr: number;
  cash_inr: number;
  realized_gross_pnl_inr: number;
  total_charges_inr: number;
  realized_net_pnl_inr: number;
  open_positions: SandboxOpenPosition[];
  closed_trades: SandboxClosedTrade[];
  daily_equity: SandboxEquityPoint[];
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

export function createInitialSandboxPortfolio(now: Date = new Date()): SandboxPortfolio {
  const ist = getIstParts(now);
  return {
    started_at: ist.iso,
    starting_capital_inr: TOTAL_CAPITAL_INR,
    cash_inr: TOTAL_CAPITAL_INR,
    realized_gross_pnl_inr: 0,
    total_charges_inr: 0,
    realized_net_pnl_inr: 0,
    open_positions: [],
    closed_trades: [],
    daily_equity: [
      {
        date: ist.date,
        equity_inr: TOTAL_CAPITAL_INR,
        cash_inr: TOTAL_CAPITAL_INR,
        open_count: 0,
      },
    ],
  };
}

export function loadSandboxPortfolio(
  sandboxPath: string = DEFAULT_SANDBOX_PATH
): SandboxPortfolio {
  if (!existsSync(sandboxPath)) {
    const fresh = createInitialSandboxPortfolio();
    saveSandboxPortfolio(fresh, sandboxPath);
    return fresh;
  }
  return JSON.parse(readFileSync(sandboxPath, "utf-8")) as SandboxPortfolio;
}

export function saveSandboxPortfolio(
  portfolio: SandboxPortfolio,
  sandboxPath: string = DEFAULT_SANDBOX_PATH
): void {
  mkdirSync(dirname(sandboxPath), { recursive: true });
  const tmp = `${sandboxPath}.tmp`;
  writeFileSync(tmp, JSON.stringify(portfolio, null, 2) + "\n", "utf-8");
  renameSync(tmp, sandboxPath);
}

export function resetSandboxPortfolio(
  sandboxPath: string = DEFAULT_SANDBOX_PATH
): SandboxPortfolio {
  const fresh = createInitialSandboxPortfolio();
  saveSandboxPortfolio(fresh, sandboxPath);
  return fresh;
}

export function computeSandboxEquity(
  portfolio: SandboxPortfolio,
  ltpMap: Record<string, number> = {}
): {
  total_equity_inr: number;
  invested_market_value_inr: number;
  unrealized_gross_pnl_inr: number;
  compounding_max_risk_inr: number;
  compounding_slot_budget_inr: number;
} {
  let marketVal = 0;
  let costVal = 0;
  for (const pos of portfolio.open_positions) {
    const mark = ltpMap[pos.symbol] ?? pos.entry_price;
    marketVal += pos.qty * mark;
    costVal += pos.qty * pos.entry_price;
  }
  const totalEquity = round2(portfolio.cash_inr + marketVal);
  return {
    total_equity_inr: totalEquity,
    invested_market_value_inr: round2(marketVal),
    unrealized_gross_pnl_inr: round2(marketVal - costVal),
    compounding_max_risk_inr: round2(totalEquity * MAX_RISK_PCT),
    compounding_slot_budget_inr: round2(totalEquity / MAX_OPEN_POSITIONS),
  };
}

/** Opens a position inside an in-memory SandboxPortfolio without disk I/O. */
export function openPositionInPortfolio(
  portfolio: SandboxPortfolio,
  params: {
    symbol: string;
    entryPrice: number;
    stopLoss: number;
    target: number;
    entryDate?: string;
    notes?: string;
    ltpMap?: Record<string, number>;
  }
): {
  opened: boolean;
  reason: string;
  position?: SandboxOpenPosition;
  portfolio: SandboxPortfolio;
} {
  const symbol = normalizeNseSymbol(params.symbol);

  if (portfolio.open_positions.some((p) => p.symbol === symbol)) {
    return { opened: false, reason: `${symbol} already open in sandbox.`, portfolio };
  }
  if (portfolio.open_positions.length >= MAX_OPEN_POSITIONS) {
    return {
      opened: false,
      reason: `Max concurrent sandbox positions (${MAX_OPEN_POSITIONS}) reached.`,
      portfolio,
    };
  }

  const eq = computeSandboxEquity(portfolio, params.ltpMap);
  const sizing = calculatePositionSize({
    symbol,
    entryPrice: params.entryPrice,
    stopLoss: params.stopLoss,
    target: params.target,
    openPositionsCount: portfolio.open_positions.length,
    availableCashInr: portfolio.cash_inr,
    maxAllocationInr: eq.compounding_slot_budget_inr,
    maxRiskInr: eq.compounding_max_risk_inr,
  });

  if (!sizing.approved) {
    return { opened: false, reason: sizing.reason, portfolio };
  }

  const grossCost = round2(sizing.qty * params.entryPrice);
  const buyCharges = calculateZerodhaCncBuyCharges(grossCost).total_inr;
  let qty = sizing.qty;
  let actualBuyCharges = buyCharges;
  let actualCost = round2(grossCost + buyCharges);

  // If buy charges push total debit slightly over available cash, step down qty by 1 if > 1
  if (actualCost > portfolio.cash_inr && qty > 1) {
    qty -= 1;
    const adjGross = round2(qty * params.entryPrice);
    actualBuyCharges = calculateZerodhaCncBuyCharges(adjGross).total_inr;
    actualCost = round2(adjGross + actualBuyCharges);
  }
  if (actualCost > portfolio.cash_inr) {
    return {
      opened: false,
      reason: `Insufficient sandbox cash ₹${portfolio.cash_inr.toFixed(2)} for ₹${actualCost.toFixed(2)} (incl. fees).`,
      portfolio,
    };
  }

  const entryDate = params.entryDate ?? getIstParts().date;
  const pos: SandboxOpenPosition = {
    trade_id: `SBX-${symbol.replace(/\.NS$/, "")}-${Date.now()}`,
    symbol,
    qty,
    entry_price: round2(params.entryPrice),
    stop_loss: round2(params.stopLoss),
    target: round2(params.target),
    entry_date: entryDate,
    buy_charges_inr: actualBuyCharges,
    risk_inr: round2(qty * (params.entryPrice - params.stopLoss)),
    notes: (params.notes ?? "").trim(),
  };

  portfolio.cash_inr = round2(portfolio.cash_inr - actualCost);
  portfolio.total_charges_inr = round2(portfolio.total_charges_inr + actualBuyCharges);
  portfolio.open_positions.push(pos);

  return {
    opened: true,
    reason: `Opened ${qty} ${symbol} @ ₹${pos.entry_price.toFixed(2)} (buy charges ₹${actualBuyCharges.toFixed(2)})`,
    position: pos,
    portfolio,
  };
}

export function openSandboxPosition(params: {
  symbol: string;
  entryPrice: number;
  stopLoss: number;
  target: number;
  entryDate?: string;
  notes?: string;
  ltpMap?: Record<string, number>;
  sandboxPath?: string;
}): {
  opened: boolean;
  reason: string;
  position?: SandboxOpenPosition;
  portfolio: SandboxPortfolio;
} {
  const sandboxPath = params.sandboxPath ?? DEFAULT_SANDBOX_PATH;
  const portfolio = loadSandboxPortfolio(sandboxPath);
  const res = openPositionInPortfolio(portfolio, params);
  if (res.opened) {
    saveSandboxPortfolio(portfolio, sandboxPath);
  }
  return res;
}

/** Closes a position inside an in-memory SandboxPortfolio without disk I/O. */
export function closePositionInPortfolio(
  portfolio: SandboxPortfolio,
  params: {
    symbol: string;
    exitPrice: number;
    exitReason: SandboxClosedTrade["exit_reason"];
    exitDate?: string;
    daysHeld?: number;
  }
): {
  closed: boolean;
  trade?: SandboxClosedTrade;
  portfolio: SandboxPortfolio;
} {
  const symbol = normalizeNseSymbol(params.symbol);
  const idx = portfolio.open_positions.findIndex((p) => p.symbol === symbol);
  if (idx < 0) {
    return { closed: false, portfolio };
  }

  const pos = portfolio.open_positions[idx];
  const exitDate = params.exitDate ?? getIstParts().date;
  const proceeds = round2(pos.qty * params.exitPrice);
  const sellCharges = calculateZerodhaCncSellCharges(proceeds).total_inr;
  const totalCharges = round2(pos.buy_charges_inr + sellCharges);
  const grossPnl = round2((params.exitPrice - pos.entry_price) * pos.qty);
  const netPnl = round2(grossPnl - totalCharges);
  const rMult = pos.risk_inr > 0 ? round2(netPnl / pos.risk_inr) : 0;

  const trade: SandboxClosedTrade = {
    trade_id: pos.trade_id,
    symbol: pos.symbol,
    qty: pos.qty,
    entry_date: pos.entry_date,
    exit_date: exitDate,
    entry_price: pos.entry_price,
    exit_price: round2(params.exitPrice),
    gross_pnl_inr: grossPnl,
    charges_inr: totalCharges,
    net_pnl_inr: netPnl,
    r_multiple: rMult,
    days_held: params.daysHeld ?? 0,
    exit_reason: params.exitReason,
  };

  portfolio.open_positions.splice(idx, 1);
  portfolio.closed_trades.push(trade);
  portfolio.cash_inr = round2(portfolio.cash_inr + proceeds - sellCharges);
  portfolio.realized_gross_pnl_inr = round2(portfolio.realized_gross_pnl_inr + grossPnl);
  portfolio.total_charges_inr = round2(portfolio.total_charges_inr + sellCharges);
  portfolio.realized_net_pnl_inr = round2(portfolio.realized_net_pnl_inr + netPnl);

  return { closed: true, trade, portfolio };
}

export function closeSandboxPosition(params: {
  symbol: string;
  exitPrice: number;
  exitReason: SandboxClosedTrade["exit_reason"];
  exitDate?: string;
  daysHeld?: number;
  sandboxPath?: string;
}): {
  closed: boolean;
  trade?: SandboxClosedTrade;
  portfolio: SandboxPortfolio;
} {
  const sandboxPath = params.sandboxPath ?? DEFAULT_SANDBOX_PATH;
  const portfolio = loadSandboxPortfolio(sandboxPath);
  const res = closePositionInPortfolio(portfolio, params);
  if (res.closed) {
    saveSandboxPortfolio(portfolio, sandboxPath);
  }
  return res;
}

/**
 * Evaluates all open positions in an in-memory SandboxPortfolio against hold_guard without disk I/O.
 */
export function evaluatePortfolioExits(
  portfolio: SandboxPortfolio,
  params: {
    ltpMap: Record<string, number>;
    asOfDate?: string;
  }
): {
  closed_trades: SandboxClosedTrade[];
  portfolio: SandboxPortfolio;
} {
  const asOfDate = params.asOfDate ?? getIstParts().date;
  const closed: SandboxClosedTrade[] = [];

  for (const pos of [...portfolio.open_positions]) {
    const ltp = params.ltpMap[pos.symbol];
    if (ltp === undefined) continue;

    const record: OpenTradeRecord = {
      trade_id: pos.trade_id,
      symbol: pos.symbol,
      qty: pos.qty,
      entry_price: pos.entry_price,
      stop_loss: pos.stop_loss,
      target: pos.target,
      entry_date: pos.entry_date,
    };
    const decision = evaluateHoldGuard(record, ltp, asOfDate);
    if (!decision.allow_sell_evaluation) continue;

    if (
      decision.action === "STOP_LOSS_EXIT" ||
      decision.action === "TARGET_HIT" ||
      decision.action === "TIME_STOP_REVIEW"
    ) {
      const res = closePositionInPortfolio(portfolio, {
        symbol: pos.symbol,
        exitPrice: ltp,
        exitReason: decision.action,
        exitDate: asOfDate,
        daysHeld: decision.trading_days_held,
      });
      if (res.closed && res.trade) {
        closed.push(res.trade);
      }
    }
  }

  return { closed_trades: closed, portfolio };
}

/**
 * Evaluates all open sandbox positions against hold_guard (STOP_LOSS immediate,
 * TARGET_HIT / TIME_STOP_REVIEW after >=3 trading days) and auto-closes breached exits.
 */
export function evaluateSandboxExits(params: {
  ltpMap: Record<string, number>;
  asOfDate?: string;
  sandboxPath?: string;
}): {
  closed_trades: SandboxClosedTrade[];
  portfolio: SandboxPortfolio;
} {
  const sandboxPath = params.sandboxPath ?? DEFAULT_SANDBOX_PATH;
  const portfolio = loadSandboxPortfolio(sandboxPath);
  const res = evaluatePortfolioExits(portfolio, params);
  if (res.closed_trades.length > 0) {
    saveSandboxPortfolio(portfolio, sandboxPath);
  }
  return res;
}

/** Records daily equity in an in-memory SandboxPortfolio without disk I/O. */
export function recordDailyEquityInPortfolio(
  portfolio: SandboxPortfolio,
  ltpMap: Record<string, number>,
  dateStr: string = getIstParts().date
): SandboxPortfolio {
  const eq = computeSandboxEquity(portfolio, ltpMap);
  const point: SandboxEquityPoint = {
    date: dateStr,
    equity_inr: eq.total_equity_inr,
    cash_inr: portfolio.cash_inr,
    open_count: portfolio.open_positions.length,
  };

  const existingIdx = portfolio.daily_equity.findIndex((d) => d.date === dateStr);
  if (existingIdx >= 0) {
    portfolio.daily_equity[existingIdx] = point;
  } else {
    portfolio.daily_equity.push(point);
  }
  return portfolio;
}

export function recordSandboxDailyEquity(
  ltpMap: Record<string, number>,
  dateStr: string = getIstParts().date,
  sandboxPath: string = DEFAULT_SANDBOX_PATH
): SandboxPortfolio {
  const portfolio = loadSandboxPortfolio(sandboxPath);
  recordDailyEquityInPortfolio(portfolio, ltpMap, dateStr);
  saveSandboxPortfolio(portfolio, sandboxPath);
  return portfolio;
}

export function formatSandboxSummaryHtml(
  ltpMap: Record<string, number> = {},
  asOfDate: string = getIstParts().date,
  sandboxPath: string = DEFAULT_SANDBOX_PATH
): string {
  const p = loadSandboxPortfolio(sandboxPath);
  const eq = computeSandboxEquity(p, ltpMap);
  const totalReturnInr = round2(eq.total_equity_inr - p.starting_capital_inr);
  const totalReturnPct = round2((totalReturnInr / p.starting_capital_inr) * 100);
  const wins = p.closed_trades.filter((t) => t.net_pnl_inr > 0).length;
  const winRate = p.closed_trades.length ? round2((wins / p.closed_trades.length) * 100) : 0;

  const esc = (s: unknown): string =>
    String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  const signedInr = (n: number): string => `${n >= 0 ? "+" : "-"}₹${Math.abs(n).toFixed(2)}`;
  const signedPct = (n: number): string => `${n >= 0 ? "+" : ""}${n.toFixed(2)}%`;

  const lines = [
    `<b>🧪 Sandbox Compounding Portfolio</b> (${esc(asOfDate)})`,
    `Total Equity: <b>₹${eq.total_equity_inr.toFixed(2)}</b> (${signedInr(totalReturnInr)}, <b>${signedPct(totalReturnPct)}</b>)`,
    `Cash: ₹${p.cash_inr.toFixed(2)} | Slots: <b>${p.open_positions.length}/${MAX_OPEN_POSITIONS}</b>`,
    `Next Trade Caps: Risk <b>₹${eq.compounding_max_risk_inr.toFixed(2)}</b> (2%) | Slot ₹${eq.compounding_slot_budget_inr.toFixed(2)}`,
    `Closed Trades: ${p.closed_trades.length} (${winRate}% win) | Realized Net: <b>${signedInr(p.realized_net_pnl_inr)}</b> | Fees Paid: ₹${p.total_charges_inr.toFixed(2)}`,
  ];

  if (p.open_positions.length === 0) {
    lines.push("\n<b>Open Sandbox Positions:</b> None.");
  } else {
    lines.push("\n<b>Open Sandbox Positions:</b>");
    for (const pos of p.open_positions) {
      const ltp = ltpMap[pos.symbol] ?? pos.entry_price;
      const gross = (ltp - pos.entry_price) * pos.qty;
      const estSellFee = calculateZerodhaCncSellCharges(pos.qty * ltp).total_inr;
      const netEst = gross - pos.buy_charges_inr - estSellFee;
      const guard = evaluateHoldGuard(
        {
          trade_id: pos.trade_id,
          symbol: pos.symbol,
          qty: pos.qty,
          entry_price: pos.entry_price,
          stop_loss: pos.stop_loss,
          target: pos.target,
          entry_date: pos.entry_date,
        },
        ltp,
        asOfDate
      );
      lines.push(
        `• <b>${esc(pos.symbol)}</b> — ${pos.qty} @ ₹${pos.entry_price.toFixed(2)} | LTP <b>₹${ltp.toFixed(2)}</b>\n` +
          `  Est. Net P&amp;L: <b>${signedInr(netEst)}</b> | Held: ${guard.trading_days_held}d | SL ₹${pos.stop_loss.toFixed(2)} | Tgt ₹${pos.target.toFixed(2)}`
      );
    }
  }
  return lines.join("\n");
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      sandbox: { type: "string", default: DEFAULT_SANDBOX_PATH },
      reset: { type: "boolean", default: false },
    },
  });
  if (values.reset) {
    console.log(JSON.stringify(resetSandboxPortfolio(values.sandbox), null, 2));
  } else {
    console.log(JSON.stringify(loadSandboxPortfolio(values.sandbox), null, 2));
  }
}
