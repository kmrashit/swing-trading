import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

export type RamCategory = "SYSTEM" | "AGY" | "ANDROID_APP" | "LINUX";

export interface RamProcessInfo {
  pid: number;
  name: string;
  comm: string;
  args: string;
  rssMb: number;
  pctMem: number;
  elapsed: string;
  category: RamCategory;
  cleanable: boolean;
  reason: string;
}

export interface RamSnapshot {
  totalMb: number;
  usedMb: number;
  availableMb: number;
  freeMb: number;
  cachedMb: number;
  swapTotalMb: number;
  swapUsedMb: number;
  usedPct: number;
  topProcesses: RamProcessInfo[];
  cleanableAppCount: number;
  cleanableAppMb: number;
}

const PROTECTED_PATTERNS: RegExp[] = [
  /^init$/,
  /^systemd/,
  /^kthreadd/,
  /^zygote/,
  /^system_server$/,
  /^surfaceflinger$/,
  /^servicemanager$/,
  /^hwservicemanager$/,
  /^vndservicemanager$/,
  /^vold$/,
  /^netd$/,
  /^lmkd$/,
  /^adbd$/,
  /^sshd$/,
  /com\.android\.systemui/,
  /com\.android\.phone/,
  /com\.android\.providers\./,
  /com\.android\.inputmethod/,
  /com\.google\.android\.gms/,
  /com\.google\.android\.gsf/,
  /nexuslauncher/,
  /launcher/i,
  /com\.qualcomm\./,
  /org\.lineageos\.settings/,
  /com\.android\.settings/,
  /com\.google\.android\.apps\.messaging/,
  /com\.google\.android\.dialer|com\.android\.dialer/,
  /deskclock|com\.android\.alarmclock/,
  /com\.android\.bluetooth/,
  /com\.android\.nfc/,
  /org\.telegram\.messenger/,
  /pm2/i,
  /agy-db-ui|db_explorer\.ts/,
  /agy-watcher|watcher\.ts/,
  /agy-tg|telegram_bot\.ts/,
];

const SAFE_ANDROID_APP_PATTERN = /^[a-z][a-z0-9_]*(\.[a-z0-9_]+){2,}(:[a-z0-9_]+)?$/i;

export function classifyProcess(
  pid: number,
  comm: string,
  args: string,
  selfPid: number = process.pid
): { category: RamCategory; cleanable: boolean; reason: string } {
  const full = `${comm} ${args}`.trim();
  const baseName = args.trim().split(/\s+/)[0] || comm;

  if (pid === selfPid || pid <= 1) {
    return { category: "SYSTEM", cleanable: false, reason: "Core / self process" };
  }

  for (const re of PROTECTED_PATTERNS) {
    if (re.test(baseName) || re.test(full)) {
      const cat: RamCategory = /agy|pm2|db_explorer|watcher\.ts|telegram_bot\.ts/i.test(full)
        ? "AGY"
        : "SYSTEM";
      return { category: cat, cleanable: false, reason: "Protected" };
    }
  }

  // Active agy CLI sessions are never auto-cleaned by bulk clean, only shown clearly
  if (/(^|\/)agy(\s|$)/.test(baseName)) {
    return { category: "AGY", cleanable: false, reason: "CLI session" };
  }

  // Android user/background app packages (excluding protected system/GMS/launcher/settings above)
  if (SAFE_ANDROID_APP_PATTERN.test(baseName)) {
    return { category: "ANDROID_APP", cleanable: true, reason: "Background app" };
  }

  return { category: "LINUX", cleanable: false, reason: "System/user process" };
}

export function parseMemInfo(raw: string): Omit<
  RamSnapshot,
  "topProcesses" | "cleanableAppCount" | "cleanableAppMb"
> {
  const kv: Record<string, number> = {};
  for (const line of raw.split(/\r?\n/)) {
    const m = line.match(/^([A-Za-z_()]+):\s+(\d+)/);
    if (m) kv[m[1]] = Number(m[2]) / 1024; // kB -> MB
  }
  const totalMb = Math.round(kv.MemTotal ?? 0);
  const freeMb = Math.round(kv.MemFree ?? 0);
  const availableMb = Math.round(kv.MemAvailable ?? freeMb);
  const cachedMb = Math.round((kv.Cached ?? 0) + (kv.Buffers ?? 0));
  const usedMb = Math.max(0, totalMb - availableMb);
  const swapTotalMb = Math.round(kv.SwapTotal ?? 0);
  const swapFreeMb = Math.round(kv.SwapFree ?? 0);
  const swapUsedMb = Math.max(0, swapTotalMb - swapFreeMb);
  const usedPct = totalMb > 0 ? Math.round((usedMb / totalMb) * 1000) / 10 : 0;
  return { totalMb, usedMb, availableMb, freeMb, cachedMb, swapTotalMb, swapUsedMb, usedPct };
}

