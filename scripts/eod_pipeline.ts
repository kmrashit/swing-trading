import { parseArgs } from "node:util";
import { DEFAULT_ALERTS_PATH, DEFAULT_DB_PATH, DEFAULT_WATCHLIST_PATH, loadEnvFile } from "./common.ts";
import { DuckDBClient } from "./db.ts";
import { runEodScan } from "./eod_scan.ts";
import { ingestWatchlist, loadWatchlist } from "./ingest_eod.ts";
import { syncEodWatchAlerts } from "./manage_alerts.ts";
import { sendTelegramMessage } from "./notify.ts";
import { computeMarketBreadth } from "../.agents/skills/market-breadth-analyzer/scripts/breadth.ts";

const round2 = (n: number): number => Math.round(n * 100) / 100;

export async function runEodPipeline(options?: {
  dbPath?: string;
  watchlistPath?: string;
  alertsPath?: string;
  skipIngest?: boolean;
  syncTopAlerts?: number;
  topDigestCount?: number;
}): Promise<Record<string, unknown>> {
  loadEnvFile();
  const dbPath = options?.dbPath ?? DEFAULT_DB_PATH;
  const watchlistPath = options?.watchlistPath ?? DEFAULT_WATCHLIST_PATH;
  const alertsPath = options?.alertsPath ?? DEFAULT_ALERTS_PATH;
  const syncCount =
    options?.syncTopAlerts ?? Number(process.env.EOD_SYNC_TOP_ALERTS ?? "5");
  const digestCount = options?.topDigestCount ?? 2;

  let ingestSummary: Record<string, unknown> | null = null;
  if (!options?.skipIngest) {
    ingestSummary = await ingestWatchlist({ dbPath, watchlistPath });
    if (
      Number(ingestSummary.total_rows_upserted) === 0 &&
      Object.keys(ingestSummary.errors as Record<string, string>).length > 0
    ) {
      await sendTelegramMessage(
        "⚠️ agy-swing EOD Ingest Failed\nAll watchlist symbols returned errors. Check logs/eod-err.log."
      );
    }
  }

  const db = new DuckDBClient(dbPath);
  const symbols = loadWatchlist(watchlistPath);
  const breadth = computeMarketBreadth(db);

  // Confirmed breakouts (>= 1.25x volume)
  const confirmed = runEodScan({
    db,
    symbols,
    topN: Math.max(syncCount, digestCount),
    minVolRatio: 1.25,
  });

  // Near-breakout watchlist (>= 1.05x volume, excluding confirmed) for follow-through watch
  const confirmedSet = new Set(confirmed.map((c) => c.symbol));
  const nearWatches = runEodScan({
    db,
    symbols,
    topN: Math.max(syncCount, 3) + confirmed.length,
    minVolRatio: 1.05,
  }).filter((c) => !confirmedSet.has(c.symbol));

  // Avoid syncing new breakout buys in DEFENSIVE markets (< 40% above 20-DMA)
  const allowNewWatches = breadth.regime !== "DEFENSIVE" && breadth.regime !== "NO_DATA";
  const watchPool = [
    ...confirmed.map((c) => ({
      symbol: c.symbol,
      price: c.close,
      stopLoss: c.suggested_stop_loss,
      target: c.suggested_target,
      notes: `CONFIRMED score=${c.score} vol=${c.volume_ratio}x`,
    })),
    ...nearWatches.map((c) => ({
      symbol: c.symbol,
      price: round2(c.close * 1.005),
      stopLoss: c.suggested_stop_loss,
      target: c.suggested_target,
      notes: `NEAR_BREAKOUT_WATCH score=${c.score} vol=${c.volume_ratio}x`,
    })),
  ].slice(0, syncCount);

  const syncedAlerts = allowNewWatches ? syncEodWatchAlerts(watchPool, alertsPath) : [];

  const digestConfirmed = confirmed.slice(0, digestCount);
  const digestNear = nearWatches.slice(0, 3);
  const lines = [
    `📊 *agy-swing EOD Scan* (${breadth.as_of_date ?? "N/A"})`,
    `Regime: *${breadth.regime}* | >20DMA: ${breadth.pct_above_20dma}% | >50DMA: ${breadth.pct_above_50dma}%`,
    `Evaluated ${breadth.symbols_evaluated}/${symbols.length} stocks | Synced ${syncedAlerts.length} watches to alerts.json`,
  ];

  if (!allowNewWatches) {
    lines.push("\n🛡️ *DEFENSIVE Regime:* Avoiding fresh breakout watches; protect open GTT stops.");
  } else {
    if (digestConfirmed.length > 0) {
      lines.push("\n🚀 *Confirmed Breakouts (>=1.25x vol):*");
      for (const [idx, c] of digestConfirmed.entries()) {
        lines.push(
          `*#${idx + 1} ${c.symbol}* (Score ${c.score}, ${c.volume_ratio}x vol)\n` +
            `Entry ₹${c.close} | Qty ${c.qty} | SL ₹${c.suggested_stop_loss} | Target ₹${c.suggested_target} | Risk ₹${c.max_risk_inr}`
        );
      }
    } else {
      lines.push("\nNo confirmed >=1.25x volume breakouts today.");
    }

    if (digestNear.length > 0) {
      lines.push("\n👀 *Near-Breakout Watchlist (1.05x–1.24x vol):*");
      for (const c of digestNear) {
        const triggerPx = round2(c.close * 1.005);
        lines.push(
          `• *${c.symbol}* Close ₹${c.close} (${c.volume_ratio}x vol) → Watch > ₹${triggerPx} | Qty ${c.qty} | SL ₹${c.suggested_stop_loss} | Tgt ₹${c.suggested_target}`
        );
      }
    }
  }

  const notifyRes = await sendTelegramMessage(lines.join("\n"), { parseMode: "Markdown" });
  return {
    ingest: ingestSummary,
    breadth,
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
    },
  });

  const result = await runEodPipeline({
    dbPath: values.db,
    watchlistPath: values.watchlist,
    alertsPath: values.alerts,
    skipIngest: values["skip-ingest"],
  });
  console.log(JSON.stringify(result, null, 2));
}
