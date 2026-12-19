import { parseArgs } from "node:util";
import { DEFAULT_DB_PATH, DEFAULT_WATCHLIST_PATH, TOTAL_CAPITAL_INR } from "./common.ts";
import { DuckDBClient, loadCandlesBySymbol } from "./db.ts";
import { loadWatchlist } from "./ingest_eod.ts";
import { calculatePositionSize, countOpenPositions, formatCncTicket } from "./sizing.ts";
import { computeRsi, mean, round2, stddev } from "./utils/math.ts";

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

/** Evaluates Volatility Contraction / Bollinger Band Squeeze breakout inside an uptrend. */
export function evaluateVcpSqueezeCandles(params: {
  symbol: string;
  candles: DailyCandle[];
  openPositionsCount?: number;
  availableCashInr?: number;
  minVolRatio?: number;
}): ScanCandidate | null {
  const { candles, symbol } = params;
  if (candles.length < 60) return null;

  const closes = candles.map((c) => Number(c.close));
  const highs = candles.map((c) => Number(c.high));
  const lows = candles.map((c) => Number(c.low));
  const volumes = candles.map((c) => Number(c.volume));
  const n = candles.length;

  const latest = candles[n - 1];
  const latestClose = closes[n - 1];
  const latestOpen = Number(latest.open);
  const latestVol = volumes[n - 1];

  const dma20 = mean(closes.slice(-20));
  const dma50 = mean(closes.slice(-50));
  if (!(latestClose > dma50 && dma20 >= dma50 * 0.99)) return null;

  const bbWidthAt = (endExclusive: number): number => {
    const slice = closes.slice(endExclusive - 20, endExclusive);
    const m = mean(slice);
    return m > 0 ? ((4 * stddev(slice)) / m) * 100 : 999;
  };

  // Prior bar squeeze check (comparing against recent 40-bar BB width history)
  const priorBbWidth = bbWidthAt(n - 1);
  const bbHistory: number[] = [];
  for (let end = Math.max(20, n - 40); end <= n - 1; end++) {
    bbHistory.push(bbWidthAt(end));
  }
  const sortedBb = [...bbHistory].sort((a, b) => a - b);
  const p35Idx = Math.max(0, Math.floor(sortedBb.length * 0.35));
  const p35Bb = sortedBb[p35Idx];
  if (!(priorBbWidth <= p35Bb || priorBbWidth <= 10.0)) return null;

  // Short-term range contraction (5d avg range vs 20d avg range)
  const rangePct = (i: number) => (closes[i] > 0 ? (highs[i] - lows[i]) / closes[i] : 0);
  const avgRange5 = mean(
    Array.from({ length: 5 }, (_, k) => rangePct(n - 6 + k))
  );
  const avgRange20 = mean(
    Array.from({ length: 20 }, (_, k) => rangePct(n - 21 + k))
  );
  if (!(avgRange20 > 0 && avgRange5 <= avgRange20 * 0.9)) return null;

  // Expansion breakout above 10-day squeeze high on green candle + volume
  const prior10High = Math.max(...highs.slice(-11, -1));
  const prior10Low = Math.min(...lows.slice(-11, -1));
  if (!(latestClose > prior10High && latestClose > latestOpen)) return null;

  const avgVol20 = mean(volumes.slice(-21, -1));
  if (avgVol20 <= 0) return null;
  const volumeRatio = latestVol / avgVol20;
  if (volumeRatio < (params.minVolRatio ?? 1.2)) return null;

  const squeezeLow = Math.min(...lows.slice(-6));
  const structuralStop = Math.max(squeezeLow * 0.995, dma20 * 0.985);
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

  const prior15dHigh = Math.max(...highs.slice(-16, -1));
  const consolidationRangePct = ((prior10High - prior10Low) / latestClose) * 100;
  const breakoutPct = ((latestClose - prior10High) / prior10High) * 100;
  const score = round2(volumeRatio * 22 + Math.max(0, 12 - priorBbWidth) * 2 + breakoutPct * 4);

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

/** Evaluates RSI(2) mean-reversion bounce inside a healthy uptrend (above 50-DMA). */
export function evaluateRsi2ReversionCandles(params: {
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
  const n = candles.length;

  const latest = candles[n - 1];
  const latestClose = closes[n - 1];
  const latestOpen = Number(latest.open);
  const prevClose = closes[n - 2];
  const latestVol = volumes[n - 1];

  const dma20 = mean(closes.slice(-20));
  const dma50 = mean(closes.slice(-50));
  if (!(latestClose > dma50)) return null;
  if (n >= 60) {
    const dma50Prev10 = mean(closes.slice(-60, -10));
    if (dma50 < dma50Prev10 * 0.995) return null;
  }

  // Buy dips, not extended highs
  if (latestClose > dma20 * 1.01) return null;

  const rsiNow = computeRsi(closes, 2);
  const rsiPrev = computeRsi(closes.slice(0, -1), 2);
  const rsiPrev2 = computeRsi(closes.slice(0, -2), 2);
  if (rsiNow === null || rsiPrev === null || rsiPrev2 === null) return null;

  const washedOutRsi = Math.min(rsiPrev, rsiPrev2);
  if (washedOutRsi > 15) return null;

  // Reversal confirmation: green candle closing higher and RSI turning up
  if (!(latestClose > latestOpen && latestClose > prevClose && rsiNow > rsiPrev)) return null;

  const avgVol20 = mean(volumes.slice(-21, -1));
  if (avgVol20 <= 0) return null;
  const volumeRatio = latestVol / avgVol20;
  if (volumeRatio < (params.minVolRatio ?? 0.85)) return null;

  const recent3Low = Math.min(...lows.slice(-3));
  const stopLoss = round2(Math.min(recent3Low * 0.992, latestClose * 0.972));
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

  const prior15dHigh = Math.max(...highs.slice(-16, -1));
  const prior15dLow = Math.min(...lows.slice(-16, -1));
  const consolidationRangePct = ((prior15dHigh - prior15dLow) / latestClose) * 100;
  const bouncePct = ((latestClose - prevClose) / prevClose) * 100;
  const score = round2(Math.max(0, 30 - washedOutRsi) * 1.5 + volumeRatio * 15 + bouncePct * 4);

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

/** Evaluates Bull Flag / Momentum continuation after a strong impulse leg and tight drift. */
export function evaluateFlagMomentumCandles(params: {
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
  const n = candles.length;

  const latest = candles[n - 1];
  const latestClose = closes[n - 1];
  const latestOpen = Number(latest.open);
  const latestVol = volumes[n - 1];

  const dma20 = mean(closes.slice(-20));
  const dma50 = mean(closes.slice(-50));
  if (!(latestClose > dma20 && dma20 > dma50)) return null;

  // Impulse ("flagpole"): strong leg up prior to the tight 5-day flag
  const poleHigh = Math.max(...highs.slice(-16, -4));
  const poleLow = Math.min(...lows.slice(-26, -6));
  if (poleLow <= 0) return null;
  const poleGainPct = ((poleHigh - poleLow) / poleLow) * 100;
  if (poleGainPct < 7.0) return null;

  // Tight low-volume 5-day flag consolidation above support
  const flagHigh = Math.max(...highs.slice(-6, -1));
  const flagLow = Math.min(...lows.slice(-6, -1));
  const flagRangePct = ((flagHigh - flagLow) / latestClose) * 100;
  if (flagRangePct > 9.0) return null;
  if (!(flagLow >= dma20 * 0.98 && flagLow >= poleHigh * 0.9)) return null;

  const avgVol20 = mean(volumes.slice(-21, -1));
  if (avgVol20 <= 0) return null;
  const flagAvgVol = mean(volumes.slice(-6, -1));
  if (flagAvgVol > avgVol20 * 1.05) return null;

  // Breakout above flag high on green candle + volume expansion
  if (!(latestClose > flagHigh && latestClose > latestOpen)) return null;
  const volumeRatio = latestVol / avgVol20;
  if (volumeRatio < (params.minVolRatio ?? 1.15)) return null;

  const stopLoss = round2(Math.min(flagLow * 0.995, latestClose * 0.975));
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

  const prior15dHigh = Math.max(...highs.slice(-16, -1));
  const score = round2(poleGainPct * 2 + volumeRatio * 20 + Math.max(0, 10 - flagRangePct) * 2);

  return {
    symbol,
    as_of_date: String(latest.date),
    close: round2(latestClose),
    dma20: round2(dma20),
    dma50: round2(dma50),
    volume_ratio: round2(volumeRatio),
    consolidation_range_pct: round2(flagRangePct),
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

export type ScanStrategy =
  | "breakout"
  | "pullback"
  | "vcp_squeeze"
  | "rsi2_reversion"
  | "flag_momentum";

export function runEodScan(params: {
  db: DuckDBClient;
  symbols: string[];
  topN?: number;
  availableCashInr?: number;
  minVolRatio?: number;
  strategy?: ScanStrategy;
}): ScanCandidate[] {
  const openCount = countOpenPositions(params.db);
  const candlesBySymbol = loadCandlesBySymbol(params.db, params.symbols);
  const evaluatorMap = {
    breakout: evaluateSymbolCandles,
    pullback: evaluatePullbackCandles,
    vcp_squeeze: evaluateVcpSqueezeCandles,
    rsi2_reversion: evaluateRsi2ReversionCandles,
    flag_momentum: evaluateFlagMomentumCandles,
  } as const;
  const evaluator = evaluatorMap[params.strategy ?? "breakout"];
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
