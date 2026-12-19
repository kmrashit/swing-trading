import {
  DEFAULT_JOURNAL_PATH,
  TARGET_ALLOCATION_INR,
  TOTAL_CAPITAL_INR,
  mapWithConcurrency,
  normalizeNseSymbol,
} from "../common.ts";
import { type DailyCandle } from "../eod_scan.ts";
import { calculatePositionSize } from "../sizing.ts";
import { mean, round2 } from "../utils/math.ts";
import { queryJournal } from "../../.agents/skills/trader-memory-core/scripts/journal.ts";
import { compactHeadlines, formatCompactBars } from "./candle_summary.ts";
import { DEFAULT_GEMINI_MODEL, callGemini, stripJsonFences } from "./gemini_client.ts";
import { fetchStockNewsHeadlines } from "./news_rss.ts";

export interface GeminiShortlistPick {
  symbol: string;
  reason: string;
}

export interface GeminiTenStockShortlistResult {
  used_ai: boolean;
  model: string;
  latency_ms: number;
  shortlist: GeminiShortlistPick[];
  fallback_reason?: string;
}

export type GeminiBuyVerdict = "BUY" | "WATCH" | "SKIP";

export interface GeminiTenStockFollowUpEval {
  symbol: string;
  rank: number;
  decision: GeminiBuyVerdict;
  confidence: number;
  news_summary: string;
  why_buy: string;
  risk_flags: string[];
  headlines: string[];
  close: number;
  stop_loss: number;
  target: number;
  qty: number;
  gross_rr: number;
  net_rr: number;
  sizing_approved: boolean;
  sizing_reason: string;
}

export interface GeminiTenStockFollowUpResult {
  used_ai: boolean;
  model: string;
  latency_ms: number;
  evaluations: GeminiTenStockFollowUpEval[];
  fallback_reason?: string;
}

function pctChange(fromVal: number, toVal: number): number {
  return fromVal > 0 ? Math.round(((toVal - fromVal) / fromVal) * 1000) / 10 : 0;
}

function round1(val: number): number {
  return Math.round(val * 10) / 10;
}

/**
 * Step 1 of Gemini-led research: sends compact universe snapshots of affordable NSE stocks
 * and asks Gemini to pick a shortlist of up to 10 swing candidates for deeper news analysis.
 */
