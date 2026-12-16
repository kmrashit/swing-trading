import { parseArgs } from "node:util";
import {
  evaluateCandidatesWithAi,
  fetchStockNewsHeadlines,
  generateAndLogTradePostMortem,
  recordAiShadowDecisions,
  updateAiShadowOutcomes,
  type AiCandidateEvaluation,
  type AiFilterResult,
  type callGemini,
} from "./ai_analyst.ts";
import {
  DEFAULT_AI_SHADOW_PATH,
  DEFAULT_ALERTS_PATH,
  DEFAULT_DB_PATH,
  DEFAULT_JOURNAL_PATH,
  DEFAULT_SANDBOX_ARENA_PATH,
  DEFAULT_SANDBOX_PATH,
  DEFAULT_WATCHLIST_PATH,
  loadEnvFile,
} from "./common.ts";
import { DuckDBClient, loadCandlesBySymbol } from "./db.ts";
import { runEodScan, type ScanCandidate } from "./eod_scan.ts";
import { fetchOpenTrades } from "./hold_guard.ts";
import { ingestWatchlist, loadWatchlist } from "./ingest_eod.ts";
import { syncEodWatchAlerts } from "./manage_alerts.ts";
import { sendTelegramMessage } from "./notify.ts";
import {
  computeSandboxEquity,
  evaluateSandboxExits,
  loadSandboxPortfolio,
  openSandboxPosition,
  recordSandboxDailyEquity,
} from "./sandbox.ts";
import {
  runSandboxArenaEodCycle,
  type ArenaComparisonSummary,
} from "./sandbox_arena.ts";
import { computeMarketBreadth } from "../.agents/skills/market-breadth-analyzer/scripts/breadth.ts";

const round2 = (n: number): number => Math.round(n * 100) / 100;
const esc = (s: unknown): string =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

/** Builds an ABOVE breakout watch alert and scales target to preserve >= 1:2.6 R:R at trigger price. */
export function buildBreakoutWatchAlert(c: ScanCandidate, tag: string): {
  symbol: string;
  price: number;
  stopLoss: number;
  target: number;
  notes: string;
} {
  const watchPrice = round2(c.close * 1.005);
  const riskPerShare = Math.max(0, watchPrice - c.suggested_stop_loss);
  const watchTarget = round2(Math.max(c.suggested_target, watchPrice + 2.6 * riskPerShare));
  return {
    symbol: c.symbol,
    price: watchPrice,
    stopLoss: c.suggested_stop_loss,
    target: watchTarget,
    notes: `${tag} score=${c.score} vol=${c.volume_ratio}x`,
  };
}

