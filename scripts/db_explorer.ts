import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, resolve } from "node:path";
import { adviseWatchlistSymbolWithGemini } from "./ai_analyst.ts";
import { appendAlertEvent, loadAlertEvents, type AlertEventRecord } from "./alert_events.ts";
import {
  DEFAULT_ALERT_EVENTS_PATH,
  DEFAULT_ALERTS_PATH,
  DEFAULT_DB_PATH,
  DEFAULT_JOBS_DB_PATH,
  DEFAULT_KITE_SNAPSHOT_PATH,
  DEFAULT_SANDBOX_ARENA_PATH,
  DEFAULT_SETTINGS_PATH,
  DEFAULT_WATCHLIST_PATH,
  MAX_HOLD_DAYS,
  MAX_OPEN_POSITIONS,
  MAX_RISK_INR,
  MIN_HOLD_DAYS,
  MIN_RISK_REWARD,
  PROJECT_ROOT,
  TARGET_ALLOCATION_INR,
  TOTAL_CAPITAL_INR,
  getIstParts,
  isWithinIstWindow,
  loadEnvFile,
  normalizeNseSymbol,
} from "./common.ts";
import { DuckDBClient, loadCandlesBySymbol, resolveDuckDbBin, sqlLiteral } from "./db.ts";
import { buildDashboardHtml } from "./db_explorer_ui.ts";
import { runEodPipeline } from "./eod_pipeline.ts";
import { runEodScan } from "./eod_scan.ts";
import {
  backfillFromLocalBhavcopy,
  ingestWatchlist,
  loadWatchlist,
  syncBhavcopyArchive,
} from "./ingest_eod.ts";
import { JOB_NAMES, JobQueue, type JobName } from "./job_queue.ts";
import { loadAlerts, saveAlerts, upsertAlert, type AlertSource } from "./manage_alerts.ts";
import { sendTelegramMessage, sendTelegramOrQueue } from "./notify.ts";
import { runPreClosePipeline } from "./preclose_pipeline.ts";
import { cleanBackgroundApps, dropPageCaches, getRamSnapshot, killCleanablePid } from "./ram_cleaner.ts";
import {
  SETTINGS_FIELDS,
  ensureFirstRunConfig,
  getEnvStatusSummary,
  loadAppSettings,
  updateEnvFile,
  validateAndSaveAppSettings,
} from "./settings.ts";

export interface PresetQuery {
  id: string;
  label: string;
  description: string;
  sql: string;
}

export interface ExplorerOptions {
  dbPath: string;
  host: string;
  port: number;
  maxRows: number;
  queryTimeoutMs: number;
  password?: string;
  jobsDbPath?: string;
  enableScheduler?: boolean;
  logsDir?: string;
  settingsPath?: string;
  envPath?: string;
  alertsPath?: string;
  eventsPath?: string;
}

export interface QueryResult {
  columns: string[];
  rows: Record<string, unknown>[];
  rowCount: number;
  truncated: boolean;
  elapsedMs: number;
  sql: string;
}

export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 4213;
export const DEFAULT_MAX_ROWS = 500;
export const HARD_MAX_ROWS = 2000;
export const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

const SESSION_COOKIE_NAME = "agy_db_session";
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const LOGIN_MAX_FAILS = 5;
const LOGIN_WINDOW_MS = 60_000;

const LATEST_FULL_DATE_SQL = `COALESCE(
  (SELECT MAX(date) FROM (SELECT date FROM daily_ohlcv GROUP BY date HAVING COUNT(*) >= 10)),
  (SELECT MAX(date) FROM daily_ohlcv)
)`;

export const PRESET_QUERIES: PresetQuery[] = [
  {
    id: "overview",
    label: "Overview",
    description: "Total rows, unique symbols, date range, and trading days",
    sql: `SELECT
  COUNT(*) AS total_rows,
  COUNT(DISTINCT symbol) AS unique_symbols,
  CAST(MIN(date) AS VARCHAR) AS first_date,
  CAST(MAX(date) AS VARCHAR) AS latest_date,
  COUNT(DISTINCT date) AS trading_days
FROM daily_ohlcv`,
  },
  {
    id: "coverage",
    label: "Recent Dates",
    description: "Symbol count per recent date (spots partial ingests)",
    sql: `SELECT
  CAST(date AS VARCHAR) AS date,
  COUNT(*) AS symbols
FROM daily_ohlcv
GROUP BY date
ORDER BY date DESC
LIMIT 20`,
  },
  {
    id: "breadth",
    label: "Market Breadth",
    description: "Advancers/decliners and % above 20-DMA & 50-DMA (latest full session)",
    sql: `WITH ranked AS (
  SELECT
    symbol, date, close,
    LAG(close) OVER (PARTITION BY symbol ORDER BY date) AS prev_close,
    AVG(close) OVER (PARTITION BY symbol ORDER BY date ROWS BETWEEN 19 PRECEDING AND CURRENT ROW) AS sma20,
    AVG(close) OVER (PARTITION BY symbol ORDER BY date ROWS BETWEEN 49 PRECEDING AND CURRENT ROW) AS sma50,
    COUNT(*) OVER (PARTITION BY symbol ORDER BY date ROWS BETWEEN 49 PRECEDING AND CURRENT ROW) AS bars50
  FROM daily_ohlcv
)
SELECT
  CAST(MAX(date) AS VARCHAR) AS as_of_date,
  COUNT(*) AS symbols,
  SUM(CASE WHEN close > prev_close THEN 1 ELSE 0 END) AS advancers,
  SUM(CASE WHEN close < prev_close THEN 1 ELSE 0 END) AS decliners,
  ROUND(100.0 * AVG(CASE WHEN close > sma20 THEN 1.0 ELSE 0.0 END), 1) AS pct_above_20dma,
  ROUND(100.0 * AVG(CASE WHEN bars50 >= 50 AND close > sma50 THEN 1.0 ELSE 0.0 END), 1) AS pct_above_50dma
FROM ranked
WHERE date = (${LATEST_FULL_DATE_SQL})`,
  },
  {
    id: "gainers",
    label: "Top Gainers",
    description: "Top 15 gainers in the latest full session",
    sql: `WITH t AS (
  SELECT symbol, date, close, volume,
    LAG(close) OVER (PARTITION BY symbol ORDER BY date) AS prev_close
  FROM daily_ohlcv
)
SELECT
  symbol,
  CAST(date AS VARCHAR) AS date,
  ROUND(close, 2) AS close,
  ROUND(100.0 * (close - prev_close) / NULLIF(prev_close, 0), 2) AS chg_pct,
  volume
FROM t
WHERE date = (${LATEST_FULL_DATE_SQL}) AND prev_close > 0
ORDER BY chg_pct DESC
LIMIT 15`,
  },
  {
    id: "losers",
    label: "Top Losers",
    description: "Top 15 decliners in the latest full session",
    sql: `WITH t AS (
  SELECT symbol, date, close, volume,
    LAG(close) OVER (PARTITION BY symbol ORDER BY date) AS prev_close
  FROM daily_ohlcv
)
SELECT
  symbol,
  CAST(date AS VARCHAR) AS date,
  ROUND(close, 2) AS close,
  ROUND(100.0 * (close - prev_close) / NULLIF(prev_close, 0), 2) AS chg_pct,
  volume
FROM t
WHERE date = (${LATEST_FULL_DATE_SQL}) AND prev_close > 0
ORDER BY chg_pct ASC
LIMIT 15`,
  },
  {
    id: "volume",
    label: "Volume Surges",
    description: "Highest volume ratio vs 20-day average on latest full session",
    sql: `WITH v AS (
  SELECT symbol, date, close, volume,
    AVG(volume) OVER (PARTITION BY symbol ORDER BY date ROWS BETWEEN 20 PRECEDING AND 1 PRECEDING) AS avg_vol_20d
  FROM daily_ohlcv
)
SELECT
  symbol,
  CAST(date AS VARCHAR) AS date,
  ROUND(close, 2) AS close,
  volume,
  ROUND(avg_vol_20d, 0) AS avg_vol_20d,
  ROUND(volume / NULLIF(avg_vol_20d, 0), 2) AS vol_ratio
FROM v
WHERE date = (${LATEST_FULL_DATE_SQL}) AND avg_vol_20d > 0
ORDER BY vol_ratio DESC
LIMIT 20`,
  },
  {
    id: "high52w",
    label: "Near 52W High",
    description: "Stocks trading closest to their 252-day high",
    sql: `WITH w AS (
  SELECT symbol, date, close,
    MAX(high) OVER (PARTITION BY symbol ORDER BY date ROWS BETWEEN 251 PRECEDING AND CURRENT ROW) AS high_52w
  FROM daily_ohlcv
)
SELECT
  symbol,
  ROUND(close, 2) AS close,
  ROUND(high_52w, 2) AS high_52w,
  ROUND(100.0 * (close - high_52w) / NULLIF(high_52w, 0), 2) AS dist_from_high_pct
FROM w
WHERE date = (${LATEST_FULL_DATE_SQL})
ORDER BY dist_from_high_pct DESC
LIMIT 20`,
  },
  {
    id: "under2500",
    label: "Eligible <= ₹2,500",
    description: "Latest full-session prices within the ₹2,500 per-position cap",
    sql: `SELECT
  symbol,
  CAST(date AS VARCHAR) AS date,
  ROUND(close, 2) AS close,
  volume
FROM daily_ohlcv
WHERE date = (${LATEST_FULL_DATE_SQL})
  AND close <= 2500
ORDER BY close DESC`,
  },
  {
    id: "monthly",
    label: "Monthly Coverage",
    description: "Trading days and total OHLCV rows per month",
    sql: `SELECT
  STRFTIME(date, '%Y-%m') AS month,
  COUNT(DISTINCT date) AS trading_days,
  COUNT(DISTINCT symbol) AS symbols,
  COUNT(*) AS rows
FROM daily_ohlcv
GROUP BY month
ORDER BY month DESC
LIMIT 24`,
  },
  {
    id: "stale",
    label: "Stale / Short",
    description: "Symbols missing the latest full date or with fewer than 200 bars",
    sql: `SELECT
  symbol,
  COUNT(*) AS bars,
  CAST(MIN(date) AS VARCHAR) AS first_date,
  CAST(MAX(date) AS VARCHAR) AS last_date
FROM daily_ohlcv
GROUP BY symbol
HAVING MAX(date) < (${LATEST_FULL_DATE_SQL}) OR COUNT(*) < 200
ORDER BY last_date ASC, bars ASC`,
  },
  {
    id: "quality",
    label: "Data Quality",
    description: "Checks for invalid OHLCV prices or negative volumes",
    sql: `SELECT
  COUNT(*) AS total_rows,
  SUM(CASE WHEN open <= 0 OR high <= 0 OR low <= 0 OR close <= 0 THEN 1 ELSE 0 END) AS non_positive_prices,
  SUM(CASE WHEN high < low THEN 1 ELSE 0 END) AS inverted_hl,
  SUM(CASE WHEN volume < 0 THEN 1 ELSE 0 END) AS negative_volume
FROM daily_ohlcv`,
  },
  {
    id: "trades",
    label: "Trade Log",
    description: "Recent recorded trades from trade_log",
    sql: `SELECT
  trade_id, symbol, side, qty, entry_price, stop_loss, target, status,
  CAST(updated_at AS VARCHAR) AS updated_at, notes
FROM trade_log
ORDER BY updated_at DESC
LIMIT 50`,
  },
  {
    id: "summarize",
    label: "Summarize OHLCV",
    description: "DuckDB built-in statistical summary of daily_ohlcv",
    sql: `SUMMARIZE daily_ohlcv`,
  },
];

