import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { inflateRawSync } from "node:zlib";
import {
  DEFAULT_BHAVCOPY_DIR,
  DEFAULT_DB_PATH,
  DEFAULT_WATCHLIST_PATH,
  getIstParts,
  mapWithConcurrency,
  normalizeNseSymbol,
} from "./common.ts";
import { DuckDBClient, sqlLiteral } from "./db.ts";
import { fetchYahooChartJson, httpRequestBuffer } from "./http.ts";

export interface OhlcvRow {
  date: string;
  symbol: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface BhavcopyCandle extends OhlcvRow {
  prevClose: number;
}

export type IngestSource = "auto" | "bhavcopy" | "yahoo";

const NSE_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  Referer: "https://www.nseindia.com/",
} as const;

const round4 = (n: number): number => Math.round(n * 10000) / 10000;

export function loadWatchlist(watchlistPath: string = DEFAULT_WATCHLIST_PATH): string[] {
  const raw = JSON.parse(readFileSync(watchlistPath, "utf-8"));
  const list: unknown[] = Array.isArray(raw) ? raw : raw.symbols ?? [];
  return list.map((s) => normalizeNseSymbol(String(s)));
}

export function buildNseBhavcopyUrl(dateStr: string): string {
  const compact = dateStr.replace(/-/g, "");
  if (!/^\d{8}$/.test(compact)) {
    throw new Error(`Invalid YYYY-MM-DD date for Bhavcopy: ${dateStr}`);
  }
  return `https://nsearchives.nseindia.com/content/cm/BhavCopy_NSE_CM_0_0_0_${compact}_F_0000.csv.zip`;
}

/**
 * Returns the most likely trading date in IST for an NSE Bhavcopy fetch:
 * Mon–Fri at/after 15:30 IST -> today; earlier or Sat/Sun -> previous Mon–Fri date.
 */
export function getDefaultBhavcopyDate(now: Date = new Date()): string {
  const ist = getIstParts(now);
  const d = new Date(`${ist.date}T00:00:00Z`);
  const beforeClose = ist.hours < 15 || (ist.hours === 15 && ist.minutes < 30);
  if (ist.weekday === 0) {
    d.setUTCDate(d.getUTCDate() - 2);
  } else if (ist.weekday === 6) {
    d.setUTCDate(d.getUTCDate() - 1);
  } else if (beforeClose) {
    d.setUTCDate(d.getUTCDate() - (ist.weekday === 1 ? 3 : 1));
  }
  return d.toISOString().slice(0, 10);
}

/**
 * Extracts the first CSV entry from an in-memory ZIP archive using the Central Directory.
 */
export function extractFirstCsvFromZip(zipBuf: Buffer): string {
  if (zipBuf.length < 22) {
    throw new Error("Invalid ZIP archive: buffer too short");
  }

  let eocdPos = -1;
  const minSearch = Math.max(0, zipBuf.length - 65557);
  for (let i = zipBuf.length - 22; i >= minSearch; i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdPos = i;
      break;
    }
  }
  if (eocdPos === -1) {
    throw new Error("Invalid ZIP archive: EOCD signature not found");
  }

  const totalEntries = zipBuf.readUInt16LE(eocdPos + 10);
  let cdPos = zipBuf.readUInt32LE(eocdPos + 16);

  for (let idx = 0; idx < totalEntries; idx++) {
    if (cdPos + 46 > zipBuf.length || zipBuf.readUInt32LE(cdPos) !== 0x02014b50) {
      throw new Error("Invalid ZIP archive: corrupt central directory header");
    }
    const compMethod = zipBuf.readUInt16LE(cdPos + 10);
    const compSize = zipBuf.readUInt32LE(cdPos + 20);
    const nameLen = zipBuf.readUInt16LE(cdPos + 28);
    const extraLen = zipBuf.readUInt16LE(cdPos + 30);
    const commentLen = zipBuf.readUInt16LE(cdPos + 32);
    const localHeaderOffset = zipBuf.readUInt32LE(cdPos + 42);
    const fileName = zipBuf.subarray(cdPos + 46, cdPos + 46 + nameLen).toString("utf-8");

    if (fileName.toLowerCase().endsWith(".csv") || idx === totalEntries - 1) {
      if (
        localHeaderOffset + 30 > zipBuf.length ||
        zipBuf.readUInt32LE(localHeaderOffset) !== 0x04034b50
      ) {
        throw new Error("Invalid ZIP archive: corrupt local file header");
      }
      const localNameLen = zipBuf.readUInt16LE(localHeaderOffset + 26);
      const localExtraLen = zipBuf.readUInt16LE(localHeaderOffset + 28);
      const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
      const payload = zipBuf.subarray(dataStart, dataStart + compSize);

      if (compMethod === 0) return payload.toString("utf-8");
      if (compMethod === 8) return inflateRawSync(payload).toString("utf-8");
      throw new Error(`Unsupported ZIP compression method: ${compMethod}`);
    }

    cdPos += 46 + nameLen + extraLen + commentLen;
  }

  throw new Error("ZIP archive contained no extractable entries");
}

