import { parseArgs } from "node:util";
import { DEFAULT_DB_PATH, DEFAULT_WATCHLIST_PATH, TOTAL_CAPITAL_INR } from "./common.ts";
import { DuckDBClient, loadCandlesBySymbol } from "./db.ts";
import { loadWatchlist } from "./ingest_eod.ts";
import { calculatePositionSize, countOpenPositions, formatCncTicket } from "./sizing.ts";

export interface DailyCandle {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface ScanCandidate {
  symbol: string;
  as_of_date: string;
  close: number;
  dma20: number;
  dma50: number;
  volume_ratio: number;
  consolidation_range_pct: number;
  prior_15d_high: number;
  suggested_stop_loss: number;
  suggested_target: number;
  score: number;
  qty: number;
  position_value_inr: number;
  max_risk_inr: number;
  risk_reward_ratio: number;
  ticket: string;
}

const mean = (arr: number[]): number => arr.reduce((a, b) => a + b, 0) / arr.length;
const round2 = (n: number): number => Math.round(n * 100) / 100;

export function evaluateSymbolCandles(params: {
  symbol: string;
  candles: DailyCandle[];
  openPositionsCount?: number;
  availableCashInr?: number;
  minVolRatio?: number;
}): ScanCandidate | null {
  const { candles, symbol } = params;
  if (candles.length < 50) return null;

  const closes = candles.map((c) => Number(c.close));
  const highs = candles.map((c) => Number(c.high));
  const lows = candles.map((c) => Number(c.low));
  const volumes = candles.map((c) => Number(c.volume));

  const latest = candles[candles.length - 1];
  const latestClose = closes[closes.length - 1];
  const latestVol = volumes[volumes.length - 1];
  const dma20 = mean(closes.slice(-20));
  const dma50 = mean(closes.slice(-50));

  // Trend alignment: Price > 20-DMA > 50-DMA
  if (!(latestClose > dma20 && dma20 > dma50)) return null;

  // Prior 15-day consolidation breakout
  const priorHighs = highs.slice(-16, -1);
  const priorLows = lows.slice(-16, -1);
  const prior15dHigh = Math.max(...priorHighs);
  const prior15dLow = Math.min(...priorLows);
  if (latestClose <= prior15dHigh) return null;

  const consolidationRangePct = ((prior15dHigh - prior15dLow) / latestClose) * 100;
  if (consolidationRangePct > 15.0) return null;

  const volWindow = volumes.length >= 21 ? volumes.slice(-21, -1) : volumes.slice(0, -1);
  const avgVol20 = mean(volWindow);
  if (avgVol20 <= 0) return null;
  const volumeRatio = latestVol / avgVol20;
  if (volumeRatio < (params.minVolRatio ?? 1.25)) return null;

  const recent10dLow = Math.min(...lows.slice(-10));
  const structuralStop = Math.max(recent10dLow * 0.995, dma20 * 0.99);
  const stopLoss = round2(Math.min(structuralStop, latestClose * 0.97));
  const riskPerShare = latestClose - stopLoss;
  if (riskPerShare <= 0) return null;

  const target = round2(latestClose + 2.6 * riskPerShare);
  const sizing = calculatePositionSize({
    symbol,
    entryPrice: latestClose,
    stopLoss,
    target,
    openPositionsCount: params.openPositionsCount ?? 0,
    availableCashInr: params.availableCashInr ?? TOTAL_CAPITAL_INR,
  });
  if (!sizing.approved) return null;

  const breakoutStrengthPct = ((latestClose - prior15dHigh) / prior15dHigh) * 100;
  const tightnessBonus = Math.max(0, 15 - consolidationRangePct);
  const score = round2(volumeRatio * 25 + tightnessBonus + breakoutStrengthPct * 5);

  return {
    symbol,
    as_of_date: String(latest.date),
    close: round2(latestClose),
    dma20: round2(dma20),
    dma50: round2(dma50),
    volume_ratio: round2(volumeRatio),
    consolidation_range_pct: round2(consolidationRangePct),
    prior_15d_high: round2(prior15dHigh),
    suggested_stop_loss: stopLoss,
    suggested_target: target,
    score,
    qty: sizing.qty,
    position_value_inr: sizing.position_value_inr,
    max_risk_inr: sizing.max_risk_inr,
    risk_reward_ratio: sizing.risk_reward_ratio ?? 0,
    ticket: formatCncTicket(sizing),
  };
}

/** Evaluates whether a symbol shows a confirmed 20-DMA pullback bounce inside an active uptrend. */
export function evaluatePullbackCandles(params: {
  symbol: string;
  candles: DailyCandle[];
  openPositionsCount?: number;
  availableCashInr?: number;
  minVolRatio?: number;
}): ScanCandidate | null {
  const { candles, symbol } = params;
  if (candles.length < 55) return null;

  const closes = candles.map((c) => Number(c.close));
  const highs = candles.map((c) => Number(c.high));
  const lows = candles.map((c) => Number(c.low));
  const volumes = candles.map((c) => Number(c.volume));

  const latest = candles[candles.length - 1];
  const latestClose = closes[closes.length - 1];
  const latestOpen = Number(latest.open);
  const prevClose = closes[closes.length - 2];
  const latestVol = volumes[volumes.length - 1];

  const dma20 = mean(closes.slice(-20));
  const dma20Prev5 = mean(closes.slice(-25, -5));
  const dma50 = mean(closes.slice(-50));

  // Uptrend filter: rising 20-DMA above 50-DMA, price above 50-DMA
  if (!(dma20 > dma50 && dma20 > dma20Prev5 && latestClose > dma50)) return null;

  // Pullback to 20-DMA support within last 3 bars after an upswing
  const priorHighs = highs.slice(-16, -1);
  const priorLows = lows.slice(-16, -1);
  const prior15dHigh = Math.max(...priorHighs);
  const prior15dLow = Math.min(...priorLows);
  if (prior15dHigh <= dma20 * 1.015) return null;

  const minRecent3Low = Math.min(...lows.slice(-3));
  if (minRecent3Low > dma20 * 1.01) return null;
  if (latestClose < dma20 * 0.985) return null;

  // Bounce confirmation: green candle closing above previous close & >= 20-DMA
  if (!(latestClose > latestOpen && latestClose > prevClose && latestClose >= dma20)) return null;

  const avgVol20 = mean(volumes.slice(-21, -1));
  if (avgVol20 <= 0) return null;
  const volumeRatio = latestVol / avgVol20;
  if (volumeRatio < (params.minVolRatio ?? 0.9)) return null;

  const structuralStop = Math.min(minRecent3Low * 0.995, dma20 * 0.985);
  const stopLoss = round2(Math.min(structuralStop, latestClose * 0.975));
  const riskPerShare = latestClose - stopLoss;
  if (riskPerShare <= 0) return null;

  const target = round2(latestClose + 2.6 * riskPerShare);
  const sizing = calculatePositionSize({
    symbol,
    entryPrice: latestClose,
    stopLoss,
    target,
    openPositionsCount: params.openPositionsCount ?? 0,
    availableCashInr: params.availableCashInr ?? TOTAL_CAPITAL_INR,
  });
  if (!sizing.approved) return null;

  const consolidationRangePct = ((prior15dHigh - prior15dLow) / latestClose) * 100;
  const trendStrengthPct = ((dma20 - dma50) / dma50) * 100;
  const bounceStrengthPct = ((latestClose - prevClose) / prevClose) * 100;
  const score = round2(volumeRatio * 20 + trendStrengthPct * 3 + bounceStrengthPct * 5);

  return {
    symbol,
    as_of_date: String(latest.date),
    close: round2(latestClose),
    dma20: round2(dma20),
    dma50: round2(dma50),
    volume_ratio: round2(volumeRatio),
    consolidation_range_pct: round2(consolidationRangePct),
    prior_15d_high: round2(prior15dHigh),
    suggested_stop_loss: stopLoss,
    suggested_target: target,
    score,
    qty: sizing.qty,
    position_value_inr: sizing.position_value_inr,
    max_risk_inr: sizing.max_risk_inr,
    risk_reward_ratio: sizing.risk_reward_ratio ?? 0,
    ticket: formatCncTicket(sizing),
  };
}

export function runEodScan(params: {
  db: DuckDBClient;
  symbols: string[];
  topN?: number;
  availableCashInr?: number;
  minVolRatio?: number;
  strategy?: "breakout" | "pullback";
}): ScanCandidate[] {
  const openCount = countOpenPositions(params.db);
  const candlesBySymbol = loadCandlesBySymbol(params.db, params.symbols);
  const evaluator =
    params.strategy === "pullback" ? evaluatePullbackCandles : evaluateSymbolCandles;
  const candidates: ScanCandidate[] = [];

  for (const sym of params.symbols) {
    const rows = candlesBySymbol.get(sym) ?? [];
    const candidate = evaluator({
      symbol: sym,
      candles: rows,
      openPositionsCount: openCount,
      availableCashInr: params.availableCashInr ?? TOTAL_CAPITAL_INR,
      minVolRatio: params.minVolRatio,
    });
    if (candidate) candidates.push(candidate);
  }

  candidates.sort((a, b) => b.score - a.score);
  return candidates.slice(0, params.topN ?? 2);
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      db: { type: "string", default: DEFAULT_DB_PATH },
      watchlist: { type: "string", default: DEFAULT_WATCHLIST_PATH },
      top: { type: "string", default: "2" },
      cash: { type: "string", default: String(TOTAL_CAPITAL_INR) },
      "all-db": { type: "boolean", default: false },
    },
  });

  const db = new DuckDBClient(values.db);
  const symbols = values["all-db"]
    ? db.query<{ symbol: string }>("SELECT DISTINCT symbol FROM daily_ohlcv ORDER BY symbol").map((r) => String(r.symbol))
    : loadWatchlist(values.watchlist);

  const results = runEodScan({
    db,
    symbols,
    topN: Number(values.top),
    availableCashInr: Number(values.cash),
  });
  console.log(JSON.stringify(results, null, 2));
}
