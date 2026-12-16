import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  calculateZerodhaCncRoundTrip,
  calculateZerodhaCncSellCharges,
} from "./charges.ts";
import {
  DEFAULT_AI_SHADOW_PATH,
  DEFAULT_JOURNAL_PATH,
  MAX_OPEN_POSITIONS,
  TARGET_ALLOCATION_INR,
  TOTAL_CAPITAL_INR,
  getIstParts,
  loadEnvFile,
  mapWithConcurrency,
  normalizeNseSymbol,
} from "./common.ts";
import { type DailyCandle, type ScanCandidate } from "./eod_scan.ts";
import { evaluateHoldGuard } from "./hold_guard.ts";
import { httpRequest } from "./http.ts";
import { calculatePositionSize } from "./sizing.ts";
import {
  appendJournalEntry,
  queryJournal,
  type JournalEntry,
} from "../.agents/skills/trader-memory-core/scripts/journal.ts";

export const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite";
export const DEFAULT_GEMINI_TIMEOUT_MS = 8_000;

export type AiDecision = "APPROVE" | "WATCH" | "SKIP";

export interface GeminiCallResult {
  ok: boolean;
  text: string;
  latency_ms: number;
  model: string;
  error?: string;
}

export interface AiCandidateEvaluation {
  symbol: string;
  decision: AiDecision;
  confidence: number;
  risk_flags: string[];
  thesis: string;
  source: "AI" | "FALLBACK";
}

export interface AiFilterResult {
  used_ai: boolean;
  model: string;
  latency_ms: number;
  fallback_reason?: string;
  evaluations: AiCandidateEvaluation[];
}

export interface AiShadowEntry {
  id: string;
  date: string;
  symbol: string;
  decision: AiDecision;
  confidence: number;
  scanner_score: number;
  entry_price: number;
  stop_loss: number;
  target: number;
  qty: number;
  risk_flags: string[];
  thesis: string;
  regime: string;
  status: "OPEN" | "CLOSED";
  exit_date?: string;
  exit_price?: number;
  exit_reason?: string;
  days_held?: number;
  hypothetical_net_pnl_inr?: number;
  hypothetical_r_multiple?: number;
}

export interface AiShadowLog {
  updated_at: string;
  entries: AiShadowEntry[];
}

export interface PreCloseTieBreakerItem {
  symbol: string;
  kind: "TIME_STOP_EXIT" | "PROVISIONAL_ENTRY";
  ltp: number;
  notes?: string;
}

export interface PreCloseTieBreakerResult {
  used_ai: boolean;
  notes_by_symbol: Record<string, { action_hint: string; rationale: string }>;
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function stripJsonFences(raw: string): string {
  const trimmed = raw.trim();
  const match = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return match ? match[1].trim() : trimmed;
}

/**
 * Calls Google Gemini REST API using header-based auth (`x-goog-api-key`) and IPv4 httpRequest.
 * Never throws; returns `{ ok: false, error }` on missing key, timeout, 429, or HTTP failure.
 */
export async function callGemini(params: {
  prompt: string;
  systemInstruction?: string;
  jsonMode?: boolean;
  maxOutputTokens?: number;
  timeoutMs?: number;
  model?: string;
  apiKey?: string;
  httpFn?: typeof httpRequest;
}): Promise<GeminiCallResult> {
  loadEnvFile();
  const apiKey = (params.apiKey ?? process.env.GEMINI_API_KEY ?? "").trim();
  const model =
    (params.model ?? process.env.GEMINI_MODEL ?? DEFAULT_GEMINI_MODEL).trim() ||
    DEFAULT_GEMINI_MODEL;

  if (!apiKey) {
    return {
      ok: false,
      text: "",
      latency_ms: 0,
      model,
      error: "GEMINI_API_KEY is not configured.",
    };
  }

  const timeoutMs = params.timeoutMs ?? DEFAULT_GEMINI_TIMEOUT_MS;
  const httpFn = params.httpFn ?? httpRequest;
  const generationConfig: Record<string, unknown> = {
    temperature: 0.1,
    maxOutputTokens: params.maxOutputTokens ?? 700,
  };
  if (params.jsonMode) {
    generationConfig.responseMimeType = "application/json";
  }

  const body: Record<string, unknown> = {
    contents: [{ parts: [{ text: params.prompt }] }],
    generationConfig,
  };
  if (params.systemInstruction) {
    body.systemInstruction = { parts: [{ text: params.systemInstruction }] };
  }

  const t0 = performance.now();
  try {
    const resp = await httpFn(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey,
        },
        body: JSON.stringify(body),
        timeoutMs,
      }
    );
    const latency_ms = Math.round(performance.now() - t0);
    if (!resp.ok) {
      return {
        ok: false,
        text: "",
        latency_ms,
        model,
        error: `Gemini HTTP ${resp.status}: ${resp.text.slice(0, 180)}`,
      };
    }

