import { parseArgs } from "node:util";
import { DEFAULT_ALERTS_PATH, DEFAULT_DB_PATH, DEFAULT_WATCHLIST_PATH, loadEnvFile } from "./common.ts";
import { DuckDBClient } from "./db.ts";
import { runEodScan } from "./eod_scan.ts";
import { ingestWatchlist, loadWatchlist } from "./ingest_eod.ts";
import { syncEodWatchAlerts } from "./manage_alerts.ts";
import { sendTelegramMessage } from "./notify.ts";
import { computeMarketBreadth } from "../.agents/skills/market-breadth-analyzer/scripts/breadth.ts";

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
        `⚠️ agy-swing EOD Ingest Failed\nAll watchlist symbols returned errors. Check logs/eod-err.log.`
      );
    }
  }

  const db = new DuckDBClient(dbPath);
  const symbols = loadWatchlist(watchlistPath);
  const breadth = computeMarketBreadth(db);
  const topCandidates = runEodScan({
    db,
    symbols,
    topN: Math.max(syncCount, digestCount),
  });

  const syncedAlerts = syncEodWatchAlerts(
    topCandidates.slice(0, syncCount).map((c) => ({
      symbol: c.symbol,
      price: c.close,
      stopLoss: c.suggested_stop_loss,
      target: c.suggested_target,
      notes: `EOD_SCAN score=${c.score} vol=${c.volume_ratio}x`,
    })),
    alertsPath
  );

  const digest = topCandidates.slice(0, digestCount);
  const lines = [
    `📊 *agy-swing EOD Scan* (${breadth.as_of_date ?? "N/A"})`,
    `Regime: *${breadth.regime}* | >20DMA: ${breadth.pct_above_20dma}% | >50DMA: ${breadth.pct_above_50dma}%`,
    `Scanned ${symbols.length} watchlist stocks | Synced ${syncedAlerts.length} watches to alerts.json`,
  ];

  if (digest.length === 0) {
    lines.push("\nNo high-quality breakout setups passed ₹5,000 / ₹100-risk filters today.");
  } else {
    for (const [idx, c] of digest.entries()) {
      lines.push(
        `\n*#${idx + 1} ${c.symbol}* (Score ${c.score})\n` +
          `Close ₹${c.close} | Qty ${c.qty} | SL ₹${c.suggested_stop_loss} | Target ₹${c.suggested_target} | Risk ₹${c.max_risk_inr}`
      );
    }
  }

  const notifyRes = await sendTelegramMessage(lines.join("\n"), { parseMode: "Markdown" });
  return {
    ingest: ingestSummary,
    breadth,
    top_candidates: digest,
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
