import {
  DEFAULT_JOURNAL_PATH,
  MAX_OPEN_POSITIONS,
  normalizeNseSymbol,
} from "../common.ts";
import { type DailyCandle } from "../eod_scan.ts";
import { calculatePositionSize } from "../sizing.ts";
import { round2 } from "../utils/math.ts";
import {
  appendJournalEntry,
  queryJournal,
  type JournalEntry,
} from "../../.agents/skills/trader-memory-core/scripts/journal.ts";
import { compactHeadlines, formatCompactBars } from "./candle_summary.ts";
import { callGemini, stripJsonFences } from "./gemini_client.ts";
import { fetchStockNewsHeadlines } from "./news_rss.ts";

/**
 * Generates a concise post-mortem lesson using Gemini (with deterministic fallback)
 * and persists it to memory/journal.yaml so future EOD scans learn from past wins/losses.
 */
export async function generateAndLogTradePostMortem(params: {
  symbol: string;
  source: "SANDBOX" | "REAL";
  qty: number;
  entryDate: string;
  exitDate: string;
  entryPrice: number;
  exitPrice: number;
  netPnlInr: number;
  rMultiple: number;
  daysHeld: number;
  exitReason: string;
  regime: string;
  notes?: string;
  journalPath?: string;
  geminiFn?: typeof callGemini;
}): Promise<JournalEntry> {
  const sym = normalizeNseSymbol(params.symbol);
  const outcomeTag = params.netPnlInr >= 0 ? "win" : "loss";
  let summary =
    `[${params.source}] ${sym} ×${params.qty} ${params.exitReason} after ${params.daysHeld}d ` +
    `(${params.entryPrice.toFixed(2)} -> ${params.exitPrice.toFixed(2)}, ` +
    `Net ₹${params.netPnlInr.toFixed(2)}, ${params.rMultiple.toFixed(2)}R).`;
  let tags = [params.source.toLowerCase(), outcomeTag, params.exitReason.toLowerCase()];

  const prompt =
    "Write 1-2 sentence NSE CNC post-mortem lesson (<=220 chars) + 2-4 lowercase tags.\n" +
    'Return STRICT JSON: {"lesson":"...","tags":["..."]}\n' +
    JSON.stringify({
      sym,
      src: params.source,
      qty: params.qty,
      in: params.entryDate,
      out: params.exitDate,
      entry: params.entryPrice,
      exit: params.exitPrice,
      netPnl: params.netPnlInr,
      r: params.rMultiple,
      days: params.daysHeld,
      why: params.exitReason,
      regime: params.regime,
      ...(params.notes ? { notes: params.notes.slice(0, 120) } : {}),
    });

  const geminiFn = params.geminiFn ?? callGemini;
  const aiRes = await geminiFn({ prompt, jsonMode: true, maxOutputTokens: 250, timeoutMs: 6000 });
  if (aiRes.ok) {
    try {
      const parsed = JSON.parse(stripJsonFences(aiRes.text)) as {
        lesson?: string;
        tags?: unknown[];
      };
      if (typeof parsed.lesson === "string" && parsed.lesson.trim()) {
        summary = `${summary} Lesson: ${parsed.lesson.trim().slice(0, 220)}`;
      }
      if (Array.isArray(parsed.tags)) {
        const extra = parsed.tags.map((t) => String(t).toLowerCase().trim()).filter(Boolean);
        tags = Array.from(new Set([...tags, ...extra])).slice(0, 6);
      }
    } catch {
      // keep deterministic summary
    }
  }

  return appendJournalEntry({
    symbol: sym,
    event: "POSTMORTEM",
    decision: params.netPnlInr >= 0 ? "WIN" : "LOSS",
    regime: params.regime,
    summary,
    tags,
    journalPath: params.journalPath ?? DEFAULT_JOURNAL_PATH,
  });
}

function extractMentionedSymbols(text: string, watchlist: string[]): string[] {
  const tokens = text
    .toUpperCase()
    .replace(/[^A-Z0-9.\s]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 2 && t.length <= 16);
  const wlSet = new Set(watchlist);
  const found: string[] = [];
  for (const tok of tokens) {
    const norm = tok.endsWith(".NS") ? tok : `${tok}.NS`;
    if (wlSet.has(norm) && !found.includes(norm)) {
      found.push(norm);
    }
  }
  return found.slice(0, 3);
}

/**
 * Handles interactive Telegram `/explain SYMBOL` and `/ask <question>` queries.
 * Combines deterministic DuckDB candles, DMA/volume/sizing math, breadth, and recent news with Gemini.
 */