    const parsed = JSON.parse(resp.text) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const text =
      parsed.candidates?.[0]?.content?.parts
        ?.map((p) => p.text ?? "")
        .join("")
        .trim() ?? "";

    if (!text) {
      return {
        ok: false,
        text: "",
        latency_ms,
        model,
        error: "Gemini returned empty text.",
      };
    }
    return { ok: true, text, latency_ms, model };
  } catch (err) {
    return {
      ok: false,
      text: "",
      latency_ms: Math.round(performance.now() - t0),
      model,
      error: String(err),
    };
  }
}

/**
 * Fetches recent NSE stock news headlines via Google News RSS (fast, zero-quota).
 * Returns [] on timeout/failure so trading pipelines remain resilient.
 */
export async function fetchStockNewsHeadlines(
  symbol: string,
  limit = 4,
  httpFn: typeof httpRequest = httpRequest
): Promise<string[]> {
  const base = normalizeNseSymbol(symbol).replace(/\.NS$/, "");
  const url =
    `https://news.google.com/rss/search?q=${encodeURIComponent(`${base} NSE stock when:7d`)}` +
    "&hl=en-IN&gl=IN&ceid=IN:en";

  try {
    const resp = await httpFn(url, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (X11; Linux aarch64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
      },
      timeoutMs: 3500,
    });
    if (!resp.ok) return [];
    const items = [...resp.text.matchAll(/<item>[\s\S]*?<title>([\s\S]*?)<\/title>[\s\S]*?<\/item>/g)];
    return items
      .slice(0, limit)
      .map((m) => decodeXmlEntities(m[1]))
      .filter(Boolean);
  } catch {
    return [];
  }
}

function summarizeRecentBars(candles: DailyCandle[], count = 12): Array<Record<string, unknown>> {
  return candles.slice(-count).map((c) => {
    const o = Number(c.open);
    const h = Number(c.high);
    const l = Number(c.low);
    const cl = Number(c.close);
    const range = Math.max(0.01, h - l);
    const upperWickPct = round2(((h - Math.max(o, cl)) / range) * 100);
    const closeLocPct = round2(((cl - l) / range) * 100);
    return {
      d: String(c.date),
      o: round2(o),
      h: round2(h),
      l: round2(l),
      c: round2(cl),
      v: Number(c.volume),
      upper_wick_pct: upperWickPct,
      close_in_range_pct: closeLocPct,
    };
  });
}

function buildFallbackEvaluations(candidates: ScanCandidate[]): AiCandidateEvaluation[] {
  return candidates.map((c) => ({
    symbol: c.symbol,
    decision: "APPROVE",
    confidence: 6,
    risk_flags: [],
    thesis: `Deterministic pass (score ${c.score}, vol ${c.volume_ratio}x).`,
    source: "FALLBACK",
  }));
}

/**
 * Second-stage AI setup & trap filter.
 * Evaluates top 3-6 scanner candidates using candle shape (wicks/exhaustion), open-slot sector overlap,
 * recent news headlines, and lessons from memory/journal.yaml.
 * Falls back deterministically to APPROVE if Gemini fails, times out (>8s), or hits 429.
 */