const ALLOWED_START_KEYWORDS = new Set([
  "SELECT", "WITH", "SHOW", "DESCRIBE", "DESC", "SUMMARIZE", "EXPLAIN", "FROM", "VALUES", "TABLE",
]);

const FORBIDDEN_KEYWORDS = new Set([
  "INSERT", "UPDATE", "DELETE", "DROP", "CREATE", "ALTER", "TRUNCATE", "REPLACE", "MERGE",
  "ATTACH", "DETACH", "COPY", "EXPORT", "IMPORT", "INSTALL", "LOAD", "SET", "RESET",
  "CHECKPOINT", "VACUUM", "CALL", "USE", "PRAGMA", "FORCE", "GRANT", "REVOKE", "COMMENT", "REINDEX",
]);

const FORBIDDEN_FUNCTION_PATTERN =
  /\b(read_csv|read_csv_auto|read_parquet|read_json|read_json_auto|read_ndjson|read_text|read_blob|glob|http_get|getenv|current_setting|duckdb_secrets|duckdb_settings)\s*\(/i;

function stripLiteralsAndComments(input: string): string {
  let out = "";
  let i = 0;
  const n = input.length;
  while (i < n) {
    const ch = input[i];
    const next = input[i + 1];
    if (ch === "-" && next === "-") {
      i += 2;
      while (i < n && input[i] !== "\n") i++;
      out += " ";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < n && !(input[i] === "*" && input[i + 1] === "/")) i++;
      i += 2;
      out += " ";
      continue;
    }
    if (ch === "'") {
      i++;
      while (i < n) {
        if (input[i] === "'" && input[i + 1] === "'") { i += 2; continue; }
        if (input[i] === "'") { i++; break; }
        i++;
      }
      out += " '' ";
      continue;
    }
    if (ch === '"') {
      i++;
      let ident = "";
      while (i < n) {
        if (input[i] === '"' && input[i + 1] === '"') { ident += '"'; i += 2; continue; }
        if (input[i] === '"') { i++; break; }
        ident += input[i++];
      }
      out += ` "${ident}" `;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

export function validateReadOnlySql(
  rawSql: string
): { ok: true; sql: string; wrappable: boolean } | { ok: false; error: string } {
  const trimmed = rawSql.trim().replace(/;+\s*$/, "").trim();
  if (!trimmed) return { ok: false, error: "SQL query cannot be empty." };
  if (trimmed.length > 20_000) return { ok: false, error: "SQL query exceeds maximum length (20,000 chars)." };

  const sanitized = stripLiteralsAndComments(trimmed).trim();
  if (!sanitized) return { ok: false, error: "SQL query contains no executable statement." };
  if (sanitized.includes(";")) return { ok: false, error: "Only a single read-only SQL statement is allowed." };

  const firstMatch = sanitized.match(/^([A-Za-z_]+)/);
  const firstKeyword = firstMatch ? firstMatch[1].toUpperCase() : "";
  if (!ALLOWED_START_KEYWORDS.has(firstKeyword)) {
    return {
      ok: false,
      error: `Only read-only queries (${Array.from(ALLOWED_START_KEYWORDS).join(", ")}) are allowed.`,
    };
  }

  const keywordView = sanitized.replace(/"(?:""|[^"])*"/g, " ");
  const tokens = keywordView.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? [];
  for (const tok of tokens) {
    const upper = tok.toUpperCase();
    if (FORBIDDEN_KEYWORDS.has(upper)) {
      return { ok: false, error: `Forbidden keyword '${upper}' in read-only explorer.` };
    }
  }
  if (FORBIDDEN_FUNCTION_PATTERN.test(keywordView)) {
    return { ok: false, error: "External file/environment reader functions are disabled in the web explorer." };
  }

  const wrappable =
    firstKeyword === "SELECT" || firstKeyword === "WITH" || firstKeyword === "FROM" || firstKeyword === "VALUES";
  return { ok: true, sql: trimmed, wrappable };
}

export function buildSymbolHistorySql(symbolInput: string): string {
  const symbol = normalizeNseSymbol(symbolInput);
  const safe = symbol.replace(/'/g, "''");
  return `WITH s AS (
  SELECT
    date, open, high, low, close, volume,
    LAG(close) OVER (ORDER BY date) AS prev_close,
    AVG(close) OVER (ORDER BY date ROWS BETWEEN 19 PRECEDING AND CURRENT ROW) AS sma20,
    AVG(close) OVER (ORDER BY date ROWS BETWEEN 49 PRECEDING AND CURRENT ROW) AS sma50
  FROM daily_ohlcv
  WHERE symbol = '${safe}'
)
SELECT
  CAST(date AS VARCHAR) AS date,
  ROUND(open, 2) AS open,
  ROUND(high, 2) AS high,
  ROUND(low, 2) AS low,
  ROUND(close, 2) AS close,
  ROUND(100.0 * (close - prev_close) / NULLIF(prev_close, 0), 2) AS chg_pct,
  volume,
  ROUND(sma20, 2) AS sma20,
  ROUND(sma50, 2) AS sma50
FROM s
ORDER BY date DESC
LIMIT 60`;
}

export async function runReadOnlyQuery(
  rawSql: string,
  options: {
    dbPath: string;
    cliBin?: string;
    maxRows?: number;
    timeoutMs?: number;
  }
): Promise<QueryResult> {
  const validation = validateReadOnlySql(rawSql);
  if (!validation.ok) throw new Error(validation.error);
  if (!existsSync(options.dbPath)) throw new Error(`DuckDB database not found at ${options.dbPath}`);

  const cliBin = options.cliBin ?? resolveDuckDbBin();
  const limit = Math.max(1, Math.min(HARD_MAX_ROWS, Math.floor(options.maxRows ?? DEFAULT_MAX_ROWS)));
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const execSql = validation.wrappable
    ? `SELECT * FROM (${validation.sql}) AS _agy_q LIMIT ${limit + 1};`
    : `${validation.sql};`;

  const started = performance.now();
  const proc = Bun.spawn([cliBin, "-readonly", options.dbPath, "-json"], {
    stdin: new TextEncoder().encode(execSql),
    stdout: "pipe",
    stderr: "pipe",
  });

  let timedOut = false;
  let exceededBytes = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try { proc.kill("SIGKILL"); } catch {}
  }, timeoutMs);

  try {
    const reader = proc.stdout.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_OUTPUT_BYTES) {
        exceededBytes = true;
        try { proc.kill("SIGKILL"); } catch {}
        break;
      }
      chunks.push(value);
    }
    const stderrText = (await new Response(proc.stderr).text()).trim();
    const exitCode = await proc.exited;
    const elapsedMs = Math.round((performance.now() - started) * 10) / 10;

    if (timedOut) throw new Error(`Query timed out after ${timeoutMs}ms.`);
    if (exceededBytes) {
      throw new Error(`Query result exceeded ${Math.round(MAX_OUTPUT_BYTES / (1024 * 1024))} MB limit.`);
    }
    if (exitCode !== 0) throw new Error(stderrText || `DuckDB exited with code ${exitCode}`);

    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const output = new TextDecoder().decode(merged).trim();
    if (!output) {
      return { columns: [], rows: [], rowCount: 0, truncated: false, elapsedMs, sql: validation.sql };
    }
    const parsed = JSON.parse(output);
    if (!Array.isArray(parsed)) throw new Error("Unexpected non-array JSON output from DuckDB.");

    const truncated = parsed.length > limit;
    const rows = (truncated ? parsed.slice(0, limit) : parsed) as Record<string, unknown>[];
    const columnSet = new Set<string>();
    for (const row of rows) {
      if (row && typeof row === "object") {
        for (const key of Object.keys(row)) columnSet.add(key);
      }
    }
    return {
      columns: Array.from(columnSet),
      rows,
      rowCount: rows.length,
      truncated,
      elapsedMs,
      sql: validation.sql,
    };
  } finally {
    clearTimeout(timer);
  }
}