function splitCsvRow(line: string): string[] {
  const fields: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "," && !inQuotes) {
      fields.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  fields.push(cur);
  return fields;
}

export function parseNseBhavcopyCsv(
  csvText: string,
  allowedSymbols?: Set<string>
): BhavcopyCandle[] {
  const lines = csvText.trim().split(/\r?\n/);
  if (lines.length < 2) return [];

  const headers = splitCsvRow(lines[0]).map((h) => h.trim());
  const col = (name: string): number => headers.indexOf(name);
  const idxDate = col("TradDt");
  const idxSgmt = col("Sgmt");
  const idxSym = col("TckrSymb");
  const idxSrs = col("SctySrs");
  const idxOpen = col("OpnPric");
  const idxHigh = col("HghPric");
  const idxLow = col("LwPric");
  const idxClose = col("ClsPric");
  const idxPrev = col("PrvsClsgPric");
  const idxVol = col("TtlTradgVol");

  if ([idxDate, idxSym, idxSrs, idxOpen, idxHigh, idxLow, idxClose, idxVol].some((i) => i < 0)) {
    throw new Error("Unexpected NSE UDiFF Bhavcopy CSV schema: required columns missing");
  }

  const rows: BhavcopyCandle[] = [];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    const cols = splitCsvRow(line);
    if (idxSgmt >= 0 && cols[idxSgmt]?.trim() !== "CM") continue;
    if (cols[idxSrs]?.trim() !== "EQ") continue;

    const rawSym = cols[idxSym]?.trim();
    if (!rawSym) continue;
    const symbol = normalizeNseSymbol(rawSym);
    if (allowedSymbols && !allowedSymbols.has(symbol)) continue;

    const date = cols[idxDate]?.trim();
    const open = Number(cols[idxOpen]);
    const high = Number(cols[idxHigh]);
    const low = Number(cols[idxLow]);
    const close = Number(cols[idxClose]);
    const prevClose = idxPrev >= 0 ? Number(cols[idxPrev]) : 0;
    const volume = Math.trunc(Number(cols[idxVol]));

    if (
      !date ||
      !Number.isFinite(open) ||
      !Number.isFinite(high) ||
      !Number.isFinite(low) ||
      !Number.isFinite(close) ||
      open <= 0 ||
      close <= 0 ||
      !Number.isFinite(volume) ||
      volume < 0
    ) {
      continue;
    }

    rows.push({
      date,
      symbol,
      open: round4(open),
      high: round4(high),
      low: round4(low),
      close: round4(close),
      prevClose: Number.isFinite(prevClose) && prevClose > 0 ? round4(prevClose) : 0,
      volume,
    });
  }
  return rows;
}

/**
 * Downloads and parses NSE UDiFF CM Bhavcopy for a given YYYY-MM-DD date.
 * Checks local bhavcopyDir cache first and saves downloaded zips for offline backfill.
 * Returns null if NSE returns HTTP 404 (holiday or not yet published).
 */
