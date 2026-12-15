import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { calculateZerodhaCncRoundTrip } from "./charges.ts";
import {
  DEFAULT_AI_SHADOW_PATH,
  DEFAULT_JOURNAL_PATH,
  MAX_OPEN_POSITIONS,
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