export async function evaluateCandidatesWithAi(params: {
  candidates: ScanCandidate[];
  candlesBySymbol: Map<string, DailyCandle[]>;
  openSymbols: string[];
  regime: string;
  pctAbove20Dma?: number;
  pctAbove50Dma?: number;
  journalPath?: string;
  newsBySymbol?: Record<string, string[]>;
  geminiFn?: typeof callGemini;
  fetchNewsFn?: typeof fetchStockNewsHeadlines;
}): Promise<AiFilterResult> {
  const topCandidates = params.candidates.slice(0, 6);
  if (topCandidates.length === 0) {
    return { used_ai: false, model: DEFAULT_GEMINI_MODEL, latency_ms: 0, evaluations: [] };
  }

  const fetchNewsFn = params.fetchNewsFn ?? fetchStockNewsHeadlines;
  let newsBySymbol = params.newsBySymbol;
  if (!newsBySymbol) {
    const fetched = await mapWithConcurrency(topCandidates, 3, async (c) => ({
      symbol: c.symbol,
      headlines: await fetchNewsFn(c.symbol, 3),
    }));
    newsBySymbol = {};
    for (const item of fetched) newsBySymbol[item.symbol] = item.headlines;
  }

  const recentLessons = queryJournal({
    journalPath: params.journalPath ?? DEFAULT_JOURNAL_PATH,
    limit: 8,
  });

  const payload = {
    capital_rules: {
      total_capital_inr: TOTAL_CAPITAL_INR,
      max_risk_per_trade_inr: 100,
      max_open_slots: MAX_OPEN_POSITIONS,
      hold_horizon_days: "3-15",
      open_positions_now: params.openSymbols,
    },
    market_regime: {
      regime: params.regime,
      pct_above_20dma: params.pctAbove20Dma ?? null,
      pct_above_50dma: params.pctAbove50Dma ?? null,
    },
    recent_journal_lessons: recentLessons.map((l) => ({
      symbol: l.symbol,
      event: l.event,
      decision: l.decision,
      summary: l.summary,
      tags: l.tags,
    })),
    candidates: topCandidates.map((c) => ({
      symbol: c.symbol,
      score: c.score,
      close: c.close,
      dma20: c.dma20,
      dma50: c.dma50,
      volume_ratio: c.volume_ratio,
      consolidation_range_pct: c.consolidation_range_pct,
      qty: c.qty,
      stop_loss: c.suggested_stop_loss,
      target: c.suggested_target,
      rr: c.risk_reward_ratio,
      recent_12_bars: summarizeRecentBars(params.candlesBySymbol.get(c.symbol) ?? [], 12),
      news_headlines: newsBySymbol?.[c.symbol] ?? [],
    })),
  };

  const prompt =
    "You are an NSE Cash-Equity (CNC) Swing Trading risk filter (3-15 day breakout swings).\n" +
    "Review ONLY the provided scanner candidates. Code already verified math/sizing.\n" +
    "Flag traps:\n" +
    "1) Exhaustion/rejection candles (large upper_wick_pct > 45% or weak close_in_range_pct < 40% on breakout day).\n" +
    "2) Sector/group overlap with open_positions_now OR approving multiple stocks in the exact same sector/conglomerate.\n" +
    "3) Corporate-event/earnings/regulatory traps in news_headlines.\n" +
    "4) Repeating mistakes listed in recent_journal_lessons.\n\n" +
    "Return STRICT JSON array with one object per candidate:\n" +
    '[{"symbol":"SYM.NS","decision":"APPROVE"|"WATCH"|"SKIP","confidence":1-10,"risk_flags":["..."],"thesis":"concise 1-sentence reason"}]\n\n' +
    JSON.stringify(payload);

  const geminiFn = params.geminiFn ?? callGemini;
  const res = await geminiFn({
    prompt,
    jsonMode: true,
    maxOutputTokens: 900,
    timeoutMs: DEFAULT_GEMINI_TIMEOUT_MS,
  });

  if (!res.ok) {
    return {
      used_ai: false,
      model: res.model,
      latency_ms: res.latency_ms,
      fallback_reason: res.error ?? "Gemini unavailable",
      evaluations: buildFallbackEvaluations(topCandidates),
    };
  }

  try {
    const parsedRaw = JSON.parse(stripJsonFences(res.text)) as unknown;
    const arr = Array.isArray(parsedRaw)
      ? parsedRaw
      : (parsedRaw as { evaluations?: unknown[] })?.evaluations;
    if (!Array.isArray(arr)) {
      throw new Error("Expected JSON array from Gemini.");
    }

    const bySym = new Map<string, AiCandidateEvaluation>();
    for (const item of arr) {
      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      if (typeof obj.symbol !== "string") continue;
      const sym = normalizeNseSymbol(obj.symbol);
      const rawDec = String(obj.decision ?? "WATCH").toUpperCase();
      const decision: AiDecision =
        rawDec === "APPROVE" || rawDec === "SKIP" || rawDec === "WATCH" ? rawDec : "WATCH";
      const confNum = Number(obj.confidence);
      const confidence = Number.isFinite(confNum)
        ? Math.max(1, Math.min(10, Math.round(confNum)))
        : 5;
      const risk_flags = Array.isArray(obj.risk_flags)
        ? obj.risk_flags.map((f) => String(f)).filter(Boolean).slice(0, 4)
        : [];
      const thesis = String(obj.thesis ?? "").trim() || "Evaluated by Gemini.";
      bySym.set(sym, { symbol: sym, decision, confidence, risk_flags, thesis, source: "AI" });
    }

    const evaluations = topCandidates.map(
      (c) =>
        bySym.get(c.symbol) ?? {
          symbol: c.symbol,
          decision: "WATCH" as AiDecision,
          confidence: 5,
          risk_flags: ["missing_ai_item"],
          thesis: "Not explicitly scored by AI; kept on watch.",
          source: "FALLBACK" as const,
        }
    );

    return {
      used_ai: true,
      model: res.model,
      latency_ms: res.latency_ms,
      evaluations,
    };
  } catch (err) {
    return {
      used_ai: false,
      model: res.model,
      latency_ms: res.latency_ms,
      fallback_reason: `Invalid AI JSON: ${String(err)}`,
      evaluations: buildFallbackEvaluations(topCandidates),
    };
  }
}

