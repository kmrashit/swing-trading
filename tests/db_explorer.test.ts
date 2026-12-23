import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DuckDBClient } from "../scripts/db.ts";
import { classifyProcess, parseMemInfo } from "../scripts/ram_cleaner.ts";
import { ensureFirstRunConfig } from "../scripts/settings.ts";
import {
  PRESET_QUERIES,
  buildSymbolHistorySql,
  createExplorerServer,
  runReadOnlyQuery,
  validateReadOnlySql,
} from "../scripts/db_explorer.ts";

function makeTempDb(): { dir: string; dbPath: string } {
  const dir = mkdtempSync(join(tmpdir(), "agy-db-explorer-test-"));
  const dbPath = join(dir, "test.duckdb");
  const db = new DuckDBClient(dbPath);
  db.initSchema();
  db.execute(`
    INSERT INTO daily_ohlcv (date, symbol, open, high, low, close, volume) VALUES
      ('2026-12-18', 'RELIANCE.NS', 1300, 1320, 1295, 1315, 1000000),
      ('2026-12-21', 'RELIANCE.NS', 1316, 1340, 1310, 1335, 1500000),
      ('2026-12-18', 'TCS.NS', 3800, 3830, 3790, 3810, 500000),
      ('2026-12-21', 'TCS.NS', 3805, 3810, 3760, 3770, 600000);
    INSERT INTO trade_log (trade_id, symbol, side, qty, entry_price, stop_loss, target, status, notes, updated_at) VALUES
      ('t1', 'RELIANCE.NS', 'BUY', 1, 1315, 1265, 1440, 'OPEN', 'test', TIMESTAMP '2026-12-21 15:05:00');
  `);
  return { dir, dbPath };
}

describe("validateReadOnlySql", () => {
  test("allows safe read-only queries", () => {
    expect(validateReadOnlySql("SELECT 1;").ok).toBe(true);
    expect(validateReadOnlySql("WITH cte AS (SELECT 1 AS a) SELECT * FROM cte").ok).toBe(true);
    expect(validateReadOnlySql("SHOW TABLES").ok).toBe(true);
    expect(validateReadOnlySql("DESCRIBE daily_ohlcv").ok).toBe(true);
    expect(validateReadOnlySql("SUMMARIZE daily_ohlcv").ok).toBe(true);
    expect(validateReadOnlySql("-- comment\nSELECT 'DELETE DROP UPDATE' AS note").ok).toBe(true);
  });

  test("rejects mutating, multi-statement, and file-reading queries", () => {
    const blocked = [
      "",
      "   ",
      "SELECT 1; SELECT 2",
      "INSERT INTO trade_log VALUES ('x','A.NS','BUY',1,10,9,13,'OPEN','',NOW())",
      "UPDATE trade_log SET status='CLOSED'",
      "DELETE FROM daily_ohlcv",
      "DROP TABLE daily_ohlcv",
      "CREATE TABLE x (a INT)",
      "ATTACH 'other.duckdb' AS o",
      "COPY daily_ohlcv TO '/tmp/out.csv'",
      "PRAGMA version",
      "SET threads = 4",
      "SELECT * FROM read_csv_auto('/etc/passwd')",
      "SELECT getenv('TELEGRAM_BOT_TOKEN')",
    ];
    for (const q of blocked) {
      expect(validateReadOnlySql(q).ok).toBe(false);
    }
  });
});

describe("buildSymbolHistorySql", () => {
  test("normalizes NSE symbol and rejects .BO", () => {
    expect(buildSymbolHistorySql("reliance")).toContain("symbol = 'RELIANCE.NS'");
    expect(() => buildSymbolHistorySql("RELIANCE.BO")).toThrow();
  });
});