export async function runEodPipeline(options?: {
  dbPath?: string;
  watchlistPath?: string;
  alertsPath?: string;
  sandboxPath?: string;
  arenaPath?: string;
  shadowPath?: string;
  journalPath?: string;
  skipIngest?: boolean;
  skipAi?: boolean;
  skipNotify?: boolean;
  sandboxEnabled?: boolean;
  syncTopAlerts?: number;
  topDigestCount?: number;
  geminiFn?: typeof callGemini;
  fetchNewsFn?: typeof fetchStockNewsHeadlines;
  notifyFn?: typeof sendTelegramMessage;
}): Promise<Record<string, unknown>> {
  loadEnvFile();
  const dbPath = options?.dbPath ?? DEFAULT_DB_PATH;
  const watchlistPath = options?.watchlistPath ?? DEFAULT_WATCHLIST_PATH;
  const alertsPath = options?.alertsPath ?? DEFAULT_ALERTS_PATH;
  const sandboxPath = options?.sandboxPath ?? DEFAULT_SANDBOX_PATH;
  const arenaPath = options?.arenaPath ?? DEFAULT_SANDBOX_ARENA_PATH;
  const shadowPath = options?.shadowPath ?? DEFAULT_AI_SHADOW_PATH;
  const journalPath = options?.journalPath ?? DEFAULT_JOURNAL_PATH;
  const notifyFn = options?.notifyFn ?? sendTelegramMessage;
  const sandboxEnabled =
    options?.sandboxEnabled ??
    (process.env.SANDBOX_MODE ?? "true").trim().toLowerCase() !== "false";
  const syncCount =
    options?.syncTopAlerts ?? Number(process.env.EOD_SYNC_TOP_ALERTS ?? "5");
  const digestCount = options?.topDigestCount ?? 2;

  let ingestSummary: Record<string, unknown> | null = null;
  if (!options?.skipIngest) {
    ingestSummary = await ingestWatchlist({ dbPath, watchlistPath });
    if (
      Number(ingestSummary.total_rows_upserted) === 0 &&
      Object.keys(ingestSummary.errors as Record<string, string>).length > 0 &&
      !options?.skipNotify
    ) {
      await notifyFn(
        "⚠️ agy-swing EOD Ingest Failed\nAll watchlist symbols returned errors. Check logs/eod-err.log."
      );
    }
  }

  const db = new DuckDBClient(dbPath);
  db.initSchema();
  const symbols = loadWatchlist(watchlistPath);
  const breadth = computeMarketBreadth(db);

  const eodPriceMap: Record<string, number> = {};
  if (breadth.as_of_date) {
    const latestRows = db.query<{ symbol: string; close: number }>(
      `SELECT symbol, close FROM daily_ohlcv WHERE date = (SELECT MAX(date) FROM daily_ohlcv);`
    );
    for (const r of latestRows) eodPriceMap[r.symbol] = Number(r.close);
  }

  // 1. Evaluate sandbox exits and mark AI A/B shadow outcomes first so freed slots & lessons apply today
  let closedToday: Awaited<ReturnType<typeof evaluateSandboxExits>>["closed_trades"] = [];
  let postMortemsLogged = 0;
  if (sandboxEnabled && breadth.as_of_date) {
    const exitRes = evaluateSandboxExits({
      ltpMap: eodPriceMap,
      asOfDate: breadth.as_of_date,
      sandboxPath,
    });
    closedToday = exitRes.closed_trades;

    for (const t of closedToday) {
      await generateAndLogTradePostMortem({
        symbol: t.symbol,
        source: "SANDBOX",
        qty: t.qty,
        entryDate: t.entry_date,
        exitDate: t.exit_date,
        entryPrice: t.entry_price,
        exitPrice: t.exit_price,
        netPnlInr: t.net_pnl_inr,
        rMultiple: t.r_multiple,
        daysHeld: t.days_held,
        exitReason: t.exit_reason,
        regime: breadth.regime,
        journalPath,
        geminiFn: options?.skipAi ? async () => ({ ok: false, text: "", latency_ms: 0, model: "disabled" }) : options?.geminiFn,
      });
      postMortemsLogged += 1;
    }

    updateAiShadowOutcomes({
      eodPriceMap,
      asOfDate: breadth.as_of_date,
      shadowPath,
    });
  }

  // 2. Deterministic EOD scan: confirmed breakouts (>=1.25x vol) + near-breakouts (>=1.05x vol)
  const confirmedPool = runEodScan({
    db,
    symbols,
    topN: Math.max(syncCount, digestCount, 6),
    minVolRatio: 1.25,
  });

  const confirmedSet = new Set(confirmedPool.map((c) => c.symbol));
  const nearWatches = runEodScan({
    db,
    symbols,
    topN: Math.max(syncCount, 3) + confirmedPool.length,
    minVolRatio: 1.05,
  }).filter((c) => !confirmedSet.has(c.symbol));

  const allowNewWatches = breadth.regime !== "DEFENSIVE" && breadth.regime !== "NO_DATA";

  // 3. Second-stage Gemini setup, trap, sector-overlap & news filter on top 3-6 confirmed setups
  const realOpenSyms = fetchOpenTrades(db).map((t) => t.symbol);
  const sbxOpenSyms = sandboxEnabled
    ? loadSandboxPortfolio(sandboxPath).open_positions.map((p) => p.symbol)
    : [];
  const openSymbols = Array.from(new Set([...realOpenSyms, ...sbxOpenSyms]));

  let aiFilter: AiFilterResult | null = null;
  const aiEvalMap = new Map<string, AiCandidateEvaluation>();
  if (allowNewWatches && !options?.skipAi && confirmedPool.length > 0) {
    const topConfirmed = confirmedPool.slice(0, 6);
    const candlesBySymbol = loadCandlesBySymbol(
      db,
      topConfirmed.map((c) => c.symbol)
    );
    aiFilter = await evaluateCandidatesWithAi({
      candidates: topConfirmed,
      candlesBySymbol,
      openSymbols,
      regime: breadth.regime,
      pctAbove20Dma: breadth.pct_above_20dma,
      pctAbove50Dma: breadth.pct_above_50dma,
      journalPath,
      geminiFn: options?.geminiFn,
      fetchNewsFn: options?.fetchNewsFn,
    });
    for (const ev of aiFilter.evaluations) {
      aiEvalMap.set(ev.symbol, ev);
    }
    if (breadth.as_of_date) {
      recordAiShadowDecisions({
        date: breadth.as_of_date,
        regime: breadth.regime,
        candidates: topConfirmed,
        evaluations: aiFilter.evaluations,
        shadowPath,
      });
    }
  }

  // Only APPROVE'd setups enter sandbox & top watch sync (fallback defaults to APPROVE)
  const approvedConfirmed = confirmedPool.filter((c) => {
    const ev = aiEvalMap.get(c.symbol);
    return !ev || ev.decision === "APPROVE";
  });
  const watchOnlyConfirmed = confirmedPool.filter((c) => aiEvalMap.get(c.symbol)?.decision === "WATCH");

  const watchPool = [
    ...approvedConfirmed.map((c) => ({
      symbol: c.symbol,
      price: c.close,
      stopLoss: c.suggested_stop_loss,
      target: c.suggested_target,
      notes: `CONFIRMED_AI_OK score=${c.score} vol=${c.volume_ratio}x`,
    })),
    ...watchOnlyConfirmed.map((c) => buildBreakoutWatchAlert(c, "AI_WATCH")),
    ...nearWatches.map((c) => buildBreakoutWatchAlert(c, "NEAR_BREAKOUT_WATCH")),
  ].slice(0, syncCount);

  const syncedAlerts = allowNewWatches ? syncEodWatchAlerts(watchPool, alertsPath) : [];

  // 4. Open sandbox positions ONLY for AI-approved setups and record daily equity
  let sandboxSummary: Record<string, unknown> | null = null;
  let arenaSummary: ArenaComparisonSummary | null = null;
  if (sandboxEnabled && breadth.as_of_date) {
    const openedList = [];
    if (allowNewWatches) {
      for (const c of approvedConfirmed) {
        const res = openSandboxPosition({
          symbol: c.symbol,
          entryPrice: c.close,
          stopLoss: c.suggested_stop_loss,
          target: c.suggested_target,
          entryDate: breadth.as_of_date,
          notes: aiEvalMap.has(c.symbol)
            ? `EOD AI-Approved (${aiEvalMap.get(c.symbol)?.confidence}/10, score=${c.score})`
            : `EOD Confirmed (score=${c.score})`,
          ltpMap: eodPriceMap,
          sandboxPath,
        });
        if (res.opened && res.position) openedList.push(res.position);
      }
    }
    const updatedSbx = recordSandboxDailyEquity(eodPriceMap, breadth.as_of_date, sandboxPath);
    const eq = computeSandboxEquity(updatedSbx, eodPriceMap);
    sandboxSummary = {
      equity_inr: eq.total_equity_inr,
      return_pct: round2(
        ((eq.total_equity_inr - updatedSbx.starting_capital_inr) /
          updatedSbx.starting_capital_inr) *
          100
      ),
      open_count: updatedSbx.open_positions.length,
      closed_today: closedToday.length,
      opened_today: openedList.length,
      postmortems_logged: postMortemsLogged,
    };

    const pullbackPool = runEodScan({
      db,
      symbols,
      topN: 6,
      minVolRatio: 0.9,
      strategy: "pullback",
    });
    const allCandlesBySymbol = loadCandlesBySymbol(db, symbols);
    const arenaRes = await runSandboxArenaEodCycle({
      candlesBySymbol: allCandlesBySymbol,
      ltpMap: eodPriceMap,
      breadth,
      breakoutCandidates: confirmedPool,
      pullbackCandidates: pullbackPool,
      arenaPath,
      journalPath,
      skipAi: options?.skipAi,
      geminiFn: options?.geminiFn,
      fetchNewsFn: options?.fetchNewsFn,
    });
    arenaSummary = arenaRes.summary;
  }

  const digestConfirmed = (approvedConfirmed.length > 0 ? approvedConfirmed : confirmedPool).slice(
    0,
    digestCount
  );
  const digestNear = nearWatches.slice(0, 3);
  const lines = [
    `<b>📊 agy-swing EOD Scan</b> (${esc(breadth.as_of_date ?? "N/A")})`,
    `Regime: <b>${esc(breadth.regime)}</b> | &gt;20DMA: ${breadth.pct_above_20dma}% | &gt;50DMA: ${breadth.pct_above_50dma}%`,
    `Evaluated ${breadth.symbols_evaluated}/${symbols.length} stocks | Synced ${syncedAlerts.length} watches to alerts.json`,
  ];

  if (aiFilter) {
    lines.push(
      aiFilter.used_ai
        ? `🤖 AI Filter (<code>${esc(aiFilter.model)}</code>, ${aiFilter.latency_ms}ms): ${approvedConfirmed.length} APPROVE / ${watchOnlyConfirmed.length} WATCH / ${confirmedPool.slice(0, 6).length - approvedConfirmed.length - watchOnlyConfirmed.length} SKIP`
        : `🤖 AI Filter Fallback (${esc(aiFilter.fallback_reason ?? "unavailable")}) — deterministic order preserved`
    );
  }

  if (!allowNewWatches) {
    lines.push("\n🛡️ <b>DEFENSIVE Regime:</b> Avoiding fresh breakout watches; protect open GTT stops.");
  } else {
    if (digestConfirmed.length > 0) {
      lines.push("\n<b>🚀 Top Breakout Setups (&gt;=1.25x vol):</b>");
      for (const [idx, c] of digestConfirmed.entries()) {
        const ev = aiEvalMap.get(c.symbol);
        const aiTag = ev ? ` | 🤖 ${ev.decision} (${ev.confidence}/10)` : "";
        const aiLine = ev ? `\n  <i>${esc(ev.thesis)}</i>` : "";
        lines.push(
          `<b>#${idx + 1} ${esc(c.symbol)}</b> (Score ${c.score}, ${c.volume_ratio}x vol${esc(aiTag)})\n` +
            `Entry ₹${c.close} | Qty ${c.qty} | SL ₹${c.suggested_stop_loss} | Target ₹${c.suggested_target} | Risk ₹${c.max_risk_inr}` +
            aiLine
        );
      }
    } else {
      lines.push("\nNo confirmed &gt;=1.25x volume breakouts today.");
    }

    const aiSkipped = confirmedPool
      .slice(0, 6)
      .filter((c) => aiEvalMap.get(c.symbol)?.decision === "SKIP");
    if (aiSkipped.length > 0) {
      lines.push("\n<b>🚫 AI Trap/Overlap Skips (Shadow-Tracked):</b>");
      for (const c of aiSkipped) {
        const ev = aiEvalMap.get(c.symbol)!;
        lines.push(
          `• <b>${esc(c.symbol)}</b> (${ev.confidence}/10) — ${esc(ev.risk_flags.join(", ") || ev.thesis)}`
        );
      }
    }

    if (digestNear.length > 0) {
      lines.push("\n<b>👀 Near-Breakout Watchlist (1.05x–1.24x vol):</b>");
      for (const c of digestNear) {
        const triggerPx = round2(c.close * 1.005);
        lines.push(
          `• <b>${esc(c.symbol)}</b> Close ₹${c.close} (${c.volume_ratio}x vol) → Watch &gt; ₹${triggerPx} | Qty ${c.qty} | SL ₹${c.suggested_stop_loss} | Tgt ₹${c.suggested_target}`
        );
      }
    }
  }

  if (sandboxSummary) {
    const retPct = Number(sandboxSummary.return_pct);
    lines.push(
      `\n<b>🧪 Sandbox EOD:</b> Equity <b>₹${Number(sandboxSummary.equity_inr).toFixed(2)}</b> (${retPct >= 0 ? "+" : ""}${retPct.toFixed(2)}%) | Open: ${sandboxSummary.open_count}/2 | Closed: ${sandboxSummary.closed_today}, Opened: ${sandboxSummary.opened_today}`
    );
  }

  if (arenaSummary) {
    const t = arenaSummary.tracks;
    const fmtTrack = (m: typeof t.breakout) =>
      `${m.label}: ₹${m.equity_inr.toFixed(0)} (${m.net_return_pct >= 0 ? "+" : ""}${m.net_return_pct.toFixed(1)}%, ${m.closed_trades}T)`;
    lines.push(
      `<b>🏟️ 3-Metric Arena:</b> ${fmtTrack(t.breakout)} | ${fmtTrack(t.pullback)} | ${fmtTrack(t.gemini_research)} [<code>${esc(arenaSummary.gemini_reliability.reliability_status)}</code>]`
    );
  }

  const notifyRes = options?.skipNotify
    ? { sent: false, skipped: true }
    : await notifyFn(lines.join("\n"), { parseMode: "HTML" });

  return {
    ingest: ingestSummary,
    breadth,
    ai_filter: aiFilter,
    sandbox: sandboxSummary,
    sandbox_arena: arenaSummary,
    top_candidates: digestConfirmed,
    near_breakouts: digestNear,
    synced_alerts_count: syncedAlerts.length,
    telegram: notifyRes,
  };
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      db: { type: "string", default: DEFAULT_DB_PATH },
      watchlist: { type: "string", default: DEFAULT_WATCHLIST_PATH },
      alerts: { type: "string", default: DEFAULT_ALERTS_PATH },
      "skip-ingest": { type: "boolean", default: false },
      "skip-ai": { type: "boolean", default: false },
    },
  });

  const result = await runEodPipeline({
    dbPath: values.db,
    watchlistPath: values.watchlist,
    alertsPath: values.alerts,
    skipIngest: values["skip-ingest"],
    skipAi: values["skip-ai"],
  });
  console.log(JSON.stringify(result, null, 2));
}