export async function fetchNseBhavcopyCandles(
  dateStr: string,
  allowedSymbols?: Set<string>,
  timeoutMs = 15_000,
  bhavcopyDir: string | null = DEFAULT_BHAVCOPY_DIR
): Promise<BhavcopyCandle[] | null> {
  const cachePath = bhavcopyDir ? join(bhavcopyDir, `${dateStr}.csv.zip`) : null;
  let zipBuf: Buffer | null = null;

  if (cachePath && existsSync(cachePath)) {
    zipBuf = readFileSync(cachePath);
  } else {
    const url = buildNseBhavcopyUrl(dateStr);
    const resp = await httpRequestBuffer(url, {
      headers: NSE_HEADERS,
      timeoutMs,
    });
    if (resp.status === 404) return null;
    if (!resp.ok) {
      throw new Error(`NSE Bhavcopy HTTP ${resp.status} for ${dateStr}`);
    }
    zipBuf = resp.buffer;
    if (cachePath && bhavcopyDir) {
      mkdirSync(bhavcopyDir, { recursive: true });
      writeFileSync(cachePath, zipBuf);
    }
  }

  const csvText = extractFirstCsvFromZip(zipBuf);
  return parseNseBhavcopyCsv(csvText, allowedSymbols);
}

/**
 * Deletes cached Bhavcopy zip files older than retentionDays (default 730 = 2 years).
 */
export function pruneOldBhavcopyFiles(
  bhavcopyDir: string = DEFAULT_BHAVCOPY_DIR,
  retentionDays = 730,
  now: Date = new Date()
): string[] {
  if (!existsSync(bhavcopyDir)) return [];
  const istToday = new Date(`${getIstParts(now).date}T00:00:00Z`);
  istToday.setUTCDate(istToday.getUTCDate() - retentionDays);
  const cutoffDate = istToday.toISOString().slice(0, 10);

  const removed: string[] = [];
  for (const name of readdirSync(bhavcopyDir)) {
    const m = name.match(/^(\d{4}-\d{2}-\d{2})\.csv\.zip$/);
    if (!m) continue;
    if (m[1] < cutoffDate) {
      unlinkSync(join(bhavcopyDir, name));
      removed.push(name);
    }
  }
  return removed.sort();
}

/**
 * Adjusts historical unadjusted Bhavcopy bars for splits/bonuses using PrvsClsgPric.
 */
export function adjustBhavcopySeriesForSplits(series: BhavcopyCandle[]): BhavcopyCandle[] {
  if (series.length <= 1) return series;
  const sorted = [...series]
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((c) => ({ ...c }));

  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1];
    const curr = sorted[i];
    if (curr.prevClose <= 0 || prev.close <= 0) continue;
    const relDiff = Math.abs(curr.prevClose - prev.close) / prev.close;
    if (relDiff > 0.02) {
      const factor = curr.prevClose / prev.close;
      for (let j = 0; j < i; j++) {
        sorted[j].open = round4(sorted[j].open * factor);
        sorted[j].high = round4(sorted[j].high * factor);
        sorted[j].low = round4(sorted[j].low * factor);
        sorted[j].close = round4(sorted[j].close * factor);
        if (sorted[j].prevClose > 0) {
          sorted[j].prevClose = round4(sorted[j].prevClose * factor);
        }
        if (factor > 0) {
          sorted[j].volume = Math.max(0, Math.round(sorted[j].volume / factor));
        }
      }
    }
  }
  return sorted;
}

/**
 * Backfills watchlist symbols offline from local cached Bhavcopy zips (applying split adjustments).
 */
export function backfillFromLocalBhavcopy(
  db: DuckDBClient,
  symbols: string[],
  bhavcopyDir: string = DEFAULT_BHAVCOPY_DIR
): { rows_upserted: number; symbols_filled: Record<string, number>; dates_used: number } {
  if (!existsSync(bhavcopyDir) || symbols.length === 0) {
    return { rows_upserted: 0, symbols_filled: {}, dates_used: 0 };
  }
  const files = readdirSync(bhavcopyDir)
    .filter((f) => /^\d{4}-\d{2}-\d{2}\.csv\.zip$/.test(f))
    .sort();
  if (files.length === 0) {
    return { rows_upserted: 0, symbols_filled: {}, dates_used: 0 };
  }

  const symbolSet = new Set(symbols.map(normalizeNseSymbol));
  const bySymbol = new Map<string, BhavcopyCandle[]>();
  for (const file of files) {
    const csvText = extractFirstCsvFromZip(readFileSync(join(bhavcopyDir, file)));
    const parsed = parseNseBhavcopyCsv(csvText, symbolSet);
    for (const row of parsed) {
      let arr = bySymbol.get(row.symbol);
      if (!arr) {
        arr = [];
        bySymbol.set(row.symbol, arr);
      }
      arr.push(row);
    }
  }

  const allRows: OhlcvRow[] = [];
  const symbolsFilled: Record<string, number> = {};
  for (const [sym, series] of bySymbol.entries()) {
    const adjusted = adjustBhavcopySeriesForSplits(series);
    symbolsFilled[sym] = adjusted.length;
    allRows.push(...adjusted);
  }
  const upserted = upsertOhlcvRows(db, allRows);
  return { rows_upserted: upserted, symbols_filled: symbolsFilled, dates_used: files.length };
}