export async function requestGeminiTenStockShortlist(params: {
  candlesBySymbol: Map<string, DailyCandle[]>;
  breadth: { regime: string; pct_above_20dma: number; pct_above_50dma: number; as_of_date: string | null };
  openSymbols: string[];
  maxSlotBudgetInr?: number;
  journalPath?: string;
  geminiFn?: typeof callGemini;
}): Promise<GeminiTenStockShortlistResult> {
  const maxSlotBudget = params.maxSlotBudgetInr ?? TARGET_ALLOCATION_INR;
  const openSet = new Set(params.openSymbols.map((s) => normalizeNseSymbol(s)));
  const universeLines: string[] = [];
  const eligibleSet = new Set<string>();

  for (const [symbol, candles] of params.candlesBySymbol.entries()) {
    if (candles.length < 50 || openSet.has(symbol)) continue;
    const closes = candles.map((c) => Number(c.close));
    const highs = candles.map((c) => Number(c.high));
    const lows = candles.map((c) => Number(c.low));
    const vols = candles.map((c) => Number(c.volume));
    const close = closes[closes.length - 1];
    if (close <= 0 || close > maxSlotBudget) continue;

    const dma20 = mean(closes.slice(-20));
    const dma50 = mean(closes.slice(-50));
    const avgVol20 = mean(vols.slice(-21, -1));
    const volRatio = avgVol20 > 0 ? round1(vols[vols.length - 1] / avgVol20) : 1;
    const prevClose = closes[closes.length - 2];
    const close5Back = closes[Math.max(0, closes.length - 6)];
    const close20Back = closes[Math.max(0, closes.length - 21)];
    const prior15High = Math.max(...highs.slice(-16, -1));
    const latestLow = lows[lows.length - 1];
    const latestHigh = highs[highs.length - 1];
    const barRange = Math.max(0.01, latestHigh - latestLow);

    eligibleSet.add(symbol);
    universeLines.push(
      [
        symbol.replace(/\.NS$/, ""),
        round1(close),
        pctChange(prevClose, close),
        pctChange(close5Back, close),
        pctChange(close20Back, close),
        pctChange(dma20, close),
        pctChange(dma50, close),
        volRatio,
        pctChange(prior15High, close),
        Math.round(((close - latestLow) / barRange) * 100),
      ].join("|")
    );
  }

  if (universeLines.length === 0) {
    return {
      used_ai: false,
      model: DEFAULT_GEMINI_MODEL,
      latency_ms: 0,
      shortlist: [],
      fallback_reason: "No affordable symbols with >=50 candles.",
    };
  }

  const recentLessons = queryJournal({
    journalPath: params.journalPath ?? DEFAULT_JOURNAL_PATH,
    limit: 4,
  });

  const meta: Record<string, unknown> = {
    regime: `${params.breadth.regime} (>20DMA:${params.breadth.pct_above_20dma}%, >50DMA:${params.breadth.pct_above_50dma}%)`,
    ...(params.openSymbols.length > 0
      ? { open: params.openSymbols.map((s) => s.replace(/\.NS$/, "")) }
      : {}),
    ...(recentLessons.length > 0
      ? { lessons: recentLessons.map((l) => l.summary.slice(0, 120)) }
      : {}),
  };

  const prompt =
    `NSE CNC Swing Analyst (3-15d, ₹${TOTAL_CAPITAL_INR} cap, max 2 slots).\n` +
    "From UNIVERSE (sym|c|1d%|5d%|20d%|vs20d%|vs50d%|volR|vs15h%|cir%), select a shortlist of EXACTLY 10 best swing candidates for news follow-up. Avoid sector overcrowding.\n" +
    'Return STRICT JSON: {"shortlist":[{"symbol":"SYM.NS","reason":"1-line why"}]}\n' +
    JSON.stringify(meta) +
    "\nUNIVERSE:\n" +
    universeLines.join("\n");

  const geminiFn = params.geminiFn ?? callGemini;
  const res = await geminiFn({
    prompt,
    jsonMode: true,
    maxOutputTokens: 900,
    timeoutMs: 25_000,
  });

  if (!res.ok) {
    return {
      used_ai: false,
      model: res.model,
      latency_ms: res.latency_ms,
      shortlist: [],
      fallback_reason: res.error ?? "Gemini unavailable",
    };
  }

  try {
    const parsed = JSON.parse(stripJsonFences(res.text)) as
      | { shortlist?: unknown[] }
      | unknown[];
    const arr = Array.isArray(parsed) ? parsed : parsed?.shortlist;
    if (!Array.isArray(arr)) {
      throw new Error("Expected shortlist array from Gemini.");
    }

    const seen = new Set<string>();
    const shortlist: GeminiShortlistPick[] = [];
    for (const item of arr) {
      if (!item || typeof item !== "object") continue;
      const row = item as Record<string, unknown>;
      if (typeof row.symbol !== "string") continue;
      const sym = normalizeNseSymbol(row.symbol);
      if (!eligibleSet.has(sym) || seen.has(sym)) continue;
      seen.add(sym);
      shortlist.push({
        symbol: sym,
        reason: String(row.reason ?? "").trim().slice(0, 180) || "Selected in top 10 shortlist.",
      });
      if (shortlist.length >= 10) break;
    }

    return {
      used_ai: shortlist.length > 0,
      model: res.model,
      latency_ms: res.latency_ms,
      shortlist,
      ...(shortlist.length === 0 ? { fallback_reason: "No valid watchlist symbols in Gemini shortlist." } : {}),
    };
  } catch (err) {
    return {
      used_ai: false,
      model: res.model,
      latency_ms: res.latency_ms,
      shortlist: [],
      fallback_reason: `Invalid shortlist JSON: ${String(err)}`,
    };
  }
}

/**
 * Computes deterministic CNC stop-loss, 1:2.6+ target, and risk-capped sizing for any candidate stock
 * so Gemini cannot invent prices or bypass ₹100 / 2% risk caps.
 */