export function loadAiShadowLog(shadowPath: string = DEFAULT_AI_SHADOW_PATH): AiShadowLog {
  if (!existsSync(shadowPath)) {
    return { updated_at: getIstParts().iso, entries: [] };
  }
  try {
    return JSON.parse(readFileSync(shadowPath, "utf-8")) as AiShadowLog;
  } catch {
    return { updated_at: getIstParts().iso, entries: [] };
  }
}

export function saveAiShadowLog(
  log: AiShadowLog,
  shadowPath: string = DEFAULT_AI_SHADOW_PATH
): void {
  mkdirSync(dirname(shadowPath), { recursive: true });
  log.updated_at = getIstParts().iso;
  const tmp = `${shadowPath}.tmp`;
  writeFileSync(tmp, JSON.stringify(log, null, 2) + "\n", "utf-8");
  renameSync(tmp, shadowPath);
}

/**
 * Records EOD AI decisions (APPROVE / WATCH / SKIP) into data/ai_shadow_log.json
 * so 30-day A/B results can compare AI-approved vs AI-skipped candidates net of Zerodha CNC fees.
 */
export function recordAiShadowDecisions(params: {
  date: string;
  regime: string;
  candidates: ScanCandidate[];
  evaluations: AiCandidateEvaluation[];
  shadowPath?: string;
}): AiShadowEntry[] {
  const shadowPath = params.shadowPath ?? DEFAULT_AI_SHADOW_PATH;
  const log = loadAiShadowLog(shadowPath);
  const evalMap = new Map(params.evaluations.map((e) => [e.symbol, e]));
  const added: AiShadowEntry[] = [];

  for (const c of params.candidates) {
    const ev = evalMap.get(c.symbol);
    if (!ev) continue;
    const alreadyLoggedToday = log.entries.some(
      (e) => e.date === params.date && e.symbol === c.symbol
    );
    if (alreadyLoggedToday) continue;

    const entry: AiShadowEntry = {
      id: `SHD-${params.date}-${c.symbol.replace(/\.NS$/, "")}`,
      date: params.date,
      symbol: c.symbol,
      decision: ev.decision,
      confidence: ev.confidence,
      scanner_score: c.score,
      entry_price: c.close,
      stop_loss: c.suggested_stop_loss,
      target: c.suggested_target,
      qty: c.qty,
      risk_flags: ev.risk_flags,
      thesis: ev.thesis,
      regime: params.regime,
      status: "OPEN",
    };
    log.entries.push(entry);
    added.push(entry);
  }

  if (added.length > 0) {
    saveAiShadowLog(log, shadowPath);
  }
  return added;
}

/**
 * Marks open AI shadow entries against latest EOD prices using hold_guard + Zerodha CNC fees.
 */
export function updateAiShadowOutcomes(params: {
  eodPriceMap: Record<string, number>;
  asOfDate: string;
  shadowPath?: string;
}): { closed_count: number; log: AiShadowLog } {
  const shadowPath = params.shadowPath ?? DEFAULT_AI_SHADOW_PATH;
  const log = loadAiShadowLog(shadowPath);
  let closedCount = 0;

  for (const entry of log.entries) {
    if (entry.status !== "OPEN") continue;
    if (entry.date >= params.asOfDate) continue;
    const px = params.eodPriceMap[entry.symbol];
    if (px === undefined) continue;

    const guard = evaluateHoldGuard(
      {
        trade_id: entry.id,
        symbol: entry.symbol,
        qty: entry.qty,
        entry_price: entry.entry_price,
        stop_loss: entry.stop_loss,
        target: entry.target,
        entry_date: entry.date,
      },
      px,
      params.asOfDate
    );

    if (
      guard.allow_sell_evaluation &&
      (guard.action === "STOP_LOSS_EXIT" ||
        guard.action === "TARGET_HIT" ||
        guard.action === "TIME_STOP_REVIEW")
    ) {
      const rt = calculateZerodhaCncRoundTrip(
        entry.qty * entry.entry_price,
        entry.qty * px
      );
      const gross = (px - entry.entry_price) * entry.qty;
      const net = round2(gross - rt.total_charges_inr);
      const risk = Math.max(0.01, (entry.entry_price - entry.stop_loss) * entry.qty);

      entry.status = "CLOSED";
      entry.exit_date = params.asOfDate;
      entry.exit_price = round2(px);
      entry.exit_reason = guard.action;
      entry.days_held = guard.trading_days_held;
      entry.hypothetical_net_pnl_inr = net;
      entry.hypothetical_r_multiple = round2(net / risk);
      closedCount += 1;
    }
  }

  if (closedCount > 0) {
    saveAiShadowLog(log, shadowPath);
  }
  return { closed_count: closedCount, log };
}