/**
 * Downloads up to retentionDays (default 730 = 2 years) of NSE Bhavcopy zips into bhavcopyDir
 * and prunes files older than retentionDays.
 */
export async function syncBhavcopyArchive(params?: {
  bhavcopyDir?: string;
  days?: number;
  endDate?: string;
  concurrency?: number;
}): Promise<{
  downloaded: number;
  already_cached: number;
  holidays_or_404: number;
  pruned: string[];
  errors: Record<string, string>;
}> {
  const bhavDir = params?.bhavcopyDir ?? DEFAULT_BHAVCOPY_DIR;
  const days = params?.days ?? 730;
  const endDate = params?.endDate ?? getDefaultBhavcopyDate();
  const concurrency = Math.max(1, Math.min(4, params?.concurrency ?? 3));

  mkdirSync(bhavDir, { recursive: true });
  const weekdays = collectBhavcopyWeekdays(endDate, days);
  let downloaded = 0;
  let alreadyCached = 0;
  let holidaysOr404 = 0;
  const errors: Record<string, string> = {};

  await mapWithConcurrency(weekdays, concurrency, async (dateStr) => {
    const outPath = join(bhavDir, `${dateStr}.csv.zip`);
    if (existsSync(outPath)) {
      alreadyCached += 1;
      return;
    }
    try {
      const resp = await httpRequestBuffer(buildNseBhavcopyUrl(dateStr), {
        headers: NSE_HEADERS,
        timeoutMs: 15_000,
      });
      if (resp.status === 404) {
        holidaysOr404 += 1;
      } else if (!resp.ok) {
        errors[dateStr] = `HTTP ${resp.status}`;
      } else {
        writeFileSync(outPath, resp.buffer);
        downloaded += 1;
      }
    } catch (err) {
      errors[dateStr] = String(err);
    }
    await Bun.sleep(100);
  });

  const pruned = pruneOldBhavcopyFiles(bhavDir, days);
  return {
    downloaded,
    already_cached: alreadyCached,
    holidays_or_404: holidaysOr404,
    pruned,
    errors,
  };
}

/**
 * Compares Bhavcopy's exchange-adjusted PrvsClsgPric against the latest stored close prior
 * to that trade date. Mismatches (>2%) indicate a split, bonus, or demerger requiring
 * split-adjusted history refresh so long-term moving averages and backtests stay valid.
 */
export function detectCorporateActionMismatches(
  db: DuckDBClient,
  bhavRows: BhavcopyCandle[],
  thresholdPct = 0.02
): string[] {
  if (bhavRows.length === 0) return [];
  const bhavDate = bhavRows[0].date;
  const inList = bhavRows.map((r) => sqlLiteral(r.symbol)).join(", ");
  const priorRows = db.query<{ symbol: string; close: number }>(
    `SELECT symbol, close FROM (
       SELECT symbol, close, ROW_NUMBER() OVER (PARTITION BY symbol ORDER BY date DESC) AS rn
       FROM daily_ohlcv
       WHERE date < DATE ${sqlLiteral(bhavDate)} AND symbol IN (${inList})
     ) t WHERE rn = 1;`
  );

  const prevMap = new Map(priorRows.map((r) => [r.symbol, Number(r.close)]));
  const mismatched: string[] = [];
  for (const row of bhavRows) {
    const storedPrev = prevMap.get(row.symbol);
    if (!storedPrev || storedPrev <= 0 || row.prevClose <= 0) continue;
    const relDiff = Math.abs(row.prevClose - storedPrev) / storedPrev;
    if (relDiff > thresholdPct) {
      mismatched.push(row.symbol);
    }
  }
  return mismatched.sort();
}