export async function answerTelegramAnalystQuery(params: {
  mode: "explain" | "ask";
  queryText: string;
  watchlist: string[];
  candlesBySymbol: Map<string, DailyCandle[]>;
  ltpMap: Record<string, number>;
  breadth: { regime: string; pct_above_20dma: number; pct_above_50dma: number; as_of_date: string | null };
  openSymbols: string[];
  availableCashInr: number;
  journalPath?: string;
  geminiFn?: typeof callGemini;
  fetchNewsFn?: typeof fetchStockNewsHeadlines;
}): Promise<{
  used_ai: boolean;
  symbols: string[];
  deterministic_summary: string;
  ai_reply?: string;
}> {
  let targetSymbols = extractMentionedSymbols(params.queryText, params.watchlist);
  if (params.mode === "explain" && targetSymbols.length === 0) {
    const firstToken = params.queryText.trim().split(/\s+/)[0];
    if (firstToken) {
      try {
        targetSymbols = [normalizeNseSymbol(firstToken)];
      } catch {
        targetSymbols = [];
      }
    }
  }

  const fetchNewsFn = params.fetchNewsFn ?? fetchStockNewsHeadlines;
  const openCount = params.openSymbols.length;
  const stockContexts: Array<Record<string, unknown>> = [];
  const mathSummaries: string[] = [];

  for (const sym of targetSymbols) {
    const candles = params.candlesBySymbol.get(sym) ?? [];
    if (candles.length === 0) {
      mathSummaries.push(`• ${sym}: No OHLCV data in DuckDB.`);
      continue;
    }

    const closes = candles.map((c) => Number(c.close));
    const highs = candles.map((c) => Number(c.high));
    const lows = candles.map((c) => Number(c.low));
    const vols = candles.map((c) => Number(c.volume));
    const lastClose = closes[closes.length - 1];
    const ltp = params.ltpMap[sym] ?? lastClose;
    const dma20 = closes.length >= 20 ? round2(closes.slice(-20).reduce((a, b) => a + b, 0) / 20) : null;
    const dma50 = closes.length >= 50 ? round2(closes.slice(-50).reduce((a, b) => a + b, 0) / 50) : null;
    const prior15High = highs.length >= 16 ? round2(Math.max(...highs.slice(-16, -1))) : null;
    const avgVol20 = vols.length >= 21 ? vols.slice(-21, -1).reduce((a, b) => a + b, 0) / 20 : null;
    const volRatio = avgVol20 && avgVol20 > 0 ? round2(vols[vols.length - 1] / avgVol20) : null;

    const recent10Low = Math.min(...lows.slice(-10));
    const suggestedSl = round2(
      Math.min(Math.max(recent10Low * 0.995, (dma20 ?? ltp * 0.96) * 0.99), ltp * 0.97)
    );
    const suggestedTgt = round2(ltp + 2.6 * Math.max(0.5, ltp - suggestedSl));
    const sizing =
      ltp > suggestedSl
        ? calculatePositionSize({
            symbol: sym,
            entryPrice: ltp,
            stopLoss: suggestedSl,
            target: suggestedTgt,
            openPositionsCount: openCount,
            availableCashInr: params.availableCashInr,
          })
        : null;

    const headlines = await fetchNewsFn(sym, 3);
    mathSummaries.push(
      `• ${sym}: Price ₹${ltp.toFixed(2)} | 20DMA ${dma20 ?? "-"} | 50DMA ${dma50 ?? "-"} | ` +
        `Vol ${volRatio ?? "-"}x | Sizing: ${
          sizing?.approved
            ? `${sizing.qty} qty (SL ₹${sizing.stop_loss}, Tgt ₹${sizing.target}, Gross 1:${sizing.risk_reward_ratio}, Net 1:${sizing.net_risk_reward_ratio})`
            : sizing?.reason ?? "N/A"
        }`
    );

    const news = compactHeadlines(headlines, 3, 90);
    stockContexts.push({
      sym,
      ltp: round2(ltp),
      eodC: round2(lastClose),
      dma20,
      dma50,
      h15: prior15High,
      volR: volRatio,
      sizing: sizing
        ? {
            approved: sizing.approved,
            ...(sizing.approved ? {} : { reason: sizing.reason }),
            qty: sizing.qty,
            sl: sizing.stop_loss,
            tgt: sizing.target,
            risk: sizing.max_risk_inr,
            gross_rr: sizing.risk_reward_ratio,
            net_rr: sizing.net_risk_reward_ratio,
          }
        : null,
      bars: formatCompactBars(candles, 10),
      ...(news.length > 0 ? { news } : {}),
    });
  }

  const recentLessons = queryJournal({
    journalPath: params.journalPath ?? DEFAULT_JOURNAL_PATH,
    limit: 3,
  });

  const deterministic_summary = [
    `Regime: ${params.breadth.regime} (>20DMA ${params.breadth.pct_above_20dma}%, >50DMA ${params.breadth.pct_above_50dma}%)`,
    `Open Slots: ${openCount}/${MAX_OPEN_POSITIONS} (${params.openSymbols.join(", ") || "None"})`,
    ...mathSummaries,
  ].join("\n");

  const contextPayload: Record<string, unknown> = {
    regime: `${params.breadth.regime} (>20DMA:${params.breadth.pct_above_20dma}%, >50DMA:${params.breadth.pct_above_50dma}%)`,
    cash: round2(params.availableCashInr),
    ...(params.openSymbols.length > 0
      ? { open: params.openSymbols.map((s) => s.replace(/\.NS$/, "")) }
      : {}),
    ...(stockContexts.length > 0 ? { stocks: stockContexts } : {}),
    ...(recentLessons.length > 0
      ? { lessons: recentLessons.map((l) => l.summary.slice(0, 120)) }
      : {}),
  };

  const prompt =
    "NSE CNC swing co-pilot (₹5k cap, ₹100 risk, max 2 slots, 1:2.5 min R:R, 3-15d hold). bars=MM-DD|O|H|L|C|Vol|UW%|CIR%.\n" +
    "Reply concisely in plain text (<=900 chars, bullets ok, no markdown tables). " +
    "Obey sizing.approved: only say rejected if sizing.approved is false; if true, note gross_rr & net_rr (after Zerodha fees) and evaluate trend/breakout vs dma20/dma50/h15.\n" +
    `Query: ${params.queryText}\n` +
    JSON.stringify(contextPayload);

  const geminiFn = params.geminiFn ?? callGemini;
  const res = await geminiFn({ prompt, jsonMode: false, maxOutputTokens: 450, timeoutMs: 8000 });
  if (!res.ok) {
    return {
      used_ai: false,
      symbols: targetSymbols,
      deterministic_summary,
    };
  }

  return {
    used_ai: true,
    symbols: targetSymbols,
    deterministic_summary,
    ai_reply: res.text.trim(),
  };
}