export function formatAiShadowSummaryHtml(shadowPath: string = DEFAULT_AI_SHADOW_PATH): string {
  const log = loadAiShadowLog(shadowPath);
  if (log.entries.length === 0) {
    return "<b>🤖 AI A/B Shadow Log</b>\nNo AI-evaluated EOD candidates recorded yet.";
  }

  const summarizeBucket = (dec: AiDecision) => {
    const all = log.entries.filter((e) => e.decision === dec);
    const closed = all.filter((e) => e.status === "CLOSED");
    const wins = closed.filter((e) => (e.hypothetical_net_pnl_inr ?? 0) > 0).length;
    const net = round2(closed.reduce((s, e) => s + (e.hypothetical_net_pnl_inr ?? 0), 0));
    const avgR = closed.length
      ? round2(closed.reduce((s, e) => s + (e.hypothetical_r_multiple ?? 0), 0) / closed.length)
      : 0;
    const winRate = closed.length ? round2((wins / closed.length) * 100) : 0;
    return { total: all.length, closed: closed.length, winRate, net, avgR };
  };

  const app = summarizeBucket("APPROVE");
  const wat = summarizeBucket("WATCH");
  const skp = summarizeBucket("SKIP");
  const fmtSigned = (n: number) => `${n >= 0 ? "+" : "-"}₹${Math.abs(n).toFixed(2)}`;

  const lines = [
    `<b>🤖 AI A/B Shadow Scorecard</b> (${log.entries.length} logged)`,
    `• <b>APPROVE:</b> ${app.total} picks | ${app.closed} closed | ${app.winRate}% win | Net <b>${fmtSigned(app.net)}</b> (${app.avgR}R avg)`,
    `• <b>WATCH:</b> ${wat.total} picks | ${wat.closed} closed | ${wat.winRate}% win | Net <b>${fmtSigned(wat.net)}</b> (${wat.avgR}R avg)`,
    `• <b>SKIP (Shadow):</b> ${skp.total} skipped | ${skp.closed} closed | ${skp.winRate}% win | Shadow Net <b>${fmtSigned(skp.net)}</b> (${skp.avgR}R avg)`,
  ];

  const recent = log.entries.slice(-4).reverse();
  lines.push("\n<b>Latest Decisions:</b>");
  for (const e of recent) {
    const outcome =
      e.status === "CLOSED"
        ? ` → ${e.exit_reason} ${fmtSigned(e.hypothetical_net_pnl_inr ?? 0)}`
        : " (OPEN)";
    lines.push(`• ${e.date} <b>${e.symbol}</b> [<code>${e.decision}</code> ${e.confidence}/10]${outcome}`);
  }
  return lines.join("\n");
}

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
    `[${params.source}] ${sym} ${params.exitReason} after ${params.daysHeld}d ` +
    `(${params.entryPrice.toFixed(2)} -> ${params.exitPrice.toFixed(2)}, ` +
    `Net ₹${params.netPnlInr.toFixed(2)}, ${params.rMultiple.toFixed(2)}R).`;
  let tags = [params.source.toLowerCase(), outcomeTag, params.exitReason.toLowerCase()];

  const prompt =
    "Write a concise 1-2 sentence post-mortem lesson for an NSE CNC swing trade (max 220 chars) " +
    "and 2-4 lowercase tags.\n" +
    'Return STRICT JSON: {"lesson":"...","tags":["..."]}\n' +
    JSON.stringify({
      symbol: sym,
      source: params.source,
      entry_date: params.entryDate,
      exit_date: params.exitDate,
      entry_price: params.entryPrice,
      exit_price: params.exitPrice,
      net_pnl_inr: params.netPnlInr,
      r_multiple: params.rMultiple,
      days_held: params.daysHeld,
      exit_reason: params.exitReason,
      regime: params.regime,
      notes: params.notes ?? "",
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

/**
 * Pre-close (15:05 IST) tie-breaker for 15d time-stops or provisional intraday breakouts.
 */
export async function evaluatePreCloseTieBreaker(params: {
  items: PreCloseTieBreakerItem[];
  candlesBySymbol: Map<string, DailyCandle[]>;
  regime: string;
  openSymbols: string[];
  geminiFn?: typeof callGemini;
}): Promise<PreCloseTieBreakerResult> {
  if (params.items.length === 0) {
    return { used_ai: false, notes_by_symbol: {} };
  }

  const payload = {
    regime: params.regime,
    open_symbols: params.openSymbols,
    items: params.items.slice(0, 5).map((item) => ({
      symbol: item.symbol,
      kind: item.kind,
      ltp: item.ltp,
      notes: item.notes ?? "",
      recent_8_bars: summarizeRecentBars(params.candlesBySymbol.get(item.symbol) ?? [], 8),
    })),
  };

  const prompt =
    "You are an NSE 15:05 IST pre-close CNC swing advisor (25 mins before market close).\n" +
    "For each item, provide a concise 1-2 line rationale on whether to act before close.\n" +
    'Return STRICT JSON array: [{"symbol":"SYM.NS","action_hint":"ENTER"|"EXIT"|"HOLD"|"SKIP","rationale":"..."}]\n' +
    JSON.stringify(payload);

  const geminiFn = params.geminiFn ?? callGemini;
  const res = await geminiFn({ prompt, jsonMode: true, maxOutputTokens: 500, timeoutMs: 7000 });
  if (!res.ok) {
    return { used_ai: false, notes_by_symbol: {} };
  }

  try {
    const arr = JSON.parse(stripJsonFences(res.text)) as Array<{
      symbol?: string;
      action_hint?: string;
      rationale?: string;
    }>;
    if (!Array.isArray(arr)) return { used_ai: false, notes_by_symbol: {} };

    const notes_by_symbol: Record<string, { action_hint: string; rationale: string }> = {};
    for (const row of arr) {
      if (!row?.symbol || !row.rationale) continue;
      notes_by_symbol[normalizeNseSymbol(row.symbol)] = {
        action_hint: String(row.action_hint ?? "REVIEW").toUpperCase(),
        rationale: String(row.rationale).trim().slice(0, 240),
      };
    }
    return { used_ai: Object.keys(notes_by_symbol).length > 0, notes_by_symbol };
  } catch {
    return { used_ai: false, notes_by_symbol: {} };
  }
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

    // Deterministic candidate ticket check if enough history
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

    stockContexts.push({
      symbol: sym,
      ltp: round2(ltp),
      last_eod_close: round2(lastClose),
      dma20,
      dma50,
      prior_15d_high: prior15High,
      volume_ratio: volRatio,
      sizing_check: sizing
        ? {
            approved: sizing.approved,
            reason: sizing.reason,
            qty: sizing.qty,
            stop_loss: sizing.stop_loss,
            target: sizing.target,
            max_risk_inr: sizing.max_risk_inr,
            gross_rr: sizing.risk_reward_ratio,
            net_rr: sizing.net_risk_reward_ratio,
          }
        : null,
      recent_15_bars: summarizeRecentBars(candles, 15),
      news_headlines: headlines,
    });
  }

  const recentLessons = queryJournal({
    journalPath: params.journalPath ?? DEFAULT_JOURNAL_PATH,
    limit: 5,
  });

  const deterministic_summary = [
    `Regime: ${params.breadth.regime} (>20DMA ${params.breadth.pct_above_20dma}%, >50DMA ${params.breadth.pct_above_50dma}%)`,
    `Open Slots: ${openCount}/${MAX_OPEN_POSITIONS} (${params.openSymbols.join(", ") || "None"})`,
    ...mathSummaries,
  ].join("\n");

  const prompt =
    "You are the user's NSE CNC swing trading co-pilot (₹5,000 capital, ₹100 max risk, max 2 slots, 1:2.5 min R:R, 3-15d hold).\n" +
    "Answer concisely in plain text (max 900 chars, bullet points ok, no markdown tables). " +
    "Always obey sizing_check.approved: only say sizing rejected the trade if sizing_check.approved is false; if approved is true, note both gross_rr and net_rr (after Zerodha DP/STT fees) and also evaluate technical trend/breakout quality (e.g., whether price is above 20DMA/50DMA and prior_15d_high).\n\n" +
    `User query: ${params.queryText}\n\n` +
    JSON.stringify({
      breadth: params.breadth,
      open_positions: params.openSymbols,
      available_cash_inr: round2(params.availableCashInr),
      stocks: stockContexts,
      recent_lessons: recentLessons.map((l) => l.summary),
    });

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

export interface GeminiHoldingReviewInput {
  symbol: string;
  qty: number;
  entry_price: number;
  entry_date: string;
  current_price: number;
  stop_loss: number;
  target: number;
  days_held: number;
  buy_charges_inr: number;
}

export interface GeminiHoldingSellOrHoldDecision {
  symbol: string;
  decision: "SELL" | "HOLD";
  confidence: number;
  trend_assessment: string;
  rationale: string;
  unrealized_net_pnl_inr: number;
  days_held: number;
}

export interface GeminiHoldingsAdvisorResult {
  used_ai: boolean;
  model: string;
  latency_ms: number;
  decisions: GeminiHoldingSellOrHoldDecision[];
  fallback_reason?: string;
}

const mean = (arr: number[]): number => arr.reduce((a, b) => a + b, 0) / arr.length;

function pctChange(fromVal: number, toVal: number): number {
  return fromVal > 0 ? round2(((toVal - fromVal) / fromVal) * 100) : 0;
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
  const universeLines: string[] = [];
  const eligibleSet = new Set<string>();

  for (const [symbol, candles] of params.candlesBySymbol.entries()) {
    if (candles.length < 50) continue;
    const closes = candles.map((c) => Number(c.close));
    const highs = candles.map((c) => Number(c.high));
    const lows = candles.map((c) => Number(c.low));
    const vols = candles.map((c) => Number(c.volume));
    const close = closes[closes.length - 1];
    if (close <= 0 || close > maxSlotBudget) continue;

    const dma20 = mean(closes.slice(-20));
    const dma50 = mean(closes.slice(-50));
    const avgVol20 = mean(vols.slice(-21, -1));
    const volRatio = avgVol20 > 0 ? round2(vols[vols.length - 1] / avgVol20) : 1;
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
        symbol,
        round2(close),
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
    limit: 6,
  });

  const prompt =
    "You are an NSE Cash-Equity (CNC) Swing Research Analyst (3-15 day holding horizon, ₹5,000 capital, max 2 slots).\n" +
    "From the eligible NSE stocks below (pipe columns: symbol|close|1d%|5d%|20d%|vs20DMA%|vs50DMA%|volRatio|vs15dHigh%|closeInRange%), " +
    "select a shortlist of EXACTLY 10 best swing-trade candidates to investigate further with news and fundamentals.\n" +
    "Avoid symbols already in open_positions and avoid overcrowded single-sector concentration.\n" +
    'Return STRICT JSON: {"shortlist":[{"symbol":"SYM.NS","reason":"brief 1-line why it made the top 10"}]}\n\n' +
    JSON.stringify({
      market_regime: params.breadth,
      open_positions: params.openSymbols,
      recent_lessons: recentLessons.map((l) => l.summary),
    }) +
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
      headlines: await fetchNewsFn(p.symbol, 4),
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
    contextMap.set(p.symbol, { ticket, headlines });
    stockContexts.push({
      symbol: p.symbol,
      initial_shortlist_reason: p.reason,
      close: ticket.close,
      dma20: ticket.dma20,
      dma50: ticket.dma50,
      vol_ratio: ticket.vol_ratio,
      sizing_check: {
        approved: ticket.sizing.approved,
        reason: ticket.sizing.reason,
        qty: ticket.sizing.qty,
        stop_loss: ticket.stop_loss,
        target: ticket.target,
        gross_rr: ticket.sizing.risk_reward_ratio,
        net_rr: ticket.sizing.net_risk_reward_ratio,
      },
      recent_6_bars: summarizeRecentBars(candles, 6),
      news_headlines: headlines,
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

  const prompt =
    "Follow-up research on your 10 shortlisted NSE CNC swing candidates.\n" +
    "For EACH candidate, answer using the provided news_headlines, recent_6_bars, market_regime, and sizing_check:\n" +
    "1) Summarize news catalysts or negative event risks.\n" +
    "2) Explain WHY we should buy this stock right now (or why not), considering Zerodha CNC fees & net_rr.\n" +
    "3) Decide BUY (only high-conviction with sizing_check.approved=true and no negative trap), WATCH, or SKIP, and rank 1 (best) to 10.\n" +
    'Return STRICT JSON array: [{"symbol":"SYM.NS","rank":1,"decision":"BUY"|"WATCH"|"SKIP","confidence":1-10,"news_summary":"...","why_buy":"...","risk_flags":["..."]}]\n\n' +
    JSON.stringify({
      market_regime: params.breadth,
      open_positions: params.openSymbols,
      candidates: stockContexts,
    });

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

/**
 * Shares currently open holdings (>= 3 trading days held) with Gemini along with market trends
 * and recent news to decide whether to SELL now or HOLD for target.
 */
export async function evaluateHoldingsSellOrHoldWithAi(params: {
  holdings: GeminiHoldingReviewInput[];
  candlesBySymbol: Map<string, DailyCandle[]>;
  breadth: { regime: string; pct_above_20dma: number; pct_above_50dma: number; as_of_date: string | null };
  newsBySymbol?: Record<string, string[]>;
  geminiFn?: typeof callGemini;
  fetchNewsFn?: typeof fetchStockNewsHeadlines;
}): Promise<GeminiHoldingsAdvisorResult> {
  if (params.holdings.length === 0) {
    return { used_ai: false, model: DEFAULT_GEMINI_MODEL, latency_ms: 0, decisions: [] };
  }

  const fetchNewsFn = params.fetchNewsFn ?? fetchStockNewsHeadlines;
  let newsBySymbol = params.newsBySymbol;
  if (!newsBySymbol) {
    const fetched = await mapWithConcurrency(params.holdings, 2, async (h) => ({
      symbol: h.symbol,
      headlines: await fetchNewsFn(h.symbol, 3),
    }));
    newsBySymbol = {};
    for (const f of fetched) newsBySymbol[f.symbol] = f.headlines;
  }

  const holdingMeta = new Map<string, { days_held: number; net_pnl: number }>();
  const payloadItems = params.holdings.map((h) => {
    const proceeds = round2(h.qty * h.current_price);
    const estSellFee = calculateZerodhaCncSellCharges(proceeds).total_inr;
    const netPnl = round2((h.current_price - h.entry_price) * h.qty - h.buy_charges_inr - estSellFee);
    holdingMeta.set(h.symbol, { days_held: h.days_held, net_pnl: netPnl });
    return {
      symbol: h.symbol,
      qty: h.qty,
      entry_price: h.entry_price,
      current_price: h.current_price,
      stop_loss: h.stop_loss,
      target: h.target,
      days_held: h.days_held,
      unrealized_net_pnl_inr: netPnl,
      recent_12_bars: summarizeRecentBars(params.candlesBySymbol.get(h.symbol) ?? [], 12),
      news_headlines: newsBySymbol?.[h.symbol] ?? [],
    };
  });

  const prompt =
    "You are an NSE CNC swing portfolio advisor (3-15 day holds, Zerodha CNC fees ~₹22 round-trip).\n" +
    "Review each open holding (>= 3 trading days held) together with current market_regime/breadth trends, candle momentum, and news_headlines.\n" +
    "Decide whether we should SELL now (e.g., weakening market breadth, trend breakdown, negative news, or fading momentum) or HOLD for target.\n" +
    'Return STRICT JSON array: [{"symbol":"SYM.NS","decision":"SELL"|"HOLD","confidence":1-10,"trend_assessment":"...","rationale":"..."}]\n\n' +
    JSON.stringify({
      market_regime: params.breadth,
      holdings: payloadItems,
    });

  const geminiFn = params.geminiFn ?? callGemini;
  const res = await geminiFn({
    prompt,
    jsonMode: true,
    maxOutputTokens: 700,
    timeoutMs: 20_000,
  });

  if (!res.ok) {
    return {
      used_ai: false,
      model: res.model,
      latency_ms: res.latency_ms,
      decisions: [],
      fallback_reason: res.error ?? "Gemini unavailable",
    };
  }

  try {
    const raw = JSON.parse(stripJsonFences(res.text)) as unknown;
    const arr = Array.isArray(raw) ? raw : (raw as { decisions?: unknown[] })?.decisions;
    if (!Array.isArray(arr)) {
      throw new Error("Expected JSON array from Gemini sell/hold advisor.");
    }

    const decisions: GeminiHoldingSellOrHoldDecision[] = [];
    const seen = new Set<string>();
    for (const item of arr) {
      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      if (typeof obj.symbol !== "string") continue;
      const sym = normalizeNseSymbol(obj.symbol);
      const meta = holdingMeta.get(sym);
      if (!meta || seen.has(sym)) continue;
      seen.add(sym);

      const rawDec = String(obj.decision ?? "HOLD").toUpperCase();
      const decision: "SELL" | "HOLD" = rawDec === "SELL" ? "SELL" : "HOLD";
      const confNum = Number(obj.confidence);
      const confidence = Number.isFinite(confNum)
        ? Math.max(1, Math.min(10, Math.round(confNum)))
        : 5;

      decisions.push({
        symbol: sym,
        decision,
        confidence,
        trend_assessment:
          String(obj.trend_assessment ?? "").trim().slice(0, 180) || "Reviewed against market breadth.",
        rationale:
          String(obj.rationale ?? "").trim().slice(0, 240) || "Evaluated by Gemini advisor.",
        unrealized_net_pnl_inr: meta.net_pnl,
        days_held: meta.days_held,
      });
    }

    return {
      used_ai: decisions.length > 0,
      model: res.model,
      latency_ms: res.latency_ms,
      decisions,
      ...(decisions.length === 0 ? { fallback_reason: "No matching holding decisions returned." } : {}),
    };
  } catch (err) {
    return {
      used_ai: false,
      model: res.model,
      latency_ms: res.latency_ms,
      decisions: [],
      fallback_reason: `Invalid sell/hold JSON: ${String(err)}`,
    };
  }
}
