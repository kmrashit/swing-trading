import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { DEFAULT_DB_PATH, SCHEMA_PATH, loadEnvFile } from "./common.ts";

export function resolveDuckDbBin(): string {
  loadEnvFile();
  const candidates = [
    process.env.DUCKDB_BIN?.trim() ?? "",
    Bun.which("duckdb") ?? "",
    "/home/ashit/.local/bin/duckdb",
    "/usr/local/bin/duckdb",
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    "DuckDB CLI binary not found. Install duckdb or set DUCKDB_BIN in .env."
  );
}

export function sqlLiteral(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error(`Invalid numeric SQL literal: ${value}`);
    }
    return String(value);
  }
  const escaped = String(value).replace(/'/g, "''");
  return `'${escaped}'`;
}

export class DuckDBClient {
  public readonly dbPath: string;
  private readonly cliBin: string;

  constructor(dbPath: string = DEFAULT_DB_PATH) {
    this.dbPath = dbPath;
    mkdirSync(dirname(this.dbPath), { recursive: true });
    this.cliBin = resolveDuckDbBin();
  }

  execute(sql: string): void {
    const proc = Bun.spawnSync([this.cliBin, this.dbPath], {
      stdin: new TextEncoder().encode(sql),
      stdout: "pipe",
      stderr: "pipe",
    });
    if (proc.exitCode !== 0) {
      const err = new TextDecoder().decode(proc.stderr).trim();
      throw new Error(`DuckDB CLI failed (exit ${proc.exitCode}): ${err}`);
    }
  }

  query<T extends Record<string, unknown> = Record<string, unknown>>(sql: string): T[] {
    const proc = Bun.spawnSync([this.cliBin, this.dbPath, "-json"], {
      stdin: new TextEncoder().encode(sql),
      stdout: "pipe",
      stderr: "pipe",
    });
    if (proc.exitCode !== 0) {
      const err = new TextDecoder().decode(proc.stderr).trim();
      throw new Error(`DuckDB CLI query failed (exit ${proc.exitCode}): ${err}`);
    }
    const output = new TextDecoder().decode(proc.stdout).trim();
    if (!output) return [];
    const parsed = JSON.parse(output);
    if (!Array.isArray(parsed)) {
      throw new Error(`Unexpected DuckDB JSON output: ${output.slice(0, 200)}`);
    }
    return parsed as T[];
  }

  initSchema(schemaPath: string = SCHEMA_PATH): void {
    this.execute(readFileSync(schemaPath, "utf-8"));
  }
}

export interface StoredCandle {
  symbol: string;
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export function loadCandlesBySymbol(
  db: DuckDBClient,
  symbols?: string[]
): Map<string, StoredCandle[]> {
  let whereClause = "";
  if (symbols && symbols.length > 0) {
    const inList = symbols.map((s) => sqlLiteral(s)).join(", ");
    whereClause = `WHERE symbol IN (${inList}) `;
  }
  const rows = db.query<StoredCandle>(
    "SELECT symbol, CAST(date AS VARCHAR) AS date, open, high, low, close, volume " +
      `FROM daily_ohlcv ${whereClause}ORDER BY symbol ASC, date ASC`
  );
  const grouped = new Map<string, StoredCandle[]>();
  for (const row of rows) {
    const sym = String(row.symbol);
    let list = grouped.get(sym);
    if (!list) {
      list = [];
      grouped.set(sym, list);
    }
    list.push(row);
  }
  return grouped;
}
