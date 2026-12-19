import { parseArgs } from "node:util";
import {
  calculateZerodhaCncBuyCharges,
  calculateZerodhaCncSellCharges,
} from "../../../../scripts/charges.ts";
import {
  DEFAULT_DB_PATH,
  MAX_HOLD_DAYS,
  MAX_OPEN_POSITIONS,
  MIN_HOLD_DAYS,
  TARGET_ALLOCATION_INR,
  TOTAL_CAPITAL_INR,
} from "../../../../scripts/common.ts";
import { DuckDBClient, loadCandlesBySymbol } from "../../../../scripts/db.ts";
import {
  evaluateFlagMomentumCandles,
  evaluatePullbackCandles,
  evaluateRsi2ReversionCandles,
  evaluateSymbolCandles,
  evaluateVcpSqueezeCandles,
} from "../../../../scripts/eod_scan.ts";

interface OpenPosition {
  symbol: string;
  entry_date: string;
  entry_price: number;
  stop_loss: number;
  target: number;
  qty: number;
  risk_inr: number;
  buy_charges_inr: number;
  days_held: number;
}

export interface ClosedBacktestTrade {
  symbol: string;
  entry_date: string;
  exit_date: string;
  qty: number;
  entry_price: number;
  exit_price: number;
  gross_pnl_inr: number;
  charges_inr: number;
  pnl_inr: number;
  r_multiple: number;
  days_held: number;
  exit_reason: "STOP_LOSS" | "TARGET" | "TIME_STOP";
}

