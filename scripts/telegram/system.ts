import { existsSync, readFileSync } from "node:fs";
import { fetchLtpMap } from "../watcher.ts";
import { type BatteryStatus, type BotCommandDeps, type KiteSnapshot } from "./types.ts";

const DEFAULT_BATTERY_UEVENT_PATH = "/sys/class/power_supply/battery/uevent";

/** Reads battery percentage and charging status from Linux power_supply sysfs. */
export function readBatteryStatus(
  ueventPath: string = DEFAULT_BATTERY_UEVENT_PATH
): BatteryStatus | null {
  if (!existsSync(ueventPath)) return null;
  try {
    const raw = readFileSync(ueventPath, "utf-8");
    let capacity: number | null = null;
    let status = "";
    for (const line of raw.split(/\r?\n/)) {
      const idx = line.indexOf("=");
      if (idx === -1) continue;
      const key = line.slice(0, idx).trim();
      const val = line.slice(idx + 1).trim();
      if (key === "POWER_SUPPLY_CAPACITY") {
        const parsed = Number(val);
        if (Number.isFinite(parsed)) capacity = parsed;
      } else if (key === "POWER_SUPPLY_STATUS") {
        status = val;
      }
    }
    if (capacity === null || !status) return null;
    return { percentage: capacity, status };
  } catch {
    return null;
  }
}

export function readKiteSnapshot(snapshotPath: string): KiteSnapshot | null {
  if (!existsSync(snapshotPath)) return null;
  try {
    return JSON.parse(readFileSync(snapshotPath, "utf-8")) as KiteSnapshot;
  } catch {
    return null;
  }
}

export async function resolveLtpMap(
  symbols: string[],
  deps: BotCommandDeps
): Promise<Record<string, number>> {
  if (symbols.length === 0) return {};
  if (deps.fetchLtpFn) return deps.fetchLtpFn(symbols);
  return fetchLtpMap({ symbols, pricesJsonPath: deps.pricesJsonPath });
}

export function queryLiveKiteViaAgy(): Promise<string> {
  return new Promise((resolve) => {
    const agyBin = (process.env.AGY_BIN ?? "agy").trim() || "agy";
    const prompt =
      "Use Kite MCP portfolio (mode=margins, mode=holdings, mode=positions) and gtt (mode=list). " +
      "Return ONLY a concise plain-text summary of Available Cash, Holdings (Symbol, Qty, Avg, LTP, P&L), " +
      "Open Positions, and Active GTTs. Do not place any order.";
    const proc = Bun.spawn([agyBin, "--output-format", "text", "-p", prompt], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const timer = setTimeout(() => {
      try {
        proc.kill();
      } catch {
        // ignore kill errors
      }
      resolve("Live Kite MCP query timed out (check daily `/mcp` Kite login in CLI).");
    }, 45_000);

    proc.exited.then(async (code) => {
      clearTimeout(timer);
      const out = new TextDecoder().decode(await new Response(proc.stdout).arrayBuffer()).trim();
      const err = new TextDecoder().decode(await new Response(proc.stderr).arrayBuffer()).trim();
      if (code === 0 && out) {
        resolve(out.slice(0, 3200));
      } else {
        resolve(
          `Live Kite MCP unavailable (exit ${code}): ${err.slice(0, 200) || "ensure daily /mcp Kite login is active."}`
        );
      }
    });
  });
}

/** Executes a confirmed live Kite MCP order/GTT instruction via `agy`. */
export function executeLiveOrderViaAgy(prompt: string): Promise<string> {
  return new Promise((resolve) => {
    const agyBin = (process.env.AGY_BIN ?? "agy").trim() || "agy";
    const proc = Bun.spawn([agyBin, "--output-format", "text", "-p", prompt], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const timer = setTimeout(() => {
      try {
        proc.kill();
      } catch {
        // ignore kill errors
      }
      resolve("Live order command timed out after 60s. Check Kite orders before retrying.");
    }, 60_000);

    proc.exited.then(async (code) => {
      clearTimeout(timer);
      const out = new TextDecoder().decode(await new Response(proc.stdout).arrayBuffer()).trim();
      const err = new TextDecoder().decode(await new Response(proc.stderr).arrayBuffer()).trim();
      if (code === 0 && out) {
        resolve(out.slice(0, 3200));
      } else {
        resolve(
          `Live order unavailable (exit ${code}): ${err.slice(0, 220) || "verify Kite MCP session and orders."}`
        );
      }
    });
  });
}