export function buildDeterministicSwingTicket(params: {
  symbol: string;
  candles: DailyCandle[];
  openPositionsCount?: number;
  availableCashInr?: number;
  maxAllocationInr?: number;
  maxRiskInr?: number;
}): {
  close: number;
  dma20: number | null;
  dma50: number | null;
  vol_ratio: number | null;
  stop_loss: number;
  target: number;
  sizing: ReturnType<typeof calculatePositionSize>;
} | null {
  if (params.candles.length < 20) return null;
  const closes = params.candles.map((c) => Number(c.close));
  const lows = params.candles.map((c) => Number(c.low));
  const vols = params.candles.map((c) => Number(c.volume));
  const close = closes[closes.length - 1];
  if (close <= 0) return null;

  const dma20 = mean(closes.slice(-20));
  const dma50 = closes.length >= 50 ? mean(closes.slice(-50)) : null;
  const avgVol20 = vols.length >= 21 ? mean(vols.slice(-21, -1)) : mean(vols.slice(0, -1));
  const volRatio = avgVol20 > 0 ? round2(vols[vols.length - 1] / avgVol20) : null;

  const recent10Low = Math.min(...lows.slice(-10));
  const structuralStop =
    close >= dma20 ? Math.max(recent10Low * 0.995, dma20 * 0.99) : recent10Low * 0.995;
  const stopLoss = round2(Math.min(structuralStop, close * 0.97));
  const riskPerShare = close - stopLoss;
  if (riskPerShare <= 0) return null;

  const target = round2(close + 2.6 * riskPerShare);
  const sizing = calculatePositionSize({
    symbol: params.symbol,
    entryPrice: close,
    stopLoss,
    target,
    openPositionsCount: params.openPositionsCount ?? 0,
    availableCashInr: params.availableCashInr ?? TOTAL_CAPITAL_INR,
    maxAllocationInr: params.maxAllocationInr,
    maxRiskInr: params.maxRiskInr,
  });

  return {
    close: round2(close),
    dma20: round2(dma20),
    dma50: dma50 !== null ? round2(dma50) : null,
    vol_ratio: volRatio,
    stop_loss: stopLoss,
    target,
    sizing,
  };
}

/**
 * Step 2 of Gemini-led research: runs follow-up questions on the 10 shortlisted stocks
 * using recent Google News RSS headlines, 12-day candle shapes, and deterministic CNC sizing,
 * asking why we should buy each stock (or skip/watch).
 */
