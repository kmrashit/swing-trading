import { parseArgs } from "node:util";
import {
  fetchStockNewsHeadlines,
  generateAndLogTradePostMortem,
  type callGemini,
} from "./ai_analyst.ts";
import {
  DEFAULT_ALERTS_PATH,
  DEFAULT_DB_PATH,
  DEFAULT_JOURNAL_PATH,
  DEFAULT_SANDBOX_ARENA_PATH,
  DEFAULT_WATCHLIST_PATH,
  getIstParts,
  isWithinIstWindow,
  loadEnvFile,
} from "./common.ts";
import { DuckDBClient, loadCandlesBySymbol } from "./db.ts";
import { runEodScan, type ScanCandidate } from "./eod_scan.ts";
import { ingestWatchlist, loadWatchlist } from "./ingest_eod.ts";
import { syncEodWatchAlerts } from "./manage_alerts.ts";
import { sendTelegramOrQueue, type sendTelegramMessage } from "./notify.ts";
import {
  runSandboxArenaEodCycle,
  type ArenaComparisonSummary,
} from "./sandbox_arena.ts";
import { ALL_STRATEGY_IDS, STRATEGY_BADGES } from "./strategies/registry.ts";
import { computeMarketBreadth } from "../.agents/skills/market-breadth-analyzer/scripts/breadth.ts";
import { escHtml as esc } from "./utils/format.ts";
import { round2 } from "./utils/math.ts";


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
  const arenaPath = options?.arenaPath ?? DEFAULT_SANDBOX_ARENA_PATH;
  const journalPath = options?.journalPath ?? DEFAULT_JOURNAL_PATH;
  const notifyFn = options?.notifyFn ?? sendTelegramOrQueue;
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

  // 1. Deterministic EOD scan: confirmed breakouts (>=1.25x vol) + near-breakouts (>=1.05x vol)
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

  // Pure deterministic breakout track: no AI filter/gating on confirmed or near breakouts
  const watchPool = [
    ...confirmedPool.map((c) => ({
      symbol: c.symbol,
      price: c.close,
      stopLoss: c.suggested_stop_loss,
      target: c.suggested_target,
      notes: `CONFIRMED_BREAKOUT score=${c.score} vol=${c.volume_ratio}x`,
    })),
    ...nearWatches.map((c) => buildBreakoutWatchAlert(c, "NEAR_BREAKOUT_WATCH")),
  ].slice(0, syncCount);

  const syncedAlerts = allowNewWatches ? syncEodWatchAlerts(watchPool, alertsPath) : [];

  // 2. Run Sandbox Arena EOD cycle (Track 1 = Breakout, Tracks 2-6 = Pullback, Gemini, VCP, RSI-2, Flag)
  let sandboxSummary: Record<string, unknown> | null = null;
  let arenaSummary: ArenaComparisonSummary | null = null;
  let postMortemsLogged = 0;
  if (sandboxEnabled && breadth.as_of_date) {
    const pullbackPool = runEodScan({
      db,
      symbols,
      topN: 6,
      minVolRatio: 0.9,
      strategy: "pullback",
    });
    const vcpSqueezePool = runEodScan({
      db,
      symbols,
      topN: 6,
      minVolRatio: 1.2,
      strategy: "vcp_squeeze",
    });
    const rsi2ReversionPool = runEodScan({
      db,
      symbols,
      topN: 6,
      minVolRatio: 0.85,
      strategy: "rsi2_reversion",
    });
    const flagMomentumPool = runEodScan({
      db,
      symbols,
      topN: 6,
      minVolRatio: 1.15,
      strategy: "flag_momentum",
    });
    const allCandlesBySymbol = loadCandlesBySymbol(db, symbols);
    const arenaRes = await runSandboxArenaEodCycle({
      candlesBySymbol: allCandlesBySymbol,
      ltpMap: eodPriceMap,
      breadth,
      breakoutCandidates: confirmedPool,
      pullbackCandidates: pullbackPool,
      vcpSqueezeCandidates: vcpSqueezePool,
      rsi2ReversionCandidates: rsi2ReversionPool,
      flagMomentumCandidates: flagMomentumPool,
      arenaPath,
      journalPath,
      skipAi: options?.skipAi,
      geminiFn: options?.geminiFn,
      fetchNewsFn: options?.fetchNewsFn,
    });
    arenaSummary = arenaRes.summary;

    const allClosed = ALL_STRATEGY_IDS.flatMap(
      (id) => arenaRes.closed_trades_by_track[id] ?? []
    );
    for (const t of allClosed) {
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
        geminiFn: options?.skipAi
          ? async () => ({ ok: false, text: "", latency_ms: 0, model: "disabled" })
          : options?.geminiFn,
      });
      postMortemsLogged += 1;
    }

    const t1 = arenaSummary.tracks.breakout;
    sandboxSummary = {
      equity_inr: t1.equity_inr,
      return_pct: t1.net_return_pct,
      open_count: t1.open_count,
      closed_today: arenaRes.closed_today.breakout,
      opened_today: arenaRes.opened_today.breakout,
      postmortems_logged: postMortemsLogged,
    };
  }

  const digestConfirmed = confirmedPool.slice(0, digestCount);
  const digestNear = nearWatches.slice(0, 3);
  const lines = [
    `<b>📊 EOD</b> (${esc(breadth.as_of_date ?? "N/A")} | <b>${esc(breadth.regime)}</b> | &gt;20D ${breadth.pct_above_20dma}% · &gt;50D ${breadth.pct_above_50dma}% | ${syncedAlerts.length} watches)`,
  ];

  if (!allowNewWatches) {
    lines.push("🛡️ DEFENSIVE — no fresh breakout watches.");
  } else {
    if (digestConfirmed.length > 0) {
      lines.push("\n<b>🚀 Breakouts:</b>");
      for (const [idx, c] of digestConfirmed.entries()) {
        lines.push(
          `#${idx + 1} <b>${esc(c.symbol.replace(/\.NS$/, ""))}</b> ₹${c.close} ×${c.qty} | SL ₹${c.suggested_stop_loss} Tgt ₹${c.suggested_target} | ${c.volume_ratio}x`
        );
      }
    } else {
      lines.push("Breakouts: 0 (&gt;=1.25x vol)");
    }

    if (digestNear.length > 0) {
      lines.push("\n<b>👀 Near:</b>");
      for (const c of digestNear) {
        const triggerPx = round2(c.close * 1.005);
        lines.push(
          `• <b>${esc(c.symbol.replace(/\.NS$/, ""))}</b> &gt;₹${triggerPx} ×${c.qty} | SL ₹${c.suggested_stop_loss} Tgt ₹${c.suggested_target} (${c.volume_ratio}x)`
        );
      }
    }
  }

  if (arenaSummary) {
    const t = arenaSummary.tracks;
    const shortLabels: Record<string, string> = {
      breakout: "1. Brk",
      pullback: "2. Pullback",
      gemini_research: "3. Gemini",
      vcp_squeeze: "4. VCP",
      rsi2_reversion: "5. RSI-2",
      flag_momentum: "6. Flag",
    };
    lines.push(`\n<b>🏟️ Arena:</b>`);
    for (const id of ALL_STRATEGY_IDS) {
      const m = t[id];
      const lbl = shortLabels[m.track] ?? m.label;
      const pct = `${m.net_return_pct >= 0 ? "+" : ""}${m.net_return_pct.toFixed(1)}%`;
      lines.push(`\n${STRATEGY_BADGES[id]} <b>${lbl}</b>: ₹${m.equity_inr.toFixed(0)} (${pct}, ${m.open_count}o/${m.closed_trades}c)`);
    }
  }

  const notifyRes = options?.skipNotify
    ? { sent: false, skipped: true }
    : await notifyFn(lines.join("\n"), { parseMode: "HTML" });

  return {
    ingest: ingestSummary,
    breadth,
    ai_filter: null,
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
      scheduled: { type: "boolean", default: false },
    },
  });

  if (values.scheduled && !isWithinIstWindow(17, 0, 17, 45)) {
    console.log(
      JSON.stringify({
        skipped: "outside EOD window (Mon-Fri 17:00-17:45 IST)",
        ist: getIstParts().iso,
      })
    );
    process.exit(0);
  }

  const result = await runEodPipeline({
    dbPath: values.db,
    watchlistPath: values.watchlist,
    alertsPath: values.alerts,
    skipIngest: values["skip-ingest"],
    skipAi: values["skip-ai"],
  });
  console.log(JSON.stringify(result, null, 2));
}