/* ---------- FAST MTIME-BASED CACHES ---------- */
const jsonFileCache = new Map<string, { sig: string; data: unknown }>();
function readCachedJson<T>(filePath: string, fallback: T): T {
  if (!existsSync(filePath)) return fallback;
  try {
    const st = statSync(filePath);
    const sig = `${st.mtimeMs}:${st.size}`;
    const hit = jsonFileCache.get(filePath);
    if (hit && hit.sig === sig) return hit.data as T;
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as T;
    jsonFileCache.set(filePath, { sig, data: parsed });
    return parsed;
  } catch {
    return fallback;
  }
}

interface CachedMeta {
  sig: string;
  payload: {
    dbFile: string;
    dbExists: boolean;
    dbSizeBytes: number;
    mode: string;
    maxRows: number;
    hardMaxRows: number;
    tables: Array<{ name: string; estimatedRows: number; columns: Array<{ name: string; type: string }> }>;
    overview: Record<string, unknown> | null;
    tradeLog: Record<string, unknown>[];
    presets: PresetQuery[];
    error: string | null;
  };
}

/** Loads tables, columns, overview, and recent trade_log in ONE single DuckDB CLI spawn. */
async function loadMetaSingleSpawn(
  dbPath: string,
  cliBin: string,
  maxRows: number,
  cache: { current: CachedMeta | null },
  force = false
) {
  const exists = existsSync(dbPath);
  const st = exists ? statSync(dbPath) : null;
  const sig = st ? `${st.mtimeMs}:${st.size}` : "missing";
  if (!force && cache.current && cache.current.sig === sig) {
    return { ...cache.current.payload, cached: true };
  }

  let tables: CachedMeta["payload"]["tables"] = [];
  let overview: Record<string, unknown> | null = null;
  let tradeLog: Record<string, unknown>[] = [];
  let error: string | null = null;

  if (exists) {
    const combinedSql = `
SELECT 'TABLE' AS kind, table_name AS a, CAST(estimated_size AS VARCHAR) AS b, '' AS c, 0 AS ord, '' AS extra
FROM duckdb_tables() WHERE schema_name = 'main'
UNION ALL
SELECT 'COL' AS kind, table_name AS a, column_name AS b, data_type AS c, column_index AS ord, '' AS extra
FROM duckdb_columns() WHERE schema_name = 'main'
UNION ALL
SELECT 'OV' AS kind,
  CAST(COUNT(*) AS VARCHAR) AS a,
  CAST(COUNT(DISTINCT symbol) AS VARCHAR) AS b,
  CAST(MIN(date) AS VARCHAR) AS c,
  COUNT(DISTINCT date) AS ord,
  CAST(MAX(date) AS VARCHAR) AS extra
FROM daily_ohlcv
UNION ALL
SELECT 'TRADE' AS kind, trade_id AS a, symbol AS b, side AS c, qty AS ord,
  json_object(
    'trade_id', trade_id, 'symbol', symbol, 'side', side, 'qty', qty,
    'entry_price', entry_price, 'stop_loss', stop_loss, 'target', target,
    'status', status, 'notes', notes, 'updated_at', CAST(updated_at AS VARCHAR)
  )::VARCHAR AS extra
FROM (SELECT * FROM trade_log ORDER BY updated_at DESC LIMIT 30)
ORDER BY kind, a, ord;`;
    try {
      const res = await runReadOnlyQuery(combinedSql, { dbPath, cliBin, maxRows: 1000 });
      const colsByTable = new Map<string, Array<{ name: string; type: string }>>();
      const tableRows: Array<{ name: string; estimatedRows: number }> = [];
      for (const r of res.rows) {
        const kind = String(r.kind);
        if (kind === "TABLE") {
          tableRows.push({ name: String(r.a), estimatedRows: Number(r.b ?? 0) });
        } else if (kind === "COL") {
          const t = String(r.a);
          const list = colsByTable.get(t) ?? [];
          list.push({ name: String(r.b), type: String(r.c) });
          colsByTable.set(t, list);
        } else if (kind === "OV") {
          overview = {
            total_rows: Number(r.a ?? 0),
            unique_symbols: Number(r.b ?? 0),
            first_date: r.c || null,
            latest_date: r.extra || null,
            trading_days: Number(r.ord ?? 0),
          };
        } else if (kind === "TRADE" && typeof r.extra === "string") {
          try {
            tradeLog.push(JSON.parse(r.extra) as Record<string, unknown>);
          } catch {}
        }
      }
      tables = tableRows.map((t) => ({
        name: t.name,
        estimatedRows: t.estimatedRows,
        columns: colsByTable.get(t.name) ?? [],
      }));
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
  }

  const payload: CachedMeta["payload"] = {
    dbFile: basename(dbPath),
    dbExists: exists,
    dbSizeBytes: st?.size ?? 0,
    mode: "readonly",
    maxRows,
    hardMaxRows: HARD_MAX_ROWS,
    tables,
    overview,
    tradeLog,
    presets: PRESET_QUERIES,
    error,
  };
  cache.current = { sig, payload };
  return { ...payload, cached: false };
}

/* ---------- SECURITY HELPERS ---------- */
function sha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}
function safePasswordEquals(supplied: string, expected: string): boolean {
  return timingSafeEqual(sha256(supplied), sha256(expected));
}
function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
}
function isSameOrigin(req: Request): boolean {
  const origin = req.headers.get("origin");
  if (!origin) return true;
  const host = req.headers.get("host");
  if (!host) return false;
  try { return new URL(origin).host === host; } catch { return false; }
}
function parseCookies(header: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) out[key] = decodeURIComponent(val);
  }
  return out;
}
function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