export async function followUpTenStocksWithNews(params: {
  shortlist: GeminiShortlistPick[];
  candlesBySymbol: Map<string, DailyCandle[]>;
  breadth: { regime: string; pct_above_20dma: number; pct_above_50dma: number; as_of_date: string | null };
  openSymbols: string[];
  availableCashInr: number;
  maxAllocationInr?: number;
  maxRiskInr?: number;
  journalPath?: string;
  newsBySymbol?: Record<string, string[]>;
  geminiFn?: typeof callGemini;
  fetchNewsFn?: typeof fetchStockNewsHeadlines;
}): Promise<GeminiTenStockFollowUpResult> {
  const picks = params.shortlist.slice(0, 10);
  if (picks.length === 0) {
    return {
      used_ai: false,
      model: DEFAULT_GEMINI_MODEL,
      latency_ms: 0,
      evaluations: [],
      fallback_reason: "Empty shortlist.",
    };
  }

  const fetchNewsFn = params.fetchNewsFn ?? fetchStockNewsHeadlines;
  let newsBySymbol = params.newsBySymbol;
  if (!newsBySymbol) {
    const fetched = await mapWithConcurrency(picks, 4, async (p) => ({
      symbol: p.symbol,
      headlines: await fetchNewsFn(p.symbol, 3),
    }));
    newsBySymbol = {};
    for (const f of fetched) newsBySymbol[f.symbol] = f.headlines;
  }

  const contextMap = new Map<
    string,
    {
      ticket: NonNullable<ReturnType<typeof buildDeterministicSwingTicket>>;
      headlines: string[];
    }
  >();
  const stockContexts: Array<Record<string, unknown>> = [];

  for (const p of picks) {
    const candles = params.candlesBySymbol.get(p.symbol) ?? [];
    const ticket = buildDeterministicSwingTicket({
      symbol: p.symbol,
      candles,
      openPositionsCount: params.openSymbols.length,
      availableCashInr: params.availableCashInr,
      maxAllocationInr: params.maxAllocationInr,
      maxRiskInr: params.maxRiskInr,
    });
    if (!ticket) continue;
    const headlines = newsBySymbol[p.symbol] ?? [];
    const promptNews = compactHeadlines(headlines, 3, 90);
    contextMap.set(p.symbol, { ticket, headlines });
    stockContexts.push({
      sym: p.symbol,
      pick_why: p.reason.slice(0, 100),
      c: ticket.close,
      dma20: ticket.dma20,
      dma50: ticket.dma50,
      volR: ticket.vol_ratio,
      sizing: {
        ok: ticket.sizing.approved,
        ...(ticket.sizing.approved ? {} : { why: ticket.sizing.reason }),
        qty: ticket.sizing.qty,
        sl: ticket.stop_loss,
        tgt: ticket.target,
        gRR: ticket.sizing.risk_reward_ratio,
        nRR: ticket.sizing.net_risk_reward_ratio,
      },
      bars: formatCompactBars(candles, 6),
      ...(promptNews.length > 0 ? { news: promptNews } : {}),
    });
  }

  if (stockContexts.length === 0) {
    return {
      used_ai: false,
      model: DEFAULT_GEMINI_MODEL,
      latency_ms: 0,
      evaluations: [],
      fallback_reason: "No shortlisted stocks had valid candle history.",
    };
  }

  const followPayload: Record<string, unknown> = {
    regime: `${params.breadth.regime} (>20DMA:${params.breadth.pct_above_20dma}%, >50DMA:${params.breadth.pct_above_50dma}%)`,
    ...(params.openSymbols.length > 0
      ? { open: params.openSymbols.map((s) => s.replace(/\.NS$/, "")) }
      : {}),
    candidates: stockContexts,
  };

  const prompt =
    "Follow-up on shortlisted NSE CNC swing candidates. bars=MM-DD|O|H|L|C|Vol|UW%|CIR%.\n" +
    "Per stock: 1) Note news catalysts/risks, 2) Why BUY now (factoring Zerodha CNC fees & nRR), 3) Rank 1(best)-10 & decide BUY (only if sizing.ok=true & no trap), WATCH, or SKIP.\n" +
    'Return STRICT JSON array: [{"symbol":"SYM.NS","rank":1,"decision":"BUY"|"WATCH"|"SKIP","confidence":1-10,"news_summary":"...","why_buy":"...","risk_flags":["..."]}]\n' +
    JSON.stringify(followPayload);

  const geminiFn = params.geminiFn ?? callGemini;
  const res = await geminiFn({
    prompt,
    jsonMode: true,
    maxOutputTokens: 1400,
    timeoutMs: 25_000,
  });

  if (!res.ok) {
    return {
      used_ai: false,
      model: res.model,
      latency_ms: res.latency_ms,
      evaluations: [],
      fallback_reason: res.error ?? "Gemini unavailable",
    };
  }

  try {
    const raw = JSON.parse(stripJsonFences(res.text)) as unknown;
    const arr = Array.isArray(raw) ? raw : (raw as { evaluations?: unknown[] })?.evaluations;
    if (!Array.isArray(arr)) {
      throw new Error("Expected JSON array from Gemini follow-up.");
    }

    const evaluations: GeminiTenStockFollowUpEval[] = [];
    const seen = new Set<string>();
    for (const item of arr) {
      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      if (typeof obj.symbol !== "string") continue;
      const sym = normalizeNseSymbol(obj.symbol);
      const ctx = contextMap.get(sym);
      if (!ctx || seen.has(sym)) continue;
      seen.add(sym);

      const rawDec = String(obj.decision ?? "WATCH").toUpperCase();
      let decision: GeminiBuyVerdict =
        rawDec === "BUY" || rawDec === "SKIP" || rawDec === "WATCH" ? rawDec : "WATCH";
      if (decision === "BUY" && !ctx.ticket.sizing.approved) {
        decision = "SKIP";
      }

      const confNum = Number(obj.confidence);
      const confidence = Number.isFinite(confNum)
        ? Math.max(1, Math.min(10, Math.round(confNum)))
        : 5;
      const rankNum = Number(obj.rank);
      const rank = Number.isFinite(rankNum)
        ? Math.max(1, Math.min(10, Math.round(rankNum)))
        : evaluations.length + 1;

      evaluations.push({
        symbol: sym,
        rank,
        decision,
        confidence,
        news_summary: String(obj.news_summary ?? "").trim().slice(0, 240) || "No material news cited.",
        why_buy: String(obj.why_buy ?? "").trim().slice(0, 260) || "Evaluated by Gemini.",
        risk_flags: Array.isArray(obj.risk_flags)
          ? obj.risk_flags.map((f) => String(f)).filter(Boolean).slice(0, 4)
          : [],
        headlines: ctx.headlines,
        close: ctx.ticket.close,
        stop_loss: ctx.ticket.stop_loss,
        target: ctx.ticket.target,
        qty: ctx.ticket.sizing.qty,
        gross_rr: ctx.ticket.sizing.risk_reward_ratio ?? 0,
        net_rr: ctx.ticket.sizing.net_risk_reward_ratio ?? 0,
        sizing_approved: ctx.ticket.sizing.approved,
        sizing_reason: ctx.ticket.sizing.reason,
      });
    }

    evaluations.sort((a, b) => a.rank - b.rank || b.confidence - a.confidence);
    return {
      used_ai: evaluations.length > 0,
      model: res.model,
      latency_ms: res.latency_ms,
      evaluations,
      ...(evaluations.length === 0 ? { fallback_reason: "Empty follow-up evaluation list." } : {}),
    };
  } catch (err) {
    return {
      used_ai: false,
      model: res.model,
      latency_ms: res.latency_ms,
      evaluations: [],
      fallback_reason: `Invalid follow-up JSON: ${String(err)}`,
    };
  }
}
