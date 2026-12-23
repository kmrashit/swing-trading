import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

export const PROJECT_ROOT = resolve(dirname(import.meta.path), "..");
export const DATA_DIR = resolve(PROJECT_ROOT, "data");
export const MEMORY_DIR = resolve(PROJECT_ROOT, "memory");
export const DEFAULT_DB_PATH = resolve(DATA_DIR, "swing_market.duckdb");
export const DEFAULT_JOBS_DB_PATH = resolve(DATA_DIR, "jobs.sqlite");
export const DEFAULT_SETTINGS_PATH = resolve(DATA_DIR, "settings.json");
export const DEFAULT_ALERTS_PATH = resolve(DATA_DIR, "alerts.json");
export const DEFAULT_ALERT_EVENTS_PATH = resolve(DATA_DIR, "alert_events.json");
export const DEFAULT_WATCHLIST_PATH = resolve(DATA_DIR, "watchlist.json");
export const DEFAULT_JOURNAL_PATH = resolve(MEMORY_DIR, "journal.yaml");
export const DEFAULT_KITE_SNAPSHOT_PATH = resolve(DATA_DIR, "kite_snapshot.json");
export const DEFAULT_BENCHMARK_PATH = resolve(DATA_DIR, "device_benchmark.json");
export const DEFAULT_BHAVCOPY_DIR = resolve(DATA_DIR, "bhavcopy");
export const DEFAULT_SANDBOX_PATH = resolve(DATA_DIR, "sandbox_portfolio.json");
export const DEFAULT_SANDBOX_ARENA_PATH = resolve(DATA_DIR, "sandbox_arena.json");
export const DEFAULT_AI_SHADOW_PATH = resolve(DATA_DIR, "ai_shadow_log.json");
export const SCHEMA_PATH = resolve(DATA_DIR, "schema.sql");

export const TOTAL_CAPITAL_INR = 5000.0;
export const MAX_RISK_PCT = 0.02;
export const MAX_RISK_INR = 100.0;
export const MAX_OPEN_POSITIONS = 2;
export const TARGET_ALLOCATION_INR = 2500.0;
export const MIN_RISK_REWARD = 2.5;
export const MIN_HOLD_DAYS = 3;
export const MAX_HOLD_DAYS = 15;

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

export function loadEnvFile(envPath = resolve(PROJECT_ROOT, ".env")): Record<string, string> {
  if (!existsSync(envPath)) return {};
  const loaded: Record<string, string> = {};
  const content = readFileSync(envPath, "utf-8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || !line.includes("=")) continue;
    const eqIdx = line.indexOf("=");
    const key = line.slice(0, eqIdx).trim();
    const val = line
      .slice(eqIdx + 1)
      .trim()
      .replace(/^["']|["']$/g, "");
    if (key) {
      loaded[key] = val;
      if (process.env[key] === undefined) {
        process.env[key] = val;
      }
    }
  }
  return loaded;
}

export function normalizeNseSymbol(symbol: string): string {
  const cleaned = symbol.trim().toUpperCase();
  if (!cleaned) {
    throw new Error("Symbol cannot be empty");
  }
  if (cleaned.endsWith(".BO")) {
    throw new Error(`Only NSE (.NS) equities are supported, got: ${symbol}`);
  }
  return cleaned.endsWith(".NS") ? cleaned : `${cleaned}.NS`;
}

export function getIstParts(date: Date = new Date()): {
  iso: string;
  date: string;
  weekday: number; // 0=Sun .. 6=Sat
  hours: number;
  minutes: number;
} {
  const shifted = new Date(date.getTime() + IST_OFFSET_MS);
  const year = shifted.getUTCFullYear();
  const month = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const day = String(shifted.getUTCDate()).padStart(2, "0");
  const hours = shifted.getUTCHours();
  const minutes = shifted.getUTCMinutes();
  const seconds = shifted.getUTCSeconds();
  const hh = String(hours).padStart(2, "0");
  const mm = String(minutes).padStart(2, "0");
  const ss = String(seconds).padStart(2, "0");
  const dateStr = `${year}-${month}-${day}`;
  return {
    iso: `${dateStr}T${hh}:${mm}:${ss}+05:30`,
    date: dateStr,
    weekday: shifted.getUTCDay(),
    hours,
    minutes,
  };
}

/** Returns true only on NSE weekdays (Mon-Fri) within the given IST [start, end] minute window. */
export function isWithinIstWindow(
  startHour: number,
  startMinute: number,
  endHour: number,
  endMinute: number,
  now: Date = new Date()
): boolean {
  const ist = getIstParts(now);
  if (ist.weekday === 0 || ist.weekday === 6) return false;
  const total = ist.hours * 60 + ist.minutes;
  return total >= startHour * 60 + startMinute && total <= endHour * 60 + endMinute;
}

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const results = new Array<R>(items.length);
  let cursor = 0;

  async function runWorker(): Promise<void> {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx], idx);
    }
  }

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results;
}