const LOG_ALLOWLIST: Record<string, { out: string; err: string }> = {
  eod: { out: "eod-out.log", err: "eod-err.log" },
  preclose: { out: "preclose-out.log", err: "preclose-err.log" },
  watcher: { out: "watcher-out.log", err: "watcher-err.log" },
  tg: { out: "tg-out.log", err: "tg-err.log" },
  "db-ui": { out: "db-ui-out.log", err: "db-ui-err.log" },
};

function readLogTail(logsDir: string, worker: string, stream: "out" | "err", maxLines: number): {
  worker: string;
  stream: string;
  file: string;
  exists: boolean;
  sizeBytes: number;
  lines: string[];
} {
  const entry = LOG_ALLOWLIST[worker] ?? LOG_ALLOWLIST["db-ui"];
  const fileName = stream === "err" ? entry.err : entry.out;
  const fullPath = resolve(logsDir, fileName);
  if (!existsSync(fullPath)) {
    return { worker, stream, file: fileName, exists: false, sizeBytes: 0, lines: [] };
  }
  const st = statSync(fullPath);
  // Read only the last ~64KB so large logs never spike RAM on Poco X3.
  const MAX_TAIL_BYTES = 65_536;
  const raw = readFileSync(fullPath, "utf8");
  const slice = raw.length > MAX_TAIL_BYTES ? raw.slice(-MAX_TAIL_BYTES) : raw;
  const lines = slice.split(/\r?\n/);
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  const safeCount = Math.max(10, Math.min(400, Math.floor(maxLines || 120)));
  return {
    worker,
    stream,
    file: fileName,
    exists: true,
    sizeBytes: st.size,
    lines: lines.slice(-safeCount),
  };
}

let pm2Cache: { at: number; data: unknown[] } = { at: 0, data: [] };
function readPm2Workers(): unknown[] {
  const now = Date.now();
  if (now - pm2Cache.at < 5000 && pm2Cache.data.length > 0) return pm2Cache.data;
  try {
    const proc = Bun.spawnSync(["pm2", "jlist"], { stdout: "pipe", stderr: "pipe" });
    if (proc.exitCode !== 0) return pm2Cache.data;
    const raw = JSON.parse(new TextDecoder().decode(proc.stdout)) as Array<Record<string, any>>;
    const data = raw.map((p) => ({
      name: String(p.name ?? ""),
      status: String(p.pm2_env?.status ?? "unknown"),
      memMb: Math.round((Number(p.monit?.memory ?? 0) / 1048576) * 10) / 10,
      cpu: Number(p.monit?.cpu ?? 0),
      restarts: Number(p.pm2_env?.restart_time ?? 0),
      uptimeMs: p.pm2_env?.pm_uptime ? Math.max(0, now - Number(p.pm2_env.pm_uptime)) : 0,
      cron: p.pm2_env?.cron_restart ? String(p.pm2_env.cron_restart) : null,
    }));
    pm2Cache = { at: now, data };
    return data;
  } catch {
    return pm2Cache.data;
  }
}