function getSymbolCandleCounts(
  db: DuckDBClient,
  symbols: string[]
): Map<string, number> {
  if (symbols.length === 0) return new Map();
  const inList = symbols.map((s) => sqlLiteral(s)).join(", ");
  const rows = db.query<{ symbol: string; cnt: number }>(
    `SELECT symbol, COUNT(*) AS cnt FROM daily_ohlcv WHERE symbol IN (${inList}) GROUP BY symbol;`
  );
  return new Map(rows.map((r) => [r.symbol, Number(r.cnt)]));
}

function determineRepairBackfillRange(db: DuckDBClient, requestedRange: string): string {
  if (requestedRange !== "6mo") return requestedRange;
  const spanRows = db.query<{ span_days: number | null }>(
    "SELECT DATEDIFF('day', MIN(date), MAX(date)) AS span_days FROM daily_ohlcv;"
  );
  const span = Number(spanRows[0]?.span_days ?? 0);
  if (span > 750) return "5y";
  if (span > 380) return "2y";
  if (span > 200) return "1y";
  return requestedRange;
}

export async function fetchYahooDailyCandles(
  symbol: string,
  rangeStr = "6mo",
  timeoutMs = 10_000
): Promise<OhlcvRow[]> {
  const norm = normalizeNseSymbol(symbol);
  const payload = await fetchYahooChartJson<{
    chart?: {
      result?: Array<{
        timestamp?: number[];
        indicators?: {
          quote?: Array<{
            open?: Array<number | null>;
            high?: Array<number | null>;
            low?: Array<number | null>;
            close?: Array<number | null>;
            volume?: Array<number | null>;
          }>;
        };
      }>;
      error?: unknown;
    };
  }>(norm, `range=${encodeURIComponent(rangeStr)}&interval=1d`, timeoutMs);

  const results = payload.chart?.result ?? [];
  if (results.length === 0) {
    throw new Error(`No chart data for ${norm}: ${JSON.stringify(payload.chart?.error)}`);
  }

  const result = results[0];
  const timestamps = result.timestamp ?? [];
  const quote = result.indicators?.quote?.[0] ?? {};
  const opens = quote.open ?? [];
  const highs = quote.high ?? [];
  const lows = quote.low ?? [];
  const closes = quote.close ?? [];
  const volumes = quote.volume ?? [];

  const rows: OhlcvRow[] = [];
  for (let i = 0; i < timestamps.length; i++) {
    const o = opens[i];
    const h = highs[i];
    const l = lows[i];
    const c = closes[i];
    const v = volumes[i];
    if (o == null || h == null || l == null || c == null || v == null) continue;
    const tradeDate = getIstParts(new Date(timestamps[i] * 1000)).date;
    rows.push({
      date: tradeDate,
      symbol: norm,
      open: Math.round(o * 10000) / 10000,
      high: Math.round(h * 10000) / 10000,
      low: Math.round(l * 10000) / 10000,
      close: Math.round(c * 10000) / 10000,
      volume: Math.trunc(v),
    });
  }
  return rows;
}

export function readCsvCandles(csvPath: string): OhlcvRow[] {
  const lines = readFileSync(csvPath, "utf-8").trim().split(/\r?\n/);
  if (lines.length < 2) return [];
  const headers = lines[0].split(",").map((h) => h.trim().toLowerCase());
  const idx = (col: string): number => headers.indexOf(col);

  const rows: OhlcvRow[] = [];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    const cols = line.split(",");
    rows.push({
      date: cols[idx("date")].trim(),
      symbol: normalizeNseSymbol(cols[idx("symbol")]),
      open: Number(cols[idx("open")]),
      high: Number(cols[idx("high")]),
      low: Number(cols[idx("low")]),
      close: Number(cols[idx("close")]),
      volume: Math.trunc(Number(cols[idx("volume")])),
    });
  }
  return rows;
}

