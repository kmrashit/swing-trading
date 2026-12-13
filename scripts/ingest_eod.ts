import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import {
  DEFAULT_DB_PATH,
  DEFAULT_WATCHLIST_PATH,
  getIstParts,
  mapWithConcurrency,
  normalizeNseSymbol,
} from "./common.ts";
import { DuckDBClient, sqlLiteral } from "./db.ts";
import { httpRequest } from "./http.ts";

export interface OhlcvRow {
  date: string;
  symbol: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export function loadWatchlist(watchlistPath: string = DEFAULT_WATCHLIST_PATH): string[] {
  const raw = JSON.parse(readFileSync(watchlistPath, "utf-8"));
  const list: unknown[] = Array.isArray(raw) ? raw : raw.symbols ?? [];
  return list.map((s) => normalizeNseSymbol(String(s)));
}

export async function fetchYahooDailyCandles(
  symbol: string,
  rangeStr = "6mo",
  timeoutMs = 10_000
): Promise<OhlcvRow[]> {
  const norm = normalizeNseSymbol(symbol);
  const url =
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(norm)}` +
    `?range=${encodeURIComponent(rangeStr)}&interval=1d`;

  const resp = await httpRequest(url, {
    headers: { "User-Agent": "Mozilla/5.0 agy-swing/1.0" },
    timeoutMs,
  });
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status} for ${norm}`);
  }
  const payload = JSON.parse(resp.text) as {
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
  };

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

export async function ingestWatchlist(params?: {
  dbPath?: string;
  watchlistPath?: string;
  symbols?: string[];
  rangeStr?: string;
  concurrency?: number;
}): Promise<{
  ingested: Record<string, number>;
  errors: Record<string, string>;
  total_rows_upserted: number;
}> {
  const db = new DuckDBClient(params?.dbPath ?? DEFAULT_DB_PATH);
  db.initSchema();
  const symbols = params?.symbols?.length
    ? params.symbols.map(normalizeNseSymbol)
    : loadWatchlist(params?.watchlistPath ?? DEFAULT_WATCHLIST_PATH);

  const ingested: Record<string, number> = {};
  const errors: Record<string, string> = {};
  const allRows: OhlcvRow[] = [];

  await mapWithConcurrency(symbols, params?.concurrency ?? 8, async (sym) => {
    try {
      const candles = await fetchYahooDailyCandles(sym, params?.rangeStr ?? "6mo");
      ingested[sym] = candles.length;
      allRows.push(...candles);
    } catch (err) {
      errors[sym] = String(err);
    }
  });

  const total = upsertOhlcvRows(db, allRows);
  return { ingested, errors, total_rows_upserted: total };
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      db: { type: "string", default: DEFAULT_DB_PATH },
      watchlist: { type: "string", default: DEFAULT_WATCHLIST_PATH },
      range: { type: "string", default: "6mo" },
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
  } else {
    const symbols = values.symbols
      ? values.symbols.split(",").map((s) => s.trim()).filter(Boolean)
      : undefined;
    const summary = await ingestWatchlist({
      dbPath: values.db,
      watchlistPath: values.watchlist,
      symbols,
      rangeStr: values.range,
      concurrency: Number(values.concurrency),
    });
    console.log(JSON.stringify(summary, null, 2));
    if (summary.total_rows_upserted === 0 && Object.keys(summary.errors).length > 0) {
      process.exit(1);
    }
  }
}