export function createExplorerServer(options: ExplorerOptions) {
  let currentPassword = options.password?.trim() ?? "";
  if (!currentPassword && !isLoopbackHost(options.host)) {
    throw new Error(
      `Refusing to bind ${options.host}:${options.port} without DB_EXPLORER_PASSWORD set in .env.`
    );
  }

  let authEnabled = currentPassword.length > 0;
  const cliBin = resolveDuckDbBin();
  const startedAt = Date.now();
  const sessions = new Map<string, number>();
  const failedAttempts = new Map<string, number[]>();
  const metaCache: { current: CachedMeta | null } = { current: null };
  const logsDir = options.logsDir ?? resolve(PROJECT_ROOT, "logs");
  const jobsDbPath = options.jobsDbPath ?? DEFAULT_JOBS_DB_PATH;
  const settingsPath = options.settingsPath ?? DEFAULT_SETTINGS_PATH;
  const envPath = options.envPath ?? resolve(PROJECT_ROOT, ".env");
  const alertsPath = options.alertsPath ?? DEFAULT_ALERTS_PATH;
  const eventsPath = options.eventsPath ?? DEFAULT_ALERT_EVENTS_PATH;
  const queue = new JobQueue(jobsDbPath);
  const schedulerEnabled = options.enableScheduler ?? false;
  let workerBusy = false;
  let schedulerTimer: ReturnType<typeof setInterval> | null = null;

  queue.recoverStaleRunningJobs();

  // Pre-warm metadata cache asynchronously so the first page load is instant.
  void loadMetaSingleSpawn(options.dbPath, cliBin, options.maxRows, metaCache).catch(() => {});

  async function executeJob(jobName: JobName, payloadJson?: string | null): Promise<unknown> {
    if (jobName === "preclose") {
      return await runPreClosePipeline({ dbPath: options.dbPath });
    }
    if (jobName === "eod") {
      const res = await runEodPipeline({ dbPath: options.dbPath });
      metaCache.current = null;
      return res;
    }
    if (jobName === "ingest") {
      const res = await ingestWatchlist({ dbPath: options.dbPath });
      metaCache.current = null;
      return res;
    }
    if (jobName === "backfill-2y") {
      const sync = await syncBhavcopyArchive({ days: 730 });
      const symbols = loadWatchlist(DEFAULT_WATCHLIST_PATH);
      const back = await backfillFromLocalBhavcopy({ dbPath: options.dbPath, symbols });
      metaCache.current = null;
      return { sync, backfill: back };
    }
    if (jobName === "backfill-symbol") {
      const parsed = payloadJson ? (JSON.parse(payloadJson) as { symbol?: string }) : {};
      const sym = normalizeNseSymbol(String(parsed.symbol ?? ""));
      const back = await backfillFromLocalBhavcopy({ dbPath: options.dbPath, symbols: [sym] });
      metaCache.current = null;
      return { symbol: sym, backfill: back };
    }
    if (jobName === "scan") {
      const db = new DuckDBClient(options.dbPath);
      db.initSchema();
      const symbols = loadWatchlist(DEFAULT_WATCHLIST_PATH);
      const setups = runEodScan({ db, symbols, topN: 5 });
      return { count: setups.length, top: setups.slice(0, 5).map((s) => ({ symbol: s.symbol, score: s.score, close: s.close })) };
    }
    throw new Error(`Unsupported job: ${jobName}`);
  }

  async function tickWorkerLoop(): Promise<void> {
    if (workerBusy) return;
    workerBusy = true;
    try {
      // 1. Auto-schedule missed or due weekday jobs (with offline catch-up).
      if (schedulerEnabled) {
        const ist = getIstParts();
        if (isWithinIstWindow(15, 5, 15, 28) && !queue.hasRunOrQueuedForDate("preclose", ist.date)) {
          queue.enqueueJob("preclose", "scheduled");
        }
        if (isWithinIstWindow(17, 15, 23, 55) && !queue.hasRunOrQueuedForDate("eod", ist.date)) {
          const isCatchup = ist.hours > 17 || (ist.hours === 17 && ist.minutes >= 45);
          queue.enqueueJob("eod", isCatchup ? "catchup" : "scheduled");
        }
      }

      // 2. Execute next due job (1 at a time so DuckDB never contends).
      const job = queue.claimNextDueJob();
      if (job) {
        const t0 = performance.now();
        try {
          const summary = await executeJob(job.job_name, job.payload_json);
          queue.markJobCompleted(job.id, performance.now() - t0, summary);
          console.log(`[agy-jobs] #${job.id} ${job.job_name} (${job.trigger}) COMPLETED`);
        } catch (err) {
          const updated = queue.markJobFailedOrRetry(job.id, err, performance.now() - t0);
          console.error(
            `[agy-jobs] #${job.id} ${job.job_name} attempt ${job.attempt}/${job.max_attempts} -> ${updated?.status}: ${
              err instanceof Error ? err.message : String(err)
            }`
          );
        }
      }

      // 3. Flush offline Telegram outbox when connectivity returns.
      if (schedulerEnabled && queue.getOutboxPendingCount() > 0) {
        const flushed = await queue.flushTelegramOutbox(sendTelegramMessage);
        if (flushed.sent > 0) {
          console.log(`[agy-outbox] Flushed ${flushed.sent} queued Telegram message(s); ${flushed.remaining} remaining.`);
        }
      }
    } finally {
      workerBusy = false;
    }
  }

  if (schedulerEnabled) {
    schedulerTimer = setInterval(() => {
      void tickWorkerLoop();
    }, 30_000);
    setTimeout(() => {
      void tickWorkerLoop();
    }, 5_000);
  }

  function pruneSessions(now: number): void {
    for (const [token, expiresAt] of sessions) {
      if (expiresAt <= now) sessions.delete(token);
    }
  }

  function isAuthenticated(req: Request): boolean {
    if (!authEnabled) return true;
    const now = Date.now();
    pruneSessions(now);

    const authHeader = req.headers.get("authorization");
    if (authHeader) {
      if (authHeader.startsWith("Bearer ")) {
        return safePasswordEquals(authHeader.slice(7).trim(), currentPassword);
      }
      if (authHeader.startsWith("Basic ")) {
        try {
          const decoded = Buffer.from(authHeader.slice(6).trim(), "base64").toString("utf8");
          const sep = decoded.indexOf(":");
          if (sep >= 0 && safePasswordEquals(decoded.slice(sep + 1), currentPassword)) return true;
        } catch {
          return false;
        }
      }
    }

    const token = parseCookies(req.headers.get("cookie"))[SESSION_COOKIE_NAME];
    if (!token) return false;
    const expiresAt = sessions.get(token);
    if (!expiresAt || expiresAt <= now) {
      sessions.delete(token);
      return false;
    }
    return true;
  }

  const server = Bun.serve({
    hostname: options.host,
    port: options.port,
    async fetch(req, server) {
      const url = new URL(req.url);
      const authed = isAuthenticated(req);

      if (
        (req.method === "GET" || req.method === "HEAD") &&
        (url.pathname === "/assets/brand-logo.png" ||
          url.pathname === "/assets/brand-logo-192.png" ||
          url.pathname === "/favicon.ico" ||
          url.pathname === "/apple-touch-icon.png")
      ) {
        const assetName =
          url.pathname === "/assets/brand-logo.png"
            ? "brand-logo.png"
            : url.pathname === "/apple-touch-icon.png"
              ? "apple-touch-icon.png"
              : "brand-logo-192.png";
        const logoPath = resolve(PROJECT_ROOT, "assets", assetName);
        if (!existsSync(logoPath)) return jsonResponse({ error: "Logo not found" }, 404);
        return new Response(req.method === "HEAD" ? null : Bun.file(logoPath), {
          headers: {
            "Content-Type": "image/png",
            "Cache-Control": "public, max-age=86400",
            "X-Content-Type-Options": "nosniff",
          },
        });
      }

      if (req.method === "GET" && url.pathname === "/manifest.json") {
        return new Response(
          JSON.stringify({
            name: "agy-swing Control Center",
            short_name: "agy-swing",
            start_url: "/",
            display: "standalone",
            background_color: "#0b1110",
            theme_color: "#22c55e",
            icons: [
              { src: "/assets/brand-logo-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
              { src: "/assets/brand-logo.png", sizes: "512x512", type: "image/png", purpose: "any" },
            ],
          }),
          {
            headers: {
              "Content-Type": "application/manifest+json; charset=utf-8",
              "Cache-Control": "public, max-age=86400",
            },
          }
        );
      }

      if (req.method === "GET" && url.pathname === "/") {
        return new Response(buildDashboardHtml({ authEnabled, authed }), {
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          },
        });
      }

      if (req.method === "POST" && url.pathname === "/api/login") {
        if (!authEnabled) return jsonResponse({ ok: true, authRequired: false });
        if (!isSameOrigin(req)) return jsonResponse({ error: "Cross-origin requests are blocked." }, 403);

        const clientIp =
          req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
          server.requestIP(req)?.address ||
          "unknown";
        const now = Date.now();
        const recent = (failedAttempts.get(clientIp) ?? []).filter((t) => now - t < LOGIN_WINDOW_MS);
        if (recent.length >= LOGIN_MAX_FAILS) {
          failedAttempts.set(clientIp, recent);
          return jsonResponse({ error: "Too many failed attempts. Try again in 1 minute." }, 429);
        }

        let body: { password?: unknown };
        try { body = (await req.json()) as { password?: unknown }; }
        catch { return jsonResponse({ error: "Invalid JSON body." }, 400); }

        if (typeof body.password !== "string" || !safePasswordEquals(body.password, currentPassword)) {
          recent.push(now);
          failedAttempts.set(clientIp, recent);
          return jsonResponse({ error: "Invalid password." }, 401);
        }

        failedAttempts.delete(clientIp);
        const token = randomBytes(32).toString("hex");
        sessions.set(token, now + SESSION_TTL_MS);
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            "Set-Cookie": `${SESSION_COOKIE_NAME}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(
              SESSION_TTL_MS / 1000
            )}`,
          },
        });
      }

      if (req.method === "POST" && url.pathname === "/api/logout") {
        if (!isSameOrigin(req)) return jsonResponse({ error: "Cross-origin requests are blocked." }, 403);
        const token = parseCookies(req.headers.get("cookie"))[SESSION_COOKIE_NAME];
        if (token) sessions.delete(token);
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            "Set-Cookie": `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`,
          },
        });
      }

      if (req.method === "GET" && url.pathname === "/api/health") {
        if (!authed) return jsonResponse({ status: "ok", authRequired: true });
        const dbExists = existsSync(options.dbPath);
        return jsonResponse({
          status: "ok",
          authRequired: authEnabled,
          mode: "readonly",
          dbExists,
          dbSizeBytes: dbExists ? statSync(options.dbPath).size : 0,
          uptimeSec: Math.round((Date.now() - startedAt) / 1000),
        });
      }

      if (!authed) return jsonResponse({ error: "Authentication required." }, 401);

      if (req.method === "GET" && url.pathname === "/api/user") {
        const meta = await loadMetaSingleSpawn(options.dbPath, cliBin, options.maxRows, metaCache);
        const watchlist = readCachedJson<{ symbols?: string[] }>(DEFAULT_WATCHLIST_PATH, { symbols: [] });
        const kite = readCachedJson<Record<string, unknown> | null>(DEFAULT_KITE_SNAPSHOT_PATH, null);
        const settings = loadAppSettings(settingsPath);
        return jsonResponse({
          generatedAt: new Date().toISOString(),
          rules: {
            totalCapitalInr: settings.total_capital_inr,
            maxRiskInr: settings.max_risk_inr,
            maxOpenPositions: settings.max_open_positions,
            targetAllocationInr: Math.round(settings.total_capital_inr / Math.max(1, settings.max_open_positions)),
            minRiskReward: settings.min_risk_reward,
            minHoldDays: settings.min_hold_days,
            maxHoldDays: settings.max_hold_days,
          },
          watchlistCount: watchlist.symbols?.length ?? 0,
          kite,
          tradeLog: meta.tradeLog,
          dbOverview: meta.overview,
        });
      }

      if (req.method === "POST" && url.pathname === "/api/trades/buy") {
        if (!isSameOrigin(req)) return jsonResponse({ error: "Cross-origin requests are blocked." }, 403);
        let body: {
          symbol?: string;
          qty?: number;
          entryPrice?: number;
          stopLoss?: number;
          target?: number;
          notes?: string;
        };
        try { body = (await req.json()) as typeof body; }
        catch { return jsonResponse({ error: "Invalid JSON body." }, 400); }
        try {
          const sym = normalizeNseSymbol(String(body.symbol ?? ""));
          const qty = Math.round(Number(body.qty));
          const entry = Number(body.entryPrice);
          const sl = Number(body.stopLoss);
          const tgt = Number(body.target);
          if (!Number.isInteger(qty) || qty <= 0) throw new Error("Qty must be a positive integer.");
          if (!Number.isFinite(entry) || entry <= 0) throw new Error("Entry price must be > 0.");
          if (!Number.isFinite(sl) || sl <= 0 || sl >= entry) throw new Error("Stop-loss must be > 0 and below entry.");
          if (!Number.isFinite(tgt) || tgt <= entry) throw new Error("Target must be above entry.");
          const tradeId = `TRD-${sym.replace(".NS", "")}-${Date.now()}`;
          const notes = String(body.notes ?? "Logged via Control Center (local ledger)").slice(0, 300);
          const db = new DuckDBClient(options.dbPath);
          db.initSchema();
          db.execute(
            `INSERT INTO trade_log (trade_id, symbol, side, qty, entry_price, stop_loss, target, status, notes, updated_at)
             VALUES (${sqlLiteral(tradeId)}, ${sqlLiteral(sym)}, 'BUY', ${sqlLiteral(qty)}, ${sqlLiteral(entry)},
                     ${sqlLiteral(sl)}, ${sqlLiteral(tgt)}, 'OPEN', ${sqlLiteral(notes)}, CURRENT_TIMESTAMP);`
          );
          metaCache.current = null;
          return jsonResponse({ ok: true, tradeId, symbol: sym, qty, entryPrice: entry, stopLoss: sl, target: tgt });
        } catch (err) {
          return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, 400);
        }
      }

      if (req.method === "POST" && url.pathname === "/api/trades/sell") {
        if (!isSameOrigin(req)) return jsonResponse({ error: "Cross-origin requests are blocked." }, 403);
        let body: { tradeId?: string; exitPrice?: number; notes?: string };
        try { body = (await req.json()) as typeof body; }
        catch { return jsonResponse({ error: "Invalid JSON body." }, 400); }
        try {
          const tradeId = String(body.tradeId ?? "").trim();
          const exitPrice = body.exitPrice != null && Number(body.exitPrice) > 0 ? Number(body.exitPrice) : null;
          if (!tradeId) throw new Error("Missing tradeId.");
          const db = new DuckDBClient(options.dbPath);
          db.initSchema();
          const existing = db.query<{ trade_id: string; notes: string | null }>(
            `SELECT trade_id, notes FROM trade_log WHERE trade_id = ${sqlLiteral(tradeId)} LIMIT 1;`
          );
          if (existing.length === 0) throw new Error(`Trade '${tradeId}' not found.`);
          const exitNote = `CLOSED${exitPrice ? ` @ ₹${exitPrice.toFixed(2)}` : ""}${body.notes ? ` — ${String(body.notes).trim()}` : ""}`;
          const mergedNotes = [existing[0].notes, exitNote].filter(Boolean).join(" | ").slice(0, 400);
          db.execute(
            `UPDATE trade_log SET status = 'CLOSED', notes = ${sqlLiteral(mergedNotes)}, updated_at = CURRENT_TIMESTAMP
             WHERE trade_id = ${sqlLiteral(tradeId)};`
          );
          metaCache.current = null;
          return jsonResponse({ ok: true, tradeId, status: "CLOSED", exitPrice });
        } catch (err) {
          return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, 400);
        }
      }

      if (req.method === "GET" && url.pathname === "/api/arena") {
        return jsonResponse(readCachedJson(DEFAULT_SANDBOX_ARENA_PATH, { tracks: {} }));
      }

      if (req.method === "GET" && url.pathname === "/api/alerts") {
        const storedEvents = loadAlertEvents(eventsPath);
        const rawAlerts = loadAlerts(alertsPath);
        const legacyTriggered: AlertEventRecord[] = rawAlerts
          .filter((a) => a.status === "TRIGGERED" && a.triggered_at)
          .map((a) => ({
            id: `LEGACY-${a.id}`,
            type: a.condition === "ABOVE" ? "BUY_ALERT" : "SELL_ALERT",
            symbol: a.symbol,
            price: a.price,
            stop_loss: a.stop_loss ?? null,
            target: a.target ?? null,
            suggested_target: null,
            source: a.source ?? "EOD_SCAN",
            message: `${a.condition} ₹${Number(a.price).toFixed(2)} triggered${a.notes ? ` — ${a.notes}` : ""}`,
            ip_status: "SKIPPED",
            telegram_status: "SENT",
            created_at: a.triggered_at!,
          }));
        const events = [...storedEvents, ...legacyTriggered]
          .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
          .slice(0, 150);
        return jsonResponse({ events, alerts: rawAlerts });
      }

      if (req.method === "GET" && url.pathname === "/api/watcher") {
        const meta = await loadMetaSingleSpawn(options.dbPath, cliBin, options.maxRows, metaCache);
        const rawAlerts = loadAlerts(alertsPath);
        const arena = readCachedJson<{ tracks?: Record<string, { portfolio?: { open_positions?: Array<Record<string, unknown>> } }> }>(
          DEFAULT_SANDBOX_ARENA_PATH,
          { tracks: {} }
        );
        const settings = loadAppSettings(settingsPath);
        const toBuy = rawAlerts
          .filter((a) => a.status === "ACTIVE" && (a.condition === "ABOVE" || a.condition === "TARGET"))
          .map((a) => ({
            id: a.id,
            bucket: "BUY",
            symbol: String(a.symbol ?? ""),
            source: String(a.source ?? "MANUAL"),
            action: "BUY_TRIGGER",
            triggerPrice: Number(a.price ?? 0),
            stopLoss: a.stop_loss != null ? Number(a.stop_loss) : null,
            target: a.target != null ? Number(a.target) : null,
            notes: String(a.notes ?? ""),
            updatedAt: String(a.created_at ?? ""),
          }));
        const toSellReal = (meta.tradeLog ?? [])
          .filter((t) => String(t.status ?? "").toUpperCase() === "OPEN")
          .map((t) => ({
            id: String(t.trade_id ?? t.symbol),
            bucket: "REAL_SELL",
            symbol: String(t.symbol ?? ""),
            source: "TRADE_LOG",
            action: "SELL_GUARD",
            qty: Number(t.qty ?? 0),
            entryPrice: Number(t.entry_price ?? 0),
            stopLoss: Number(t.stop_loss ?? 0),
            target: Number(t.target ?? 0),
            notes: String(t.notes ?? ""),
            updatedAt: String(t.updated_at ?? ""),
          }));
        const arenaOpen: Array<Record<string, unknown>> = [];
        for (const [track, val] of Object.entries(arena.tracks ?? {})) {
          for (const p of val?.portfolio?.open_positions ?? []) {
            arenaOpen.push({
              id: String(p.trade_id ?? `${track}-${p.symbol}`),
              bucket: "ARENA_OPEN",
              track,
              symbol: String(p.symbol ?? ""),
              source: track === "gemini_research" ? "GEMINI" : `ARENA:${track}`,
              action: "ARENA_GUARD",
              qty: Number(p.qty ?? 0),
              entryPrice: Number(p.entry_price ?? 0),
              stopLoss: Number(p.stop_loss ?? 0),
              target: Number(p.target ?? 0),
              riskInr: Number(p.risk_inr ?? 0),
              notes: String(p.notes ?? ""),
              updatedAt: String(p.entry_date ?? ""),
            });
          }
        }
        return jsonResponse({
          updatedAt: new Date().toISOString(),
          intervalSeconds: settings.watcher_interval_seconds,
          counts: {
            toBuy: toBuy.length,
            toSellReal: toSellReal.length,
            arenaOpen: arenaOpen.length,
          },
          toBuy,
          toSellReal,
          arenaOpen,
        });
      }

      if (req.method === "POST" && url.pathname === "/api/watchlist/add") {
        if (!isSameOrigin(req)) return jsonResponse({ error: "Cross-origin requests are blocked." }, 403);
        let body: { symbol?: string; price?: number; stopLoss?: number | null; target?: number | null; source?: string; notes?: string };
        try { body = (await req.json()) as typeof body; }
        catch { return jsonResponse({ error: "Invalid JSON body." }, 400); }
        try {
          const allowedSources = new Set<AlertSource>(["MANUAL", "GEMINI", "EOD_SCAN", "ARENA"]);
          const src = String(body.source ?? "MANUAL").toUpperCase() as AlertSource;
          const entry = upsertAlert({
            symbol: String(body.symbol ?? ""),
            condition: "ABOVE",
            price: Number(body.price),
            stopLoss: body.stopLoss != null && Number(body.stopLoss) > 0 ? Number(body.stopLoss) : null,
            target: body.target != null && Number(body.target) > 0 ? Number(body.target) : null,
            source: allowedSources.has(src) ? src : "MANUAL",
            notes: String(body.notes ?? (src === "GEMINI" ? "Gemini watchlist" : "Added via UI")),
            alertsPath,
          });
          return jsonResponse({ ok: true, entry });
        } catch (err) {
          return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, 400);
        }
      }

      if (req.method === "POST" && url.pathname === "/api/watchlist/remove") {
        if (!isSameOrigin(req)) return jsonResponse({ error: "Cross-origin requests are blocked." }, 403);
        let body: { id?: string };
        try { body = (await req.json()) as { id?: string }; }
        catch { return jsonResponse({ error: "Invalid JSON body." }, 400); }
        const id = String(body.id ?? "").trim();
        if (!id) return jsonResponse({ error: "Missing watchlist id." }, 400);
        const existing = loadAlerts(alertsPath);
        const next = existing.filter((a) => a.id !== id);
        saveAlerts(next, alertsPath);
        return jsonResponse({ ok: true, removed: existing.length - next.length });
      }

      if (req.method === "POST" && url.pathname === "/api/watchlist/gemini-suggest") {
        if (!isSameOrigin(req)) return jsonResponse({ error: "Cross-origin requests are blocked." }, 403);
        let body: {
          symbol?: string;
          entryPrice?: number;
          stopLoss?: number | null;
          target?: number | null;
          source?: string;
          pushTelegram?: boolean;
        };
        try { body = (await req.json()) as typeof body; }
        catch { return jsonResponse({ error: "Invalid JSON body." }, 400); }
        try {
          const sym = normalizeNseSymbol(String(body.symbol ?? ""));
          const db = new DuckDBClient(options.dbPath);
          const grouped = loadCandlesBySymbol(db, [sym]);
          const candles = grouped.get(sym) ?? [];
          const lastClose = candles.length > 0 ? Number(candles[candles.length - 1].close) : Number(body.entryPrice ?? 0);
          const advice = await adviseWatchlistSymbolWithGemini({
            symbol: sym,
            currentPrice: lastClose,
            entryOrTriggerPrice: Number(body.entryPrice ?? lastClose),
            stopLoss: body.stopLoss != null && Number(body.stopLoss) > 0 ? Number(body.stopLoss) : null,
            target: body.target != null && Number(body.target) > 0 ? Number(body.target) : null,
            source: String(body.source ?? "WATCHLIST"),
            candles,
          });
          const isGeminiSource = String(body.source ?? "").toUpperCase().includes("GEMINI");
          const shouldPush = body.pushTelegram ?? (isGeminiSource && advice.action !== "HOLD");
          let tgStatus: "SENT" | "QUEUED" | "SKIPPED" = "SKIPPED";
          if (shouldPush && advice.action !== "HOLD") {
            const msg = [
              `🤖 *GEMINI ${advice.action} SUGGESTION*`,
              `Symbol: *${sym}* (${advice.confidence}/10)`,
              `Current: ₹${lastClose.toFixed(2)}` +
                (advice.suggested_target ? ` · Suggested Target: *₹${advice.suggested_target.toFixed(2)}*` : ""),
              `Reason: ${advice.rationale}`,
            ].join("\n");
            const res = await sendTelegramOrQueue(msg, { parseMode: "Markdown", jobsDbPath });
            tgStatus = res.sent ? "SENT" : res.queued ? "QUEUED" : "SKIPPED";
          }
          const evt = appendAlertEvent(
            {
              type: "GEMINI_SUGGESTION",
              symbol: sym,
              price: lastClose || null,
              stop_loss: body.stopLoss != null ? Number(body.stopLoss) : null,
              target: body.target != null ? Number(body.target) : null,
              suggested_target: advice.suggested_target,
              source: String(body.source ?? "GEMINI"),
              message: `${advice.action} (${advice.confidence}/10): ${advice.rationale}`,
              ip_status: "SKIPPED",
              telegram_status: tgStatus,
            },
            eventsPath
          );
          return jsonResponse({ ok: true, advice, event: evt, telegramStatus: tgStatus });
        } catch (err) {
          return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, 400);
        }
      }

      if (req.method === "GET" && url.pathname === "/api/settings") {
        const settings = loadAppSettings(settingsPath);
        const envStatus = getEnvStatusSummary(envPath);
        const setupNeeded = !envStatus.TELEGRAM_BOT_TOKEN?.isSet || !envStatus.TELEGRAM_CHAT_ID?.isSet;
        return jsonResponse({
          settings,
          envStatus,
          fields: SETTINGS_FIELDS,
          setupNeeded,
        });
      }

      if (req.method === "POST" && url.pathname === "/api/settings") {
        if (!isSameOrigin(req)) return jsonResponse({ error: "Cross-origin requests are blocked." }, 403);
        let body: { settings?: Record<string, unknown>; env?: Record<string, string> };
        try {
          body = (await req.json()) as { settings?: Record<string, unknown>; env?: Record<string, string> };
        } catch {
          return jsonResponse({ error: "Invalid JSON body." }, 400);
        }
        try {
          const savedSettings = body.settings
            ? validateAndSaveAppSettings(body.settings, settingsPath)
            : loadAppSettings(settingsPath);
          const updatedEnvKeys = body.env ? updateEnvFile(body.env, envPath) : [];
          if (updatedEnvKeys.includes("DB_EXPLORER_PASSWORD")) {
            currentPassword = (process.env.DB_EXPLORER_PASSWORD ?? "").trim();
            authEnabled = currentPassword.length > 0;
          }
          return jsonResponse({
            ok: true,
            settings: savedSettings,
            envStatus: getEnvStatusSummary(envPath),
            updatedEnvKeys,
          });
        } catch (err) {
          return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, 400);
        }
      }

      if (req.method === "GET" && url.pathname === "/api/jobs") {
        return jsonResponse({
          schedulerEnabled,
          workerBusy,
          stats: queue.getJobStats(),
          jobs: queue.listJobs(40),
          outboxPending: queue.getOutboxPendingCount(),
          outbox: queue.listOutbox(20),
          pm2Workers: readPm2Workers(),
        });
      }

      if (req.method === "POST" && url.pathname === "/api/jobs/run") {
        if (!isSameOrigin(req)) return jsonResponse({ error: "Cross-origin requests are blocked." }, 403);
        let body: { job?: unknown; symbol?: unknown };
        try { body = (await req.json()) as { job?: unknown; symbol?: unknown }; }
        catch { return jsonResponse({ error: "Invalid JSON body." }, 400); }
        const name = String(body.job ?? "") as JobName;
        if (!JOB_NAMES.includes(name)) {
          return jsonResponse({ error: `Invalid job name. Expected one of: ${JOB_NAMES.join(", ")}` }, 400);
        }
        let payload: Record<string, unknown> | undefined;
        if (name === "backfill-symbol") {
          try {
            payload = { symbol: normalizeNseSymbol(String(body.symbol ?? "")) };
          } catch (err) {
            return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, 400);
          }
        }
        const job = queue.enqueueJob(name, "manual", { payload });
        if (schedulerEnabled) void tickWorkerLoop();
        return jsonResponse({ ok: true, job });
      }

      if (req.method === "POST" && url.pathname === "/api/jobs/action") {
        if (!isSameOrigin(req)) return jsonResponse({ error: "Cross-origin requests are blocked." }, 403);
        let body: { id?: unknown; action?: unknown };
        try { body = (await req.json()) as { id?: unknown; action?: unknown }; }
        catch { return jsonResponse({ error: "Invalid JSON body." }, 400); }
        const id = Number(body.id);
        if (!Number.isInteger(id) || id <= 0) return jsonResponse({ error: "Invalid job id." }, 400);
        if (body.action === "retry") {
          const updated = queue.retryJob(id);
          if (!updated) return jsonResponse({ error: "Job cannot be retried (missing or running)." }, 400);
          if (schedulerEnabled) void tickWorkerLoop();
          return jsonResponse({ ok: true, job: updated });
        }
        if (body.action === "cancel") {
          const updated = queue.cancelJob(id);
          if (!updated) return jsonResponse({ error: "Job cannot be cancelled (not pending/retrying)." }, 400);
          return jsonResponse({ ok: true, job: updated });
        }
        return jsonResponse({ error: "Invalid action. Expected 'retry' or 'cancel'." }, 400);
      }

      if (req.method === "POST" && url.pathname === "/api/outbox/flush") {
        if (!isSameOrigin(req)) return jsonResponse({ error: "Cross-origin requests are blocked." }, 403);
        const result = await queue.flushTelegramOutbox(sendTelegramMessage);
        return jsonResponse({ ok: true, ...result });
      }

      if (req.method === "GET" && url.pathname === "/api/logs") {
        const worker = url.searchParams.get("worker") ?? "eod";
        const stream = url.searchParams.get("stream") === "err" ? "err" : "out";
        const lines = Number(url.searchParams.get("lines") ?? "120");
        return jsonResponse(readLogTail(logsDir, worker, stream, lines));
      }

      if (req.method === "GET" && url.pathname === "/api/ram") {
        return jsonResponse(getRamSnapshot(10));
      }

      if (req.method === "POST" && url.pathname === "/api/ram/clean") {
        if (!isSameOrigin(req)) return jsonResponse({ error: "Cross-origin requests are blocked." }, 403);
        let body: { mode?: string };
        try { body = (await req.json()) as { mode?: string }; }
        catch { return jsonResponse({ error: "Invalid JSON body." }, 400); }
        const mode = String(body.mode ?? "apps");
        if (mode === "cache") {
          const cache = dropPageCaches();
          return jsonResponse({ ok: cache.ok, mode, cache, snapshot: getRamSnapshot(10) }, cache.ok ? 200 : 500);
        }
        if (mode === "apps") {
          const apps = cleanBackgroundApps();
          return jsonResponse({ ok: true, mode, apps, snapshot: getRamSnapshot(10) });
        }
        if (mode === "all") {
          const apps = cleanBackgroundApps();
          const cache = dropPageCaches();
          return jsonResponse({ ok: cache.ok, mode, apps, cache, snapshot: getRamSnapshot(10) });
        }
        return jsonResponse({ error: "Invalid mode. Expected 'cache', 'apps', or 'all'." }, 400);
      }

      if (req.method === "POST" && url.pathname === "/api/ram/kill") {
        if (!isSameOrigin(req)) return jsonResponse({ error: "Cross-origin requests are blocked." }, 403);
        let body: { pid?: unknown };
        try { body = (await req.json()) as { pid?: unknown }; }
        catch { return jsonResponse({ error: "Invalid JSON body." }, 400); }
        const res = killCleanablePid(Number(body.pid));
        if (!res.ok) return jsonResponse(res, 400);
        return jsonResponse({ ok: true, killed: res, snapshot: getRamSnapshot(10) });
      }

      if (req.method === "GET" && url.pathname === "/api/meta") {
        const force = url.searchParams.get("refresh") === "1";
        const meta = await loadMetaSingleSpawn(options.dbPath, cliBin, options.maxRows, metaCache, force);
        return jsonResponse(meta);
      }

      if (req.method === "GET" && url.pathname === "/api/symbol") {
        const raw = url.searchParams.get("q") ?? "";
        try {
          const sql = buildSymbolHistorySql(raw);
          const result = await runReadOnlyQuery(sql, {
            dbPath: options.dbPath,
            cliBin,
            maxRows: 60,
            timeoutMs: options.queryTimeoutMs,
          });
          return jsonResponse(result);
        } catch (err) {
          return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, 400);
        }
      }

      if (req.method === "POST" && url.pathname === "/api/query") {
        if (!isSameOrigin(req)) return jsonResponse({ error: "Cross-origin requests are blocked." }, 403);
        let body: { sql?: unknown; limit?: unknown };
        try { body = (await req.json()) as { sql?: unknown; limit?: unknown }; }
        catch { return jsonResponse({ error: "Invalid JSON body." }, 400); }
        if (typeof body.sql !== "string") return jsonResponse({ error: "Missing 'sql' string field." }, 400);
        const reqLimit =
          typeof body.limit === "number" && Number.isFinite(body.limit) ? body.limit : options.maxRows;
        try {
          const result = await runReadOnlyQuery(body.sql, {
            dbPath: options.dbPath,
            cliBin,
            maxRows: reqLimit,
            timeoutMs: options.queryTimeoutMs,
          });
          return jsonResponse(result);
        } catch (err) {
          return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, 400);
        }
      }

      return jsonResponse({ error: "Not found" }, 404);
    },
  });

  const origStop = server.stop.bind(server);
  server.stop = (closeActiveConnections?: boolean) => {
    if (schedulerTimer) {
      clearInterval(schedulerTimer);
      schedulerTimer = null;
    }
    try { queue.close(); } catch {}
    return origStop(closeActiveConnections);
  };
  return server;
}