export function getAllProcesses(): RamProcessInfo[] {
  const proc = Bun.spawnSync(["ps", "-eo", "pid=,rss=,%mem=,etime=,comm=,args=", "--sort=-rss"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) return [];
  const text = new TextDecoder().decode(proc.stdout);
  const out: RamProcessInfo[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const m = line.match(/^(\d+)\s+(\d+)\s+([0-9.]+)\s+(\S+)\s+(\S+)\s+(.*)$/);
    if (!m) continue;
    const pid = Number(m[1]);
    const rssMb = Math.round((Number(m[2]) / 1024) * 10) / 10;
    const pctMem = Number(m[3]);
    const elapsed = m[4];
    const comm = m[5];
    const args = m[6].trim();
    const displayName = (args.split(/\s+/)[0] || comm).slice(0, 60);
    const cls = classifyProcess(pid, comm, args);
    out.push({
      pid,
      name: displayName,
      comm,
      args,
      rssMb,
      pctMem,
      elapsed,
      category: cls.category,
      cleanable: cls.cleanable,
      reason: cls.reason,
    });
  }
  return out;
}

export function getRamSnapshot(topN = 10): RamSnapshot {
  const mem = parseMemInfo(readFileSync("/proc/meminfo", "utf8"));
  const all = getAllProcesses();
  const cleanableApps = all.filter((p) => p.cleanable);
  const cleanableAppMb = Math.round(cleanableApps.reduce((sum, p) => sum + p.rssMb, 0) * 10) / 10;
  return {
    ...mem,
    topProcesses: all.slice(0, Math.max(1, Math.min(30, topN))),
    cleanableAppCount: cleanableApps.length,
    cleanableAppMb,
  };
}

export function dropPageCaches(): { ok: boolean; beforeAvailMb: number; afterAvailMb: number; freedMb: number; error?: string } {
  const before = parseMemInfo(readFileSync("/proc/meminfo", "utf8")).availableMb;
  try {
    Bun.spawnSync(["sync"]);
    writeFileSync("/proc/sys/vm/drop_caches", "3\n", "utf8");
    const after = parseMemInfo(readFileSync("/proc/meminfo", "utf8")).availableMb;
    return { ok: true, beforeAvailMb: before, afterAvailMb: after, freedMb: Math.max(0, after - before) };
  } catch (err) {
    return {
      ok: false,
      beforeAvailMb: before,
      afterAvailMb: before,
      freedMb: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function killCleanablePid(pid: number): { ok: boolean; name?: string; rssMb?: number; error?: string } {
  if (!Number.isInteger(pid) || pid <= 1) {
    return { ok: false, error: "Invalid PID." };
  }
  const all = getAllProcesses();
  const target = all.find((p) => p.pid === pid);
  if (!target) return { ok: false, error: `Process ${pid} not found.` };
  if (!target.cleanable) {
    return { ok: false, error: `Refused: ${target.name} (${pid}) is protected (${target.reason}).` };
  }
  try {
    process.kill(pid, "SIGTERM");
    return { ok: true, name: target.name, rssMb: target.rssMb };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function cleanBackgroundApps(): {
  killed: Array<{ pid: number; name: string; rssMb: number }>;
  skipped: number;
  estimatedFreedMb: number;
} {
  const all = getAllProcesses();
  const targets = all.filter((p) => p.cleanable);
  const killed: Array<{ pid: number; name: string; rssMb: number }> = [];
  let skipped = 0;

  for (const t of targets) {
    try {
      process.kill(t.pid, "SIGTERM");
      killed.push({ pid: t.pid, name: t.name, rssMb: t.rssMb });
    } catch {
      skipped++;
    }
  }
  const estimatedFreedMb = Math.round(killed.reduce((s, k) => s + k.rssMb, 0) * 10) / 10;
  return { killed, skipped, estimatedFreedMb };
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      "clean-cache": { type: "boolean" },
      "clean-apps": { type: "boolean" },
      top: { type: "string" },
    },
  });

  if (values["clean-cache"]) {
    console.log(JSON.stringify(dropPageCaches(), null, 2));
  }
  if (values["clean-apps"]) {
    console.log(JSON.stringify(cleanBackgroundApps(), null, 2));
  }
  const snap = getRamSnapshot(Number(values.top ?? "10") || 10);
  console.log(
    `RAM: ${snap.usedMb}/${snap.totalMb} MB (${snap.usedPct}%) | Available: ${snap.availableMb} MB | Cache: ${snap.cachedMb} MB | Swap: ${snap.swapUsedMb}/${snap.swapTotalMb} MB`
  );
  console.log(`Cleanable background apps: ${snap.cleanableAppCount} (~${snap.cleanableAppMb} MB)`);
  console.log("PID     RSS       %MEM  AGE          TYPE         CLEAN   NAME");
  for (const p of snap.topProcesses) {
    console.log(
      `${String(p.pid).padEnd(7)} ${String(p.rssMb + "MB").padEnd(9)} ${String(p.pctMem + "%").padEnd(5)} ${p.elapsed.padEnd(12)} ${p.category.padEnd(12)} ${(p.cleanable ? "YES" : "NO").padEnd(7)} ${p.name}`
    );
  }
}