export function upsertOhlcvRows(db: DuckDBClient, rows: OhlcvRow[], batchSize = 250): number {
  if (rows.length === 0) return 0;
  let inserted = 0;
  for (let i = 0; i < rows.length; i += batchSize) {
    const chunk = rows.slice(i, i + batchSize);
    const valuesSql = chunk
      .map(
        (r) =>
          `(DATE ${sqlLiteral(r.date)}, ${sqlLiteral(r.symbol)}, ${r.open}, ${r.high}, ${r.low}, ${r.close}, ${Math.trunc(r.volume)})`
      )
      .join(",\n");
    db.execute(
      `INSERT OR REPLACE INTO daily_ohlcv (date, symbol, open, high, low, close, volume) VALUES\n${valuesSql};`
    );
    inserted += chunk.length;
  }
  return inserted;
}

async function fetchYahooBatch(
  symbols: string[],
  rangeStr: string,
  concurrency: number
): Promise<{
  ingested: Record<string, number>;
  errors: Record<string, string>;
  rows: OhlcvRow[];
}> {
  const ingested: Record<string, number> = {};
  const errors: Record<string, string> = {};
  const rows: OhlcvRow[] = [];

  await mapWithConcurrency(symbols, concurrency, async (sym) => {
    try {
      const candles = await fetchYahooDailyCandles(sym, rangeStr);
      ingested[sym] = candles.length;
      rows.push(...candles);
    } catch (err) {
      errors[sym] = String(err);
    }
    await Bun.sleep(75);
  });

  return { ingested, errors, rows };
}

function collectBhavcopyWeekdays(endDate: string, calendarDays: number): string[] {
  const end = new Date(`${endDate}T00:00:00Z`);
  const dates: string[] = [];
  for (let offset = calendarDays - 1; offset >= 0; offset--) {
    const d = new Date(end.getTime());
    d.setUTCDate(end.getUTCDate() - offset);
    const wd = d.getUTCDay();
    if (wd === 0 || wd === 6) continue;
    dates.push(d.toISOString().slice(0, 10));
  }
  return dates;
}

async function repairSplitSymbols(
  db: DuckDBClient,
  mismatched: string[],
  repairRange: string,
  concurrency: number
): Promise<{ repaired: number; errors: Record<string, string> }> {
  if (mismatched.length === 0) return { repaired: 0, errors: {} };
  const inList = mismatched.map((s) => sqlLiteral(s)).join(", ");
  db.execute(`DELETE FROM daily_ohlcv WHERE symbol IN (${inList});`);
  const res = await fetchYahooBatch(mismatched, repairRange, concurrency);
  const repaired = upsertOhlcvRows(db, res.rows);
  return { repaired, errors: res.errors };
}

