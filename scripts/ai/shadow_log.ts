import { calculateZerodhaCncRoundTrip } from "../charges.ts";
import { DEFAULT_AI_SHADOW_PATH, getIstParts } from "../common.ts";
import { type ScanCandidate } from "../eod_scan.ts";
import { evaluateHoldGuard } from "../hold_guard.ts";
import { fmtSignedInr } from "../utils/format.ts";
import { readJsonSafe, writeJsonAtomic } from "../utils/fs.ts";
import { round2 } from "../utils/math.ts";

export type AiDecision = "APPROVE" | "WATCH" | "SKIP";

export interface AiCandidateEvaluation {
  symbol: string;
  decision: AiDecision;
  confidence: number;
  risk_flags: string[];
  thesis: string;
  source: "AI" | "FALLBACK";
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

export function loadAiShadowLog(shadowPath: string = DEFAULT_AI_SHADOW_PATH): AiShadowLog {
  return readJsonSafe<AiShadowLog>(shadowPath, () => ({
    updated_at: getIstParts().iso,
    entries: [],
  }));
}

export function saveAiShadowLog(
  log: AiShadowLog,
  shadowPath: string = DEFAULT_AI_SHADOW_PATH
): void {
  log.updated_at = getIstParts().iso;
  writeJsonAtomic(shadowPath, log);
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

  const lines = [
    `<b>🤖 AI A/B Shadow Scorecard</b> (${log.entries.length} logged)`,
    `• <b>APPROVE:</b> ${app.total} picks | ${app.closed} closed | ${app.winRate}% win | Net <b>${fmtSignedInr(app.net)}</b> (${app.avgR}R avg)`,
    `• <b>WATCH:</b> ${wat.total} picks | ${wat.closed} closed | ${wat.winRate}% win | Net <b>${fmtSignedInr(wat.net)}</b> (${wat.avgR}R avg)`,
    `• <b>SKIP (Shadow):</b> ${skp.total} skipped | ${skp.closed} closed | ${skp.winRate}% win | Shadow Net <b>${fmtSignedInr(skp.net)}</b> (${skp.avgR}R avg)`,
  ];

  const recent = log.entries.slice(-4).reverse();
  lines.push("\n<b>Latest Decisions:</b>");
  for (const e of recent) {
    const outcome =
      e.status === "CLOSED"
        ? ` → ${e.exit_reason} ${fmtSignedInr(e.hypothetical_net_pnl_inr ?? 0)}`
        : " (OPEN)";
    lines.push(`• ${e.date} <b>${e.symbol}</b> [<code>${e.decision}</code> ${e.confidence}/10]${outcome}`);
  }
  return lines.join("\n");
}