describe("runReadOnlyQuery & PRESET_QUERIES", () => {
  test("executes every preset cleanly against a DuckDB database", async () => {
    const { dir, dbPath } = makeTempDb();
    try {
      for (const preset of PRESET_QUERIES) {
        const res = await runReadOnlyQuery(preset.sql, { dbPath, maxRows: 50 });
        expect(res.rowCount).toBeGreaterThanOrEqual(0);
        expect(Array.isArray(res.columns)).toBe(true);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("truncates rows cleanly when exceeding limit", async () => {
    const { dir, dbPath } = makeTempDb();
    try {
      const res = await runReadOnlyQuery("SELECT * FROM daily_ohlcv ORDER BY date, symbol", {
        dbPath,
        maxRows: 2,
      });
      expect(res.rowCount).toBe(2);
      expect(res.truncated).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("createExplorerServer", () => {
  test("serves HTML, health, meta, symbol lookup, and enforces read-only + same-origin", async () => {
    const { dir, dbPath } = makeTempDb();
    const server = createExplorerServer({
      dbPath,
      jobsDbPath: join(dir, "jobs.sqlite"),
      settingsPath: join(dir, "settings.json"),
      envPath: join(dir, ".env"),
      alertsPath: join(dir, "alerts.json"),
      eventsPath: join(dir, "alert_events.json"),
      host: "127.0.0.1",
      port: 0,
      maxRows: 100,
      queryTimeoutMs: 5000,
    });
    const base = `http://127.0.0.1:${server.port}`;
    try {
      const htmlRes = await fetch(`${base}/`);
      expect(htmlRes.status).toBe(200);
      expect(await htmlRes.text()).toContain("agy-swing Control Center");

      const healthRes = await fetch(`${base}/api/health`);
      expect(healthRes.status).toBe(200);
      const health = (await healthRes.json()) as { status: string; mode: string; dbExists: boolean };
      expect(health.status).toBe("ok");
      expect(health.mode).toBe("readonly");
      expect(health.dbExists).toBe(true);

      const metaRes = await fetch(`${base}/api/meta`);
      expect(metaRes.status).toBe(200);
      const meta = (await metaRes.json()) as { tables: Array<{ name: string }>; overview: { total_rows: number } };
      expect(meta.tables.map((t) => t.name)).toContain("daily_ohlcv");
      expect(Number(meta.overview.total_rows)).toBe(4);

      const symRes = await fetch(`${base}/api/symbol?q=reliance`);
      expect(symRes.status).toBe(200);
      const symData = (await symRes.json()) as { rowCount: number };
      expect(symData.rowCount).toBe(2);

      const qRes = await fetch(`${base}/api/query`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sql: "SELECT symbol, close FROM daily_ohlcv ORDER BY close DESC" }),
      });
      expect(qRes.status).toBe(200);
      const qData = (await qRes.json()) as { rowCount: number };
      expect(qData.rowCount).toBe(4);

      const badRes = await fetch(`${base}/api/query`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sql: "DELETE FROM daily_ohlcv" }),
      });
      expect(badRes.status).toBe(400);

      const csrfRes = await fetch(`${base}/api/query`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://evil.example",
        },
        body: JSON.stringify({ sql: "SELECT 1" }),
      });
      expect(csrfRes.status).toBe(403);
    } finally {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("refuses non-loopback bind without password and enforces login, Bearer auth, logout, and rate limit", async () => {
    const { dir, dbPath } = makeTempDb();
    expect(() =>
      createExplorerServer({
        dbPath,
        host: "0.0.0.0",
        port: 0,
        maxRows: 100,
        queryTimeoutMs: 5000,
      })
    ).toThrow(/DB_EXPLORER_PASSWORD/);

    const pw = "test-strong-pass-123";
    const server = createExplorerServer({
      dbPath,
      jobsDbPath: join(dir, "jobs.sqlite"),
      settingsPath: join(dir, "settings.json"),
      envPath: join(dir, ".env"),
      alertsPath: join(dir, "alerts.json"),
      eventsPath: join(dir, "alert_events.json"),
      host: "127.0.0.1",
      port: 0,
      maxRows: 100,
      queryTimeoutMs: 5000,
      password: pw,
    });
    const base = `http://127.0.0.1:${server.port}`;
    try {
      // Unauthenticated requests
      const loginPage = await fetch(`${base}/`);
      expect(loginPage.status).toBe(200);
      expect(await loginPage.text()).toContain("loginForm");

      const healthAnon = (await (await fetch(`${base}/api/health`)).json()) as {
        status: string;
        authRequired: boolean;
        dbSizeBytes?: number;
      };
      expect(healthAnon.status).toBe("ok");
      expect(healthAnon.authRequired).toBe(true);
      expect(healthAnon.dbSizeBytes).toBeUndefined();

      expect((await fetch(`${base}/api/meta`)).status).toBe(401);
      expect((await fetch(`${base}/api/user`)).status).toBe(401);
      expect((await fetch(`${base}/api/arena`)).status).toBe(401);
      expect((await fetch(`${base}/api/alerts`)).status).toBe(401);
      expect((await fetch(`${base}/api/symbol?q=reliance`)).status).toBe(401);
      expect(
        (
          await fetch(`${base}/api/query`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ sql: "SELECT 1" }),
          })
        ).status
      ).toBe(401);

      // Bearer auth works
      const bearerRes = await fetch(`${base}/api/meta`, {
        headers: { Authorization: `Bearer ${pw}` },
      });
      expect(bearerRes.status).toBe(200);

      // Cookie login flow
      const badLogin = await fetch(`${base}/api/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: "wrong" }),
      });
      expect(badLogin.status).toBe(401);

      const okLogin = await fetch(`${base}/api/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: pw }),
      });
      expect(okLogin.status).toBe(200);
      const setCookie = okLogin.headers.get("set-cookie") ?? "";
      expect(setCookie).toContain("HttpOnly");
      expect(setCookie).toContain("SameSite=Strict");
      const cookiePair = setCookie.split(";")[0];

      const authedHome = await fetch(`${base}/`, { headers: { Cookie: cookiePair } });
      expect(await authedHome.text()).toContain("headerLogoutBtn");

      const userRes = await fetch(`${base}/api/user`, { headers: { Cookie: cookiePair } });
      expect(userRes.status).toBe(200);
      const userJson = (await userRes.json()) as { rules: { totalCapitalInr: number }; tradeLog: unknown[]; sandbox?: unknown };
      expect(userJson.rules.totalCapitalInr).toBe(5000);
      expect(userJson.tradeLog.length).toBe(1);
      expect(userJson.sandbox).toBeUndefined();

      // Local trade_log Buy / Sell routes + validation
      const buyBad = await fetch(`${base}/api/trades/buy`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookiePair },
        body: JSON.stringify({ symbol: "INFY", qty: 1, entryPrice: 1500, stopLoss: 1600, target: 1800 }),
      });
      expect(buyBad.status).toBe(400);
      const buyOk = await fetch(`${base}/api/trades/buy`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookiePair },
        body: JSON.stringify({ symbol: "INFY", qty: 1, entryPrice: 1500, stopLoss: 1450, target: 1650 }),
      });
      expect(buyOk.status).toBe(200);
      const buyData = (await buyOk.json()) as { tradeId: string };
      const sellOk = await fetch(`${base}/api/trades/sell`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookiePair },
        body: JSON.stringify({ tradeId: buyData.tradeId, exitPrice: 1620 }),
      });
      expect(sellOk.status).toBe(200);

      // Backfill-symbol queue job
      const bfRes = await fetch(`${base}/api/jobs/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookiePair },
        body: JSON.stringify({ job: "backfill-symbol", symbol: "atherenerg" }),
      });
      expect(bfRes.status).toBe(200);
      const bfJson = (await bfRes.json()) as { job: { job_name: string; payload_json: string } };
      expect(bfJson.job.job_name).toBe("backfill-symbol");
      expect(bfJson.job.payload_json).toContain("ATHERENERG.NS");

      expect((await fetch(`${base}/api/arena`, { headers: { Cookie: cookiePair } })).status).toBe(200);
      expect((await fetch(`${base}/api/alerts`, { headers: { Cookie: cookiePair } })).status).toBe(200);

      // Jobs & logs routes (and traversal blocked by allowlist)
      expect((await fetch(`${base}/api/jobs`)).status).toBe(401);
      const jobsRes = await fetch(`${base}/api/jobs`, { headers: { Cookie: cookiePair } });
      expect(jobsRes.status).toBe(200);
      const runJobRes = await fetch(`${base}/api/jobs/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookiePair },
        body: JSON.stringify({ job: "scan" }),
      });
      expect(runJobRes.status).toBe(200);
      const runData = (await runJobRes.json()) as { job: { id: number; status: string } };
      expect(runData.job.status).toBe("PENDING");
      const cancelRes = await fetch(`${base}/api/jobs/action`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookiePair },
        body: JSON.stringify({ id: runData.job.id, action: "cancel" }),
      });
      expect(cancelRes.status).toBe(200);
      const logRes = await fetch(`${base}/api/logs?worker=../../etc/passwd&stream=err`, {
        headers: { Cookie: cookiePair },
      });
      expect(logRes.status).toBe(200);
      const logData = (await logRes.json()) as { file: string };
      expect(logData.file).toBe("db-ui-err.log");

      // Watcher Radar endpoint (clean Buy / Real Sell / Arena Open buckets)
      expect((await fetch(`${base}/api/watcher`)).status).toBe(401);
      const watcherRes = await fetch(`${base}/api/watcher`, { headers: { Cookie: cookiePair } });
      expect(watcherRes.status).toBe(200);
      const watcherData = (await watcherRes.json()) as { counts: { toSellReal: number }; toSellReal: unknown[] };
      expect(watcherData.counts.toSellReal).toBe(1);

      // Watchlist add -> visible in /api/watcher -> Gemini suggest -> visible in /api/alerts -> remove
      const addWatch = await fetch(`${base}/api/watchlist/add`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookiePair },
        body: JSON.stringify({
          symbol: "TCS",
          price: 3850,
          stopLoss: 3700,
          source: "GEMINI",
          notes: "Gemini breakout watch",
        }),
      });
      expect(addWatch.status).toBe(200);
      const added = (await addWatch.json()) as { entry: { id: string; source: string } };
      expect(added.entry.source).toBe("GEMINI");

      const w2 = (await (await fetch(`${base}/api/watcher`, { headers: { Cookie: cookiePair } })).json()) as {
        counts: { toBuy: number };
      };
      expect(w2.counts.toBuy).toBe(1);

      const gRes = await fetch(`${base}/api/watchlist/gemini-suggest`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookiePair },
        body: JSON.stringify({
          symbol: "TCS.NS",
          entryPrice: 3850,
          stopLoss: 3700,
          source: "GEMINI",
          pushTelegram: false,
        }),
      });
      expect(gRes.status).toBe(200);
      const a2 = (await (await fetch(`${base}/api/alerts`, { headers: { Cookie: cookiePair } })).json()) as {
        events: Array<{ type: string; symbol: string }>;
      };
      expect(a2.events.some((e) => e.type === "GEMINI_SUGGESTION" && e.symbol === "TCS.NS")).toBe(true);

      const rmWatch = await fetch(`${base}/api/watchlist/remove`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookiePair },
        body: JSON.stringify({ id: added.entry.id }),
      });
      expect(rmWatch.status).toBe(200);

      // RAM cleaner API + strict protected-PID guard
      expect((await fetch(`${base}/api/ram`)).status).toBe(401);
      const ramRes = await fetch(`${base}/api/ram`, { headers: { Cookie: cookiePair } });
      expect(ramRes.status).toBe(200);
      const ramJson = (await ramRes.json()) as { totalMb: number; topProcesses: Array<{ pid: number; cleanable: boolean }> };
      expect(ramJson.totalMb).toBeGreaterThan(0);
      expect(ramJson.topProcesses.length).toBeGreaterThan(0);
      const refusePid1 = await fetch(`${base}/api/ram/kill`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookiePair },
        body: JSON.stringify({ pid: process.pid }),
      });
      expect(refusePid1.status).toBe(400);
      expect(classifyProcess(9999, "system_server", "system_server").cleanable).toBe(false);
      expect(classifyProcess(9999, "com.google.android.gms", "com.google.android.gms").cleanable).toBe(false);
      expect(classifyProcess(9999, "agy", "/home/ashit/.local/bin/agy").cleanable).toBe(false);
      expect(classifyProcess(9999, "clashofclans", "com.supercell.clashofclans").cleanable).toBe(true);
      expect(parseMemInfo("MemTotal: 1024000 kB\nMemAvailable: 512000 kB\nCached: 256000 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n").availableMb).toBe(500);

      // First-run auto-config + Settings API (masks secrets!)
      const bootDir = mkdtempSync(join(tmpdir(), "agy-firstrun-"));
      try {
        const boot = ensureFirstRunConfig({
          envPath: join(bootDir, ".env"),
          settingsPath: join(bootDir, "settings.json"),
        });
        expect(boot.createdEnv).toBe(true);
        expect(boot.createdSettings).toBe(true);
        expect((boot.generatedPassword ?? "").length).toBeGreaterThanOrEqual(12);
      } finally {
        rmSync(bootDir, { recursive: true, force: true });
      }

      expect((await fetch(`${base}/api/settings`)).status).toBe(401);
      const getSet = await fetch(`${base}/api/settings`, { headers: { Cookie: cookiePair } });
      expect(getSet.status).toBe(200);
      const saveSet = await fetch(`${base}/api/settings`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookiePair },
        body: JSON.stringify({
          settings: { total_capital_inr: 7500, watcher_interval_seconds: 45 },
          env: { TELEGRAM_CHAT_ID: "999888" },
        }),
      });
      expect(saveSet.status).toBe(200);
      const savedJson = (await saveSet.json()) as { settings: { total_capital_inr: number }; envStatus: { TELEGRAM_CHAT_ID: { value: string }; TELEGRAM_BOT_TOKEN: { value?: string } } };
      expect(savedJson.settings.total_capital_inr).toBe(7500);
      expect(savedJson.envStatus.TELEGRAM_CHAT_ID.value).toBe("999888");
      expect(savedJson.envStatus.TELEGRAM_BOT_TOKEN.value).toBeUndefined();

      const authedHealth = (await (
        await fetch(`${base}/api/health`, { headers: { Cookie: cookiePair } })
      ).json()) as { dbSizeBytes?: number };
      expect(typeof authedHealth.dbSizeBytes).toBe("number");

      // Logout invalidates cookie
      const logoutRes = await fetch(`${base}/api/logout`, {
        method: "POST",
        headers: { Cookie: cookiePair },
      });
      expect(logoutRes.status).toBe(200);
      expect((await fetch(`${base}/api/meta`, { headers: { Cookie: cookiePair } })).status).toBe(401);

      // Rate limit after 5 failed attempts
      for (let i = 0; i < 5; i++) {
        const r = await fetch(`${base}/api/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ password: "wrong" }),
        });
        expect(r.status).toBe(401);
      }
      const locked = await fetch(`${base}/api/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: pw }),
      });
      expect(locked.status).toBe(429);
    } finally {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);
});