export async function ingestWatchlist(params?: {
  dbPath?: string;
  watchlistPath?: string;
  symbols?: string[];
  rangeStr?: string;
  explicitRange?: boolean;
  concurrency?: number;
  source?: IngestSource;
  date?: string;
  bhavcopyDays?: number;
  bhavcopyDir?: string;
}): Promise<{
  source_used: string;
  bhavcopy_dates: string[];
  split_repaired: string[];
  pruned_bhavcopy_files: string[];
  ingested: Record<string, number>;
  errors: Record<string, string>;
  total_rows_upserted: number;
}> {
  const db = new DuckDBClient(params?.dbPath ?? DEFAULT_DB_PATH);
  db.initSchema();
  const symbols = params?.symbols?.length
    ? params.symbols.map(normalizeNseSymbol)
    : loadWatchlist(params?.watchlistPath ?? DEFAULT_WATCHLIST_PATH);
  const symbolSet = new Set(symbols);

  const source: IngestSource = params?.source ?? "auto";
  const rangeStr = params?.rangeStr ?? "6mo";
  const explicitRange = params?.explicitRange ?? false;
  const concurrency = params?.concurrency ?? 4;
  const targetDate = params?.date ?? getDefaultBhavcopyDate();
  const bhavcopyDays = params?.bhavcopyDays ?? 0;
  const bhavDir = params?.bhavcopyDir ?? DEFAULT_BHAVCOPY_DIR;

  const ingested: Record<string, number> = {};
  const errors: Record<string, string> = {};
  const bhavcopyDatesUsed: string[] = [];
  const splitRepairedSet = new Set<string>();
  let totalUpserted = 0;
  let sourceUsed = "yahoo";

  const mergeCounts = (counts: Record<string, number>): void => {
    for (const [sym, n] of Object.entries(counts)) {
      ingested[sym] = (ingested[sym] ?? 0) + n;
    }
  };

  if (source === "yahoo") {
    const res = await fetchYahooBatch(symbols, rangeStr, concurrency);
    mergeCounts(res.ingested);
    Object.assign(errors, res.errors);
    totalUpserted += upsertOhlcvRows(db, res.rows);
    return {
      source_used: "yahoo",
      bhavcopy_dates: [],
      split_repaired: [],
      pruned_bhavcopy_files: [],
      ingested,
      errors,
      total_rows_upserted: totalUpserted,
    };
  }

  // In auto mode, seed missing/incomplete symbols from local Bhavcopy cache first, then Yahoo if still <50 bars
  const seededSet = new Set<string>();
  if (source === "auto") {
    let counts = getSymbolCandleCounts(db, symbols);
    const incomplete = explicitRange
      ? symbols
      : symbols.filter((s) => (counts.get(s) ?? 0) < 50);

    if (incomplete.length > 0 && !explicitRange) {
      const cacheFill = backfillFromLocalBhavcopy(db, incomplete, bhavDir);
      if (cacheFill.rows_upserted > 0) {
        mergeCounts(cacheFill.symbols_filled);
        totalUpserted += cacheFill.rows_upserted;
        counts = getSymbolCandleCounts(db, symbols);
        for (const s of incomplete) {
          if ((counts.get(s) ?? 0) >= 50) seededSet.add(s);
        }
      }
    }

    const seedSymbols = explicitRange
      ? symbols
      : incomplete.filter((s) => (counts.get(s) ?? 0) < 50);

    if (seedSymbols.length > 0) {
      const seedRes = await fetchYahooBatch(seedSymbols, rangeStr, concurrency);
      mergeCounts(seedRes.ingested);
      Object.assign(errors, seedRes.errors);
      totalUpserted += upsertOhlcvRows(db, seedRes.rows);
      for (const s of seedSymbols) {
        if (!seedRes.errors[s]) seededSet.add(s);
      }
    }
  }

  // Fetch NSE UDiFF Bhavcopy (single day or multi-day window) and save zips in data/bhavcopy/
  const candidateDates =
    bhavcopyDays > 0 ? collectBhavcopyWeekdays(targetDate, bhavcopyDays) : [targetDate];
  const repairRange = determineRepairBackfillRange(db, rangeStr);
  let lastDaySymbols = new Set<string>();

  for (const d of candidateDates) {
    try {
      const dayRows = await fetchNseBhavcopyCandles(d, symbolSet, 15_000, bhavDir);
      if (!dayRows || dayRows.length === 0) continue;

      bhavcopyDatesUsed.push(d);
      lastDaySymbols = new Set(dayRows.map((r) => r.symbol));

      const mismatches = detectCorporateActionMismatches(db, dayRows);
      if (mismatches.length > 0) {
        for (const m of mismatches) splitRepairedSet.add(m);
        const rep = await repairSplitSymbols(db, mismatches, repairRange, concurrency);
        totalUpserted += rep.repaired;
        Object.assign(errors, rep.errors);
      }

      totalUpserted += upsertOhlcvRows(db, dayRows);
      for (const r of dayRows) {
        ingested[r.symbol] = (ingested[r.symbol] ?? 0) + 1;
      }
    } catch (err) {
      errors[`bhavcopy:${d}`] = String(err);
    }
  }

  const prunedFiles = pruneOldBhavcopyFiles(bhavDir, 730);

  if (bhavcopyDatesUsed.length > 0) {
    sourceUsed = seededSet.size > 0 ? "yahoo+nse_bhavcopy" : "nse_bhavcopy";
    // Fallback to Yahoo only for symbols absent from Bhavcopy (e.g. renamed NSE tickers like ICICIPRULI)
    if (source === "auto") {
      const missingFromBhav = symbols.filter(
        (s) => !lastDaySymbols.has(s) && !seededSet.has(s)
      );
      if (missingFromBhav.length > 0) {
        const missRes = await fetchYahooBatch(missingFromBhav, "5d", concurrency);
        mergeCounts(missRes.ingested);
        Object.assign(errors, missRes.errors);
        totalUpserted += upsertOhlcvRows(db, missRes.rows);
        if (Object.keys(missRes.ingested).length > 0) {
          sourceUsed = `${sourceUsed}+yahoo_missing`;
        }
      }
    }
  } else if (source === "auto") {
    // Bhavcopy not published yet (e.g. pre-16:30 IST) or market holiday -> fallback to Yahoo for unseeded symbols
    const remaining = symbols.filter((s) => !seededSet.has(s));
    if (remaining.length > 0) {
      const fbRes = await fetchYahooBatch(remaining, "5d", concurrency);
      mergeCounts(fbRes.ingested);
      Object.assign(errors, fbRes.errors);
      totalUpserted += upsertOhlcvRows(db, fbRes.rows);
      sourceUsed = "yahoo_fallback";
    }
  }

  return {
    source_used: sourceUsed,
    bhavcopy_dates: bhavcopyDatesUsed,
    split_repaired: Array.from(splitRepairedSet).sort(),
    pruned_bhavcopy_files: prunedFiles,
    ingested,
    errors,
    total_rows_upserted: totalUpserted,
  };
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      db: { type: "string", default: DEFAULT_DB_PATH },
      watchlist: { type: "string", default: DEFAULT_WATCHLIST_PATH },
      range: { type: "string" },
      source: { type: "string", default: "auto" },
      date: { type: "string" },
      "bhavcopy-days": { type: "string" },
      "bhavcopy-dir": { type: "string", default: DEFAULT_BHAVCOPY_DIR },
      "sync-bhavcopy-2y": { type: "boolean", default: false },
      "from-bhavcopy-cache": { type: "boolean", default: false },
      csv: { type: "string" },
      concurrency: { type: "string", default: "8" },
      symbols: { type: "string" },
    },
  });

  if (values.csv) {
    const db = new DuckDBClient(values.db);
    db.initSchema();
    const rows = readCsvCandles(values.csv);
    const count = upsertOhlcvRows(db, rows);
    console.log(JSON.stringify({ source: values.csv, rows_upserted: count }, null, 2));
  } else if (values["sync-bhavcopy-2y"]) {
    const syncRes = await syncBhavcopyArchive({
      bhavcopyDir: values["bhavcopy-dir"],
      days: 730,
      endDate: values.date,
      concurrency: Math.min(4, Number(values.concurrency)),
    });
    console.log(JSON.stringify(syncRes, null, 2));
  } else if (values["from-bhavcopy-cache"]) {
    const db = new DuckDBClient(values.db);
    db.initSchema();
    const symbols = values.symbols
      ? values.symbols.split(",").map((s) => s.trim()).filter(Boolean)
      : loadWatchlist(values.watchlist);
    const res = backfillFromLocalBhavcopy(db, symbols, values["bhavcopy-dir"]);
    console.log(JSON.stringify(res, null, 2));
  } else {
    const src = values.source as IngestSource;
    if (!["auto", "bhavcopy", "yahoo"].includes(src)) {
      console.error(`Invalid --source ${values.source}. Expected auto|bhavcopy|yahoo.`);
      process.exit(1);
    }
    const symbols = values.symbols
      ? values.symbols.split(",").map((s) => s.trim()).filter(Boolean)
      : undefined;
    const summary = await ingestWatchlist({
      dbPath: values.db,
      watchlistPath: values.watchlist,
      symbols,
      rangeStr: values.range ?? "6mo",
      explicitRange: values.range !== undefined,
      concurrency: Number(values.concurrency),
      source: src,
      date: values.date,
      bhavcopyDays: values["bhavcopy-days"] ? Number(values["bhavcopy-days"]) : undefined,
      bhavcopyDir: values["bhavcopy-dir"],
    });
    console.log(JSON.stringify(summary, null, 2));
    if (summary.total_rows_upserted === 0 && Object.keys(summary.errors).length > 0) {
      process.exit(1);
    }
  }
}
