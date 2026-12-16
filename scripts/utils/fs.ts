import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Reads and parses a JSON file, returning `fallback()` if missing or invalid.
 */
export function readJsonSafe<T>(filePath: string, fallback: () => T): T {
  if (!existsSync(filePath)) {
    return fallback();
  }
  try {
    return JSON.parse(readFileSync(filePath, "utf-8")) as T;
  } catch {
    return fallback();
  }
}

/**
 * Atomically writes JSON to `filePath` via a `.tmp` sibling + `renameSync`.
 */
export function writeJsonAtomic(
  filePath: string,
  data: unknown,
  indent: number = 2
): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(data, null, indent) + "\n", "utf-8");
  renameSync(tmpPath, filePath);
}