function parseCliArgs(argv: string[]): ExplorerOptions {
  loadEnvFile();
  let dbPath = process.env.DB_EXPLORER_DB?.trim() || DEFAULT_DB_PATH;
  let host = process.env.DB_EXPLORER_HOST?.trim() || DEFAULT_HOST;
  let port = Number(process.env.DB_EXPLORER_PORT ?? DEFAULT_PORT);
  let password = process.env.DB_EXPLORER_PASSWORD?.trim() || "";
  let maxRows = DEFAULT_MAX_ROWS;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--db" && argv[i + 1]) dbPath = resolve(argv[++i]);
    else if (arg === "--host" && argv[i + 1]) host = argv[++i];
    else if (arg === "--port" && argv[i + 1]) port = Number(argv[++i]);
    else if (arg === "--max-rows" && argv[i + 1]) maxRows = Number(argv[++i]);
  }

  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid port: ${port}`);
  }
  return {
    dbPath,
    host,
    port,
    maxRows: Math.max(1, Math.min(HARD_MAX_ROWS, Math.floor(maxRows || DEFAULT_MAX_ROWS))),
    queryTimeoutMs: DEFAULT_TIMEOUT_MS,
    password,
    enableScheduler: true,
  };
}

if (import.meta.main) {
  const bootstrap = ensureFirstRunConfig();
  if (bootstrap.createdEnv) {
    console.log(
      `[agy-db-ui] First run: created .env (chmod 600). Generated DB_EXPLORER_PASSWORD=${bootstrap.generatedPassword}`
    );
  }
  if (bootstrap.createdSettings) {
    console.log(`[agy-db-ui] First run: created data/settings.json with default risk rules.`);
  }
  const options = parseCliArgs(process.argv.slice(2));
  const server = createExplorerServer(options);
  console.log(
    `[agy-db-ui] Control Center listening at http://${options.host}:${server.port} (auth: ${
      options.password ? "enabled" : "disabled/loopback-only"
    }, db: ${options.dbPath})`
  );

  const shutdown = () => {
    server.stop(true);
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