export interface BacktestSummary {
  starting_capital_inr: number;
  ending_equity_inr: number;
  gross_pnl_inr: number;
  total_charges_inr: number;
  total_pnl_inr: number;
  total_trades: number;
  wins: number;
  win_rate_pct: number;
  avg_r_multiple: number;
  max_drawdown_inr: number;
  open_positions_remaining: number;
  trades: ClosedBacktestTrade[];
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

export type BacktestStrategy =
  | "breakout"
  | "pullback"
  | "vcp_squeeze"
  | "rsi2_reversion"
  | "flag_momentum";

const ALL_BACKTEST_STRATEGIES: readonly BacktestStrategy[] = [
  "breakout",
  "pullback",
  "vcp_squeeze",
  "rsi2_reversion",
  "flag_momentum",
] as const;

const EVALUATOR_BY_STRATEGY = {
  breakout: evaluateSymbolCandles,
  pullback: evaluatePullbackCandles,
  vcp_squeeze: evaluateVcpSqueezeCandles,
  rsi2_reversion: evaluateRsi2ReversionCandles,
  flag_momentum: evaluateFlagMomentumCandles,
} as const;

export function runBacktest(params: {
  db: DuckDBClient;
  strategy?: BacktestStrategy;
  fromDate?: string;
  toDate?: string;
  maxHoldDays?: number;
  minHoldDays?: number;
  minVolRatio?: number;
  minBreadth20Pct?: number;
}): BacktestSummary {
  const strategy = params.strategy ?? "breakout";
  const maxHold = params.maxHoldDays ?? MAX_HOLD_DAYS;
  const minHold = params.minHoldDays ?? MIN_HOLD_DAYS;
  const minBreadth20Pct = params.minBreadth20Pct ?? 40;
  const bySymbol = loadCandlesBySymbol(params.db);
  const symbols = Array.from(bySymbol.keys()).sort();
  const allDatesSet = new Set<string>();
  const dateIndex = new Map<string, Map<string, number>>();

  for (const sym of symbols) {
    const rows = bySymbol.get(sym) ?? [];
    const idxMap = new Map<string, number>();
    rows.forEach((row, idx) => {
      const d = String(row.date);
      idxMap.set(d, idx);
      allDatesSet.add(d);
    });
    dateIndex.set(sym, idxMap);
  }

  const allDates = Array.from(allDatesSet).sort();
  let cash = TOTAL_CAPITAL_INR;
  let openPositions: OpenPosition[] = [];
  const closedTrades: ClosedBacktestTrade[] = [];
  const equityCurve: number[] = [TOTAL_CAPITAL_INR];

  const evalFn = EVALUATOR_BY_STRATEGY[strategy];

  for (const currentDate of allDates) {
    if (params.fromDate && currentDate < params.fromDate) continue;
    if (params.toDate && currentDate > params.toDate) break;
    const remaining: OpenPosition[] = [];
    for (const pos of openPositions) {
      const idx = dateIndex.get(pos.symbol)?.get(currentDate);
      if (idx === undefined) {
        remaining.push(pos);
        continue;
      }
      const bar = bySymbol.get(pos.symbol)![idx];
      pos.days_held += 1;

      const low = Number(bar.low);
      const high = Number(bar.high);
      const close = Number(bar.close);

      let exitPrice: number | null = null;
      let exitReason: ClosedBacktestTrade["exit_reason"] | null = null;

      // Hard stop-loss always checked immediately; target exits respect minHoldDays guard
      if (low <= pos.stop_loss) {
        exitPrice = pos.stop_loss;
        exitReason = "STOP_LOSS";
      } else if (pos.days_held >= minHold && high >= pos.target) {
        exitPrice = pos.target;
        exitReason = "TARGET";
      } else if (pos.days_held >= maxHold) {
        exitPrice = close;
        exitReason = "TIME_STOP";
      }

      if (exitPrice !== null && exitReason !== null) {
        const proceeds = pos.qty * exitPrice;
        const sellCharges = calculateZerodhaCncSellCharges(proceeds).total_inr;
        const totalCharges = round2(pos.buy_charges_inr + sellCharges);
        const grossPnl = (exitPrice - pos.entry_price) * pos.qty;
        const netPnl = grossPnl - totalCharges;
        cash += proceeds - sellCharges;
        const rMult = pos.risk_inr > 0 ? netPnl / pos.risk_inr : 0;
        closedTrades.push({
          symbol: pos.symbol,
          entry_date: pos.entry_date,
          exit_date: currentDate,
          qty: pos.qty,
          entry_price: round2(pos.entry_price),
          exit_price: round2(exitPrice),
          gross_pnl_inr: round2(grossPnl),
          charges_inr: totalCharges,
          pnl_inr: round2(netPnl),
          r_multiple: round2(rMult),
          days_held: pos.days_held,
          exit_reason: exitReason,
        });
      } else {
        remaining.push(pos);
      }
    }
    openPositions = remaining;

    // Market breadth check (% of evaluated symbols above 20-DMA)
    let breadthEvaluated = 0;
    let breadthAbove20 = 0;
    for (const sym of symbols) {
      const idx = dateIndex.get(sym)?.get(currentDate);
      if (idx === undefined || idx < 19) continue;
      breadthEvaluated += 1;
      const slice = bySymbol.get(sym)!.slice(idx - 19, idx + 1);
      const dma20 = slice.reduce((acc, c) => acc + Number(c.close), 0) / 20;
      if (Number(slice[19].close) > dma20) {
        breadthAbove20 += 1;
      }
    }
    const pctAbove20 = breadthEvaluated > 0 ? (breadthAbove20 / breadthEvaluated) * 100 : 0;

    if (pctAbove20 >= minBreadth20Pct && openPositions.length < MAX_OPEN_POSITIONS) {
      const openSyms = new Set(openPositions.map((p) => p.symbol));
      const dailyCandidates = [];
      for (const sym of symbols) {
        if (openSyms.has(sym)) continue;
        const idx = dateIndex.get(sym)?.get(currentDate);
        if (idx === undefined || idx < 50) continue;

        const window = bySymbol.get(sym)!.slice(0, idx + 1);
        const candidate = evalFn({
          symbol: sym,
          candles: window,
          openPositionsCount: openPositions.length,
          availableCashInr: Math.min(TARGET_ALLOCATION_INR, cash),
          minVolRatio: params.minVolRatio,
        });
        if (candidate) dailyCandidates.push(candidate);
      }

      dailyCandidates.sort((a, b) => b.score - a.score);
      for (const candidate of dailyCandidates) {
        if (openPositions.length >= MAX_OPEN_POSITIONS) break;
        const cost = candidate.qty * candidate.close;
        const buyCharges = calculateZerodhaCncBuyCharges(cost).total_inr;
        if (cost + buyCharges > cash) continue;
        cash -= cost + buyCharges;
        openPositions.push({
          symbol: candidate.symbol,
          entry_date: currentDate,
          entry_price: candidate.close,
          stop_loss: candidate.suggested_stop_loss,
          target: candidate.suggested_target,
          qty: candidate.qty,
          risk_inr: candidate.max_risk_inr,
          buy_charges_inr: buyCharges,
          days_held: 0,
        });
      }
    }

    let mtm = cash;
    for (const pos of openPositions) {
      const idx = dateIndex.get(pos.symbol)?.get(currentDate);
      const mark = idx !== undefined ? Number(bySymbol.get(pos.symbol)![idx].close) : pos.entry_price;
      mtm += pos.qty * mark;
    }
    equityCurve.push(mtm);
  }

  let peak = equityCurve[0];
  let maxDd = 0;
  for (const eq of equityCurve) {
    peak = Math.max(peak, eq);
    maxDd = Math.max(maxDd, peak - eq);
  }

  const wins = closedTrades.filter((t) => t.pnl_inr > 0).length;
  const grossPnl = closedTrades.reduce((acc, t) => acc + t.gross_pnl_inr, 0);
  const totalCharges = closedTrades.reduce((acc, t) => acc + t.charges_inr, 0);
  const totalPnl = closedTrades.reduce((acc, t) => acc + t.pnl_inr, 0);
  const avgR = closedTrades.length
    ? closedTrades.reduce((acc, t) => acc + t.r_multiple, 0) / closedTrades.length
    : 0;

  return {
    starting_capital_inr: TOTAL_CAPITAL_INR,
    ending_equity_inr: round2(equityCurve[equityCurve.length - 1]),
    gross_pnl_inr: round2(grossPnl),
    total_charges_inr: round2(totalCharges),
    total_pnl_inr: round2(totalPnl),
    total_trades: closedTrades.length,
    wins,
    win_rate_pct: closedTrades.length ? round2((wins / closedTrades.length) * 100) : 0,
    avg_r_multiple: round2(avgR),
    max_drawdown_inr: round2(maxDd),
    open_positions_remaining: openPositions.length,
    trades: closedTrades,
  };
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      db: { type: "string", default: DEFAULT_DB_PATH },
      strategy: { type: "string", default: "breakout" },
      "from-date": { type: "string" },
      "to-date": { type: "string" },
      "max-hold": { type: "string", default: String(MAX_HOLD_DAYS) },
      "min-hold": { type: "string", default: String(MIN_HOLD_DAYS) },
      "min-vol-ratio": { type: "string" },
      "min-breadth": { type: "string", default: "40" },
    },
  });

  const db = new DuckDBClient(values.db);
  const minVolRatio =
    values["min-vol-ratio"] !== undefined ? Number(values["min-vol-ratio"]) : undefined;
  const shared = {
    db,
    fromDate: values["from-date"],
    toDate: values["to-date"],
    maxHoldDays: Number(values["max-hold"]),
    minHoldDays: Number(values["min-hold"]),
    minVolRatio,
    minBreadth20Pct: Number(values["min-breadth"]),
  };

  if (values.strategy === "both") {
    const breakout = runBacktest({ ...shared, strategy: "breakout" });
    const pullback = runBacktest({ ...shared, strategy: "pullback" });
    console.log(JSON.stringify({ breakout, pullback }, null, 2));
  } else if (values.strategy === "all") {
    const out: Record<string, BacktestSummary> = {};
    for (const s of ALL_BACKTEST_STRATEGIES) {
      out[s] = runBacktest({ ...shared, strategy: s });
    }
    console.log(JSON.stringify(out, null, 2));
  } else {
    const raw = values.strategy as BacktestStrategy;
    const strategy: BacktestStrategy = ALL_BACKTEST_STRATEGIES.includes(raw)
      ? raw
      : "breakout";
    console.log(JSON.stringify(runBacktest({ ...shared, strategy }), null, 2));
  }
}
