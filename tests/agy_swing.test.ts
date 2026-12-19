import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";

import {
  callGemini,
  evaluateCandidatesWithAi,
  loadAiShadowLog,
  recordAiShadowDecisions,
} from "../scripts/ai_analyst.ts";
import { runDeviceBenchmark } from "../scripts/benchmark.ts";
import {
  calculateZerodhaCncRoundTrip,
  calculateZerodhaCncSellCharges,
} from "../scripts/charges.ts";
import { isWithinIstWindow, normalizeNseSymbol } from "../scripts/common.ts";
import { DuckDBClient } from "../scripts/db.ts";
import { buildBreakoutWatchAlert, runEodPipeline } from "../scripts/eod_pipeline.ts";
import { runEodScan } from "../scripts/eod_scan.ts";
import { countTradingDaysHeld, evaluateHoldGuard } from "../scripts/hold_guard.ts";
import {
  adjustBhavcopySeriesForSplits,
  buildNseBhavcopyUrl,
  detectCorporateActionMismatches,
  extractFirstCsvFromZip,
  getDefaultBhavcopyDate,
  loadWatchlist,
  parseNseBhavcopyCsv,
  pruneOldBhavcopyFiles,
  upsertOhlcvRows,
  type OhlcvRow,
} from "../scripts/ingest_eod.ts";
import { loadAlerts, setAlertStatus, syncEodWatchAlerts, upsertAlert } from "../scripts/manage_alerts.ts";
import { sendTelegramMessage } from "../scripts/notify.ts";
import { runPreClosePipeline } from "../scripts/preclose_pipeline.ts";
import {
  closeSandboxPosition,
  computeSandboxEquity,
  openSandboxPosition,
} from "../scripts/sandbox.ts";
import { calculatePositionSize, countOpenPositions, formatCncTicket } from "../scripts/sizing.ts";
import { handleTelegramCommand, readBatteryStatus } from "../scripts/telegram_bot.ts";
import { isAlertBreached, isNseMarketHours, runCycle } from "../scripts/watcher.ts";
import { runBacktest } from "../.agents/skills/backtest-expert/scripts/backtest.ts";
import { computeMarketBreadth } from "../.agents/skills/market-breadth-analyzer/scripts/breadth.ts";
import { appendJournalEntry, queryJournal } from "../.agents/skills/trader-memory-core/scripts/journal.ts";

function makeBreakoutCandles(symbol: string, days = 60, base = 200): OhlcvRow[] {
  const rows: OhlcvRow[] = [];
  const start = new Date("2026-09-01T00:00:00Z");
  for (let idx = 0; idx < days; idx++) {
    const d = new Date(start.getTime());
    d.setUTCDate(start.getUTCDate() + idx);
    const dateStr = d.toISOString().slice(0, 10);

    let close: number;
    let high: number;
    let low: number;
    let volume: number;
    if (idx < 40) {
      close = base + idx * 0.6;
      high = close + 1.5;
      low = close - 1.5;
      volume = 100_000;
    } else if (idx < days - 1) {
      close = base + 24.0 + ((idx % 3) - 1) * 0.4;
      high = base + 25.0;
      low = base + 22.8;
      volume = 95_000;
    } else {
      close = base + 27.5;
      high = close + 1.0;
      low = base + 24.5;
      volume = 220_000;
    }

    rows.push({
      date: dateStr,
      symbol,
      open: Math.round((close - 0.5) * 100) / 100,
      high: Math.round(high * 100) / 100,
      low: Math.round(low * 100) / 100,
      close: Math.round(close * 100) / 100,
      volume,
    });
  }
  return rows;
}

describe("agy-swing Bun suite", () => {
  test("symbol normalization and expanded watchlist", () => {
    expect(normalizeNseSymbol("reliance")).toBe("RELIANCE.NS");
    expect(normalizeNseSymbol("TCS.NS")).toBe("TCS.NS");
    expect(() => normalizeNseSymbol("TCS.BO")).toThrow();

    const watchlist = loadWatchlist();
    expect(watchlist.length).toBeGreaterThanOrEqual(100);
  });

  test("position sizer enforces ₹5,000 capital, ₹100 risk, max 2 positions, 1:2.5 R:R", () => {
    const ok = calculatePositionSize({
      symbol: "SBIN",
      entryPrice: 500,
      stopLoss: 480,
      target: 550,
      openPositionsCount: 0,
    });
    expect(ok.approved).toBe(true);
    expect(ok.qty).toBe(5);
    expect(ok.max_risk_inr).toBe(100);
    expect(ok.position_value_inr).toBe(2500);
    expect(ok.risk_reward_ratio).toBe(2.5);
    expect(formatCncTicket(ok)).toContain("CNC Order & GTT Ticket");

    const badRr = calculatePositionSize({
      symbol: "SBIN",
      entryPrice: 500,
      stopLoss: 480,
      target: 540,
    });
    expect(badRr.approved).toBe(false);

    const maxPos = calculatePositionSize({
      symbol: "SBIN",
      entryPrice: 500,
      stopLoss: 480,
      target: 560,
      openPositionsCount: 2,
    });
    expect(maxPos.approved).toBe(false);

    const tooCostly = calculatePositionSize({
      symbol: "PAGEIND",
      entryPrice: 3000,
      stopLoss: 2950,
      target: 3150,
    });
    expect(tooCostly.approved).toBe(false);
  });

  test("hold guard prevents selling too soon (< 3 trading days) unless hard stop-loss hits", () => {
    // 2026-12-07 is Monday -> 2026-12-09 is Wednesday (2 trading days held)
    expect(countTradingDaysHeld("2026-12-07", "2026-12-09")).toBe(2);
    // 2026-12-10 is Thursday (3 trading days held)
    expect(countTradingDaysHeld("2026-12-07", "2026-12-10")).toBe(3);

    const pos = {
      trade_id: "T-HOLD-1",
      symbol: "SBIN.NS",
      qty: 5,
      entry_price: 500,
      stop_loss: 480,
      target: 550,
      entry_date: "2026-12-07",
    };

    // Day 2 & above target => still suppressed ("too soon to sell")
    const day2Target = evaluateHoldGuard(pos, 555, "2026-12-09");
    expect(day2Target.action).toBe("HOLD_MIN_WINDOW");
    expect(day2Target.allow_sell_evaluation).toBe(false);

    // Day 1 & stop-loss hit => hard stop overrides immediately!
    const day1Stop = evaluateHoldGuard(pos, 479, "2026-12-08");
    expect(day1Stop.action).toBe("STOP_LOSS_EXIT");
    expect(day1Stop.allow_sell_evaluation).toBe(true);

    // Day 3 & target hit => allowed
    const day3Target = evaluateHoldGuard(pos, 552, "2026-12-10");
    expect(day3Target.action).toBe("TARGET_HIT");
    expect(day3Target.allow_sell_evaluation).toBe(true);

    // >= 15 trading days => time-stop review
    const day15 = evaluateHoldGuard(pos, 510, "2026-12-28");
    expect(day15.action).toBe("TIME_STOP_REVIEW");
    expect(day15.allow_sell_evaluation).toBe(true);
  });

  test("DuckDB EOD scan, breadth, alert sync, and backtest", () => {
    const tmp = mkdtempSync(join(tmpdir(), "agy-swing-db-"));
    try {
      const dbPath = join(tmp, "test.duckdb");
      const alertsPath = join(tmp, "alerts.json");
      const db = new DuckDBClient(dbPath);
      db.initSchema();

      const candles = makeBreakoutCandles("SBIN.NS", 60, 200);
      expect(upsertOhlcvRows(db, candles)).toBe(60);
      expect(countOpenPositions(db)).toBe(0);

      const candidates = runEodScan({ db, symbols: ["SBIN.NS"], topN: 2 });
      expect(candidates.length).toBe(1);
      expect(candidates[0].symbol).toBe("SBIN.NS");
      expect(candidates[0].max_risk_inr).toBeLessThanOrEqual(100);
      expect(candidates[0].position_value_inr).toBeLessThanOrEqual(2500);

      // Sync EOD candidates into alerts.json while preserving manual rules
      upsertAlert({
        symbol: "RELIANCE",
        condition: "ABOVE",
        price: 1340,
        source: "MANUAL",
        alertsPath,
      });
      syncEodWatchAlerts(
        candidates.map((c) => ({
          symbol: c.symbol,
          price: c.close,
          stopLoss: c.suggested_stop_loss,
          target: c.suggested_target,
          notes: "EOD_SCAN",
        })),
        alertsPath
      );
      const alerts = loadAlerts(alertsPath);
      expect(alerts.length).toBe(2);

      const breadth = computeMarketBreadth(db);
      expect(breadth.symbols_evaluated).toBe(1);
      expect(breadth.regime).toBe("RISK_ON");

      // Add follow-through candles >= 3 days after breakout so minHold=3 target triggers cleanly
      const followUp: OhlcvRow[] = [];
      const lastDate = new Date(`${candles[candles.length - 1].date}T00:00:00Z`);
      for (let offset = 1; offset <= 5; offset++) {
        const d = new Date(lastDate.getTime());
        d.setUTCDate(lastDate.getUTCDate() + offset);
        const c = 228 + offset * 4.5;
        followUp.push({
          date: d.toISOString().slice(0, 10),
          symbol: "SBIN.NS",
          open: c - 1,
          high: c + 2,
          low: c - 1.5,
          close: c,
          volume: 150_000,
        });
      }
      upsertOhlcvRows(db, followUp);

      const bt = runBacktest({ db });
      expect(bt.total_trades).toBeGreaterThanOrEqual(1);
      expect(bt.ending_equity_inr).toBeGreaterThan(5000);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("watcher cycle respects hold guard, skips re-triggers, and handles Telegram notify", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "agy-swing-watch-"));
    try {
      const dbPath = join(tmp, "test.duckdb");
      const alertsPath = join(tmp, "alerts.json");
      const pricesPath = join(tmp, "prices.json");

      const db = new DuckDBClient(dbPath);
      db.initSchema();
      // Open ITC trade entered on 2026-12-07 (held only 1 day as of 2026-12-08)
      db.execute(
        "INSERT INTO trade_log VALUES " +
          "('T-ITC', 'ITC.NS', 'BUY', 5, 420, 405, 460, 'OPEN', 'test', TIMESTAMP '2026-12-07 10:00:00')"
      );

      // TARGET alert on ITC should be suppressed on 2026-12-08 (too soon to sell!)
      upsertAlert({
        symbol: "ITC.NS",
        condition: "TARGET",
        price: 460,
        alertsPath,
      });
      const relRule = upsertAlert({
        symbol: "RELIANCE",
        condition: "ABOVE",
        price: 1340,
        stopLoss: 1280,
        target: 1490,
        alertsPath,
      });
      expect(isAlertBreached(relRule, 1341)).toBe(true);
      expect(isAlertBreached(relRule, 1339)).toBe(false);

      writeFileSync(
        pricesPath,
        JSON.stringify({ "ITC.NS": 465, "RELIANCE.NS": 1345 }),
        "utf-8"
      );

      const res1 = await runCycle({
        alertsPath,
        dbPath,
        pricesJsonPath: pricesPath,
        dryRun: true,
        skipIpCheck: true,
        skipNotify: true,
        asOfDate: "2026-12-08",
      });
      expect(res1.triggered.length).toBe(1);
      expect(res1.triggered[0].symbol).toBe("RELIANCE.NS");
      expect(res1.hold_decisions[0].action).toBe("HOLD_MIN_WINDOW");

      // Second cycle must not re-trigger already TRIGGERED RELIANCE alert
      const res2 = await runCycle({
        alertsPath,
        dbPath,
        pricesJsonPath: pricesPath,
        dryRun: true,
        skipIpCheck: true,
        skipNotify: true,
        asOfDate: "2026-12-08",
      });
      expect(res2.triggered.length).toBe(0);

      // Telegram notify helper test with mocked fetch
      let postedBody = "";
      const notifyRes = await sendTelegramMessage("Test alert", {
        botToken: "123:ABC",
        chatId: "999",
        fetchFn: (async (_url: unknown, init?: RequestInit) => {
          postedBody = String(init?.body ?? "");
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }) as typeof fetch,
      });
      expect(notifyRes.sent).toBe(true);
      expect(postedBody).toContain("Test alert");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("market hours and journal pattern/tag recall", () => {
    expect(isNseMarketHours(new Date("2026-12-14T04:30:00Z"))).toBe(true); // Mon 10:00 IST
    expect(isNseMarketHours(new Date("2026-12-13T05:30:00Z"))).toBe(false); // Sun 11:00 IST

    const tmp = mkdtempSync(join(tmpdir(), "agy-swing-journal-"));
    try {
      const jPath = join(tmp, "journal.yaml");
      appendJournalEntry({
        symbol: "RELIANCE",
        event: "ALERT_TRIGGERED",
        decision: "WATCH",
        regime: "RISK_ON",
        summary: "Crossed 1340 on strong volume.",
        tags: ["breakout", "largecap"],
        journalPath: jPath,
      });

      const byTag = queryJournal({ tag: "breakout", regime: "RISK_ON", journalPath: jPath });
      expect(byTag.length).toBe(1);
      expect(byTag[0].symbol).toBe("RELIANCE.NS");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("NSE UDiFF Bhavcopy ZIP/CSV parsing and corporate-action split guard", () => {
    expect(buildNseBhavcopyUrl("2026-12-11")).toBe(
      "https://nsearchives.nseindia.com/content/cm/BhavCopy_NSE_CM_0_0_0_20261211_F_0000.csv.zip"
    );
    // Mon 09:00 IST -> Friday; Mon 16:00 IST -> Monday
    expect(getDefaultBhavcopyDate(new Date("2026-12-14T03:30:00Z"))).toBe("2026-12-11");
    expect(getDefaultBhavcopyDate(new Date("2026-12-14T10:30:00Z"))).toBe("2026-12-14");

    const sampleCsv = [
      "TradDt,BizDt,Sgmt,Src,FinInstrmTp,FinInstrmId,ISIN,TckrSymb,SctySrs,XpryDt,FininstrmActlXpryDt,StrkPric,OptnTp,FinInstrmNm,OpnPric,HghPric,LwPric,ClsPric,LastPric,PrvsClsgPric,UndrlygPric,SttlmPric,OpnIntrst,ChngInOpnIntrst,TtlTradgVol,TtlTrfVal,TtlNbOfTxsExctd,SsnId,NewBrdLotQty,Rmks",
      "2026-12-11,2026-12-11,CM,NSE,STK,19078,IN0020200104,SGBJUN28,GB,,,,,2.5%GOLDBONDS,12519.99,12689.99,12401.10,12689.99,12689.99,12811.39,,12689.99,,,194,2426899,41,F1,1,",
      "2026-12-11,2026-12-11,CM,NSE,STK,2885,INE002A01018,RELIANCE,EQ,,,,,\"RELIANCE, LTD\",1274.00,1291.00,1269.00,1284.70,1284.70,1278.80,,1284.70,,,13572546,17411160955,285103,F1,1,",
      "2026-12-11,2026-12-11,CM,NSE,STK,11536,INE467B01029,TCS,EQ,,,,,TATA CONSULTANCY,2661.60,2692.90,2634.90,2646.60,2646.60,2670.10,,2646.58,,,2690706,7135209580,127637,F1,1,",
      "2026-12-11,2026-12-11,CM,NSE,STK,9999,INE999A01011,NOTINWL,EQ,,,,,OTHER STOCK,100.00,102.00,99.00,101.00,101.00,100.00,,101.00,,,1000,101000,10,F1,1,",
    ].join("\n");

    // Build minimal single-file deflated ZIP buffer
    const nameBuf = Buffer.from("bhavcopy.csv", "utf-8");
    const rawBuf = Buffer.from(sampleCsv, "utf-8");
    const compBuf = deflateRawSync(rawBuf);
    const localHdr = Buffer.alloc(30 + nameBuf.length);
    localHdr.writeUInt32LE(0x04034b50, 0);
    localHdr.writeUInt16LE(20, 4);
    localHdr.writeUInt16LE(8, 8); // Deflate
    localHdr.writeUInt32LE(compBuf.length, 18);
    localHdr.writeUInt32LE(rawBuf.length, 22);
    localHdr.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(localHdr, 30);

    const cdHdr = Buffer.alloc(46 + nameBuf.length);
    cdHdr.writeUInt32LE(0x02014b50, 0);
    cdHdr.writeUInt16LE(20, 4);
    cdHdr.writeUInt16LE(20, 6);
    cdHdr.writeUInt16LE(8, 10);
    cdHdr.writeUInt32LE(compBuf.length, 20);
    cdHdr.writeUInt32LE(rawBuf.length, 24);
    cdHdr.writeUInt16LE(nameBuf.length, 28);
    cdHdr.writeUInt32LE(0, 42);
    nameBuf.copy(cdHdr, 46);

    const cdOffset = localHdr.length + compBuf.length;
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(1, 8);
    eocd.writeUInt16LE(1, 10);
    eocd.writeUInt32LE(cdHdr.length, 12);
    eocd.writeUInt32LE(cdOffset, 16);

    const zipBuf = Buffer.concat([localHdr, compBuf, cdHdr, eocd]);
    const extracted = extractFirstCsvFromZip(zipBuf);
    expect(extracted).toBe(sampleCsv);

    const parsed = parseNseBhavcopyCsv(extracted, new Set(["RELIANCE.NS", "TCS.NS"]));
    expect(parsed.length).toBe(2);
    expect(parsed[0].symbol).toBe("RELIANCE.NS");
    expect(parsed[0].close).toBe(1284.7);
    expect(parsed[0].prevClose).toBe(1278.8);
    expect(parsed[1].symbol).toBe("TCS.NS");
    expect(parsed[1].volume).toBe(2690706);

    const tmp = mkdtempSync(join(tmpdir(), "agy-swing-bhav-"));
    try {
      const db = new DuckDBClient(join(tmp, "test.duckdb"));
      db.initSchema();
      upsertOhlcvRows(db, [
        { date: "2026-12-10", symbol: "RELIANCE.NS", open: 1270, high: 1280, low: 1265, close: 1278.8, volume: 1000000 },
        // Simulate a 1:5 split for TCS.NS where DB holds pre-split 13350 vs Bhavcopy PrvsClsgPric 2670.10
        { date: "2026-12-10", symbol: "TCS.NS", open: 13300, high: 13400, low: 13200, close: 13350, volume: 500000 },
      ]);
      const mismatches = detectCorporateActionMismatches(db, parsed);
      expect(mismatches).toEqual(["TCS.NS"]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("watcher sends Telegram BUY/SELL/STOP phone brief on IP mismatch and confirmation request on IP match", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "agy-swing-ipwatch-"));
    try {
      const dbPath = join(tmp, "test.duckdb");
      const alertsPath = join(tmp, "alerts.json");
      const pricesPath = join(tmp, "prices.json");

      const db = new DuckDBClient(dbPath);
      db.initSchema();
      db.execute(
        "INSERT INTO trade_log VALUES " +
          "('T-ITC', 'ITC.NS', 'BUY', 5, 420, 405, 460, 'OPEN', 'test', TIMESTAMP '2026-12-07 10:00:00')"
      );

      upsertAlert({
        symbol: "RELIANCE",
        condition: "ABOVE",
        price: 1340,
        stopLoss: 1280,
        target: 1510,
        alertsPath,
      });

      writeFileSync(
        pricesPath,
        JSON.stringify({ "ITC.NS": 400, "RELIANCE.NS": 1345 }),
        "utf-8"
      );

      const mismatchMsgs: string[] = [];
      const mismatchRes = await runCycle({
        alertsPath,
        dbPath,
        pricesJsonPath: pricesPath,
        dryRun: false,
        agyBin: "/nonexistent/should-not-run-on-mismatch",
        asOfDate: "2026-12-08",
        verifyIpFn: async () => ({
          ok: false,
          status: "MISMATCH",
          current_ip: "152.57.137.44",
          expected_ip: "49.200.31.58",
        }),
        notifyFn: async (text: string) => {
          mismatchMsgs.push(text);
          return { sent: true, statusCode: 200 };
        },
      });

      expect(mismatchRes.triggered.length).toBe(1);
      expect(mismatchRes.triggered[0].action_mode).toBe("PHONE_TELEGRAM_BRIEF");
      expect(mismatchMsgs.length).toBe(2);
      expect(mismatchMsgs[0]).toContain("STATIC IP MISMATCH");
      expect(mismatchMsgs[0]).toContain("BUY RELIANCE.NS");
      expect(mismatchMsgs[0]).toContain("Qty: *1* CNC");
      expect(mismatchMsgs[0]).toContain("49.200.31.58");
      expect(mismatchMsgs[1]).toContain("SELL / STOP ITC.NS");

      // Now test matching static IP -> triggers confirmation-required flow
      upsertAlert({
        symbol: "TCS",
        condition: "ABOVE",
        price: 2650,
        stopLoss: 2580,
        target: 2850,
        alertsPath,
      });
      writeFileSync(
        pricesPath,
        JSON.stringify({ "ITC.NS": 425, "TCS.NS": 2660 }),
        "utf-8"
      );

      const matchMsgs: string[] = [];
      const matchRes = await runCycle({
        alertsPath,
        dbPath,
        pricesJsonPath: pricesPath,
        dryRun: true,
        asOfDate: "2026-12-08",
        verifyIpFn: async () => ({
          ok: true,
          status: "MATCH",
          current_ip: "49.200.31.58",
          expected_ip: "49.200.31.58",
        }),
        notifyFn: async (text: string) => {
          matchMsgs.push(text);
          return { sent: true, statusCode: 200 };
        },
      });

      expect(matchRes.triggered.length).toBe(1);
      expect(matchRes.triggered[0].symbol).toBe("TCS.NS");
      expect(matchRes.triggered[0].action_mode).toBe("CONFIRMATION_REQUIRED");
      expect(matchMsgs.length).toBe(1);
      expect(matchMsgs[0]).toContain("CONFIRMATION REQUIRED");
      expect(matchMsgs[0]).toContain("49.200.31.58");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("Telegram bot handles /holdings, /logtrade, /closetrade, /watch, /alerts, /size, /scan, /status", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "agy-swing-tgbot-"));
    try {
      const dbPath = join(tmp, "test.duckdb");
      const alertsPath = join(tmp, "alerts.json");
      const watchlistPath = join(tmp, "watchlist.json");
      const snapshotPath = join(tmp, "kite_snapshot.json");
      const journalPath = join(tmp, "journal.yaml");

      const db = new DuckDBClient(dbPath);
      db.initSchema();
      upsertOhlcvRows(db, makeBreakoutCandles("SBIN.NS", 60, 480));
      writeFileSync(watchlistPath, JSON.stringify({ symbols: ["SBIN.NS"] }), "utf-8");
      writeFileSync(
        snapshotPath,
        JSON.stringify({
          synced_at: "2026-12-14T20:00:00+05:30",
          available_cash_inr: 3200,
          holdings: [{ symbol: "ITC.NS", qty: 4, avg_cost: 410 }],
        }),
        "utf-8"
      );

      const arenaPath = join(tmp, "sandbox_arena.json");
      const deps = {
        dbPath,
        alertsPath,
        watchlistPath,
        arenaPath,
        kiteSnapshotPath: snapshotPath,
        journalPath,
        asOfDate: "2026-12-14",
        skipAi: true,
        fetchLtpFn: async () => ({ "SBIN.NS": 510, "ITC.NS": 425 }),
        verifyIpFn: async () => ({
          ok: false,
          status: "MISMATCH" as const,
          current_ip: "152.57.137.44",
          expected_ip: "49.200.31.58",
        }),
        getLocalIpsFn: () => [{ interface: "wlan0", address: "192.168.1.42" }],
        getBatteryFn: () => ({ percentage: 54, status: "Charging" }),
      };

      const logOut = await handleTelegramCommand("/logtrade BUY SBIN 5 500 480 550", deps);
      expect(logOut).toContain("Open Trade Logged");
      expect(logOut).toContain("SBIN.NS");

      const holdingsOut = await handleTelegramCommand("/holdings@agy_bot", deps);
      expect(holdingsOut).toContain("Open Swing Slots: <b>1/2</b>");
      expect(holdingsOut).toContain("SBIN.NS");
      expect(holdingsOut).toContain("+₹50.00");
      expect(holdingsOut).toContain("Cash: <b>₹3200.00</b>");
      expect(holdingsOut).toContain("ITC.NS");
      expect(holdingsOut).toContain("2026-12-14 20:00:00 IST");
      expect(holdingsOut).not.toContain("+05:30");

      const watchOut = await handleTelegramCommand("/watch RELIANCE ABOVE 1340 1280 1510", deps);
      expect(watchOut).toContain("Alert Activated");
      setAlertStatus("RELIANCE.NS-ABOVE-1340.00", "TRIGGERED", alertsPath);
      const alertsOut = await handleTelegramCommand("/alerts", deps);
      expect(alertsOut).toContain("RELIANCE.NS");
      expect(alertsOut).toContain("IST)");
      expect(alertsOut).not.toContain("+05:30");
      setAlertStatus("RELIANCE.NS-ABOVE-1340.00", "ACTIVE", alertsPath);
      const unwatchOut = await handleTelegramCommand("/unwatch RELIANCE", deps);
      expect(unwatchOut).toContain("Deactivated <b>1</b>");

      const sizeOut = await handleTelegramCommand("/size TCS 2650 2580 2850", deps);
      expect(sizeOut).toContain("Position Rejected");

      const scanOut = await handleTelegramCommand("/scan", deps);
      expect(scanOut).toContain("Unknown command");

      const ipOut = await handleTelegramCommand("/ip", deps);
      expect(ipOut).toContain("Unknown command");

      const statusOut = await handleTelegramCommand("/status", deps);
      expect(statusOut).toContain("Open Trades: 1/2");
      expect(statusOut).toContain("MISMATCH (152.57.137.44)");
      expect(statusOut).toContain("192.168.1.42 (wlan0)");
      expect(statusOut).toContain("Battery: <b>54%</b> (<code>Charging</code>)");
      expect(statusOut).toContain("IST</code>");
      expect(statusOut).not.toContain("+05:30");

      const ueventPath = join(tmp, "battery_uevent");
      writeFileSync(
        ueventPath,
        "POWER_SUPPLY_STATUS=Discharging\nPOWER_SUPPLY_CAPACITY=47\n",
        "utf-8"
      );
      expect(readBatteryStatus(ueventPath)).toEqual({ percentage: 47, status: "Discharging" });
      expect(readBatteryStatus(join(tmp, "missing_uevent"))).toBeNull();

      const closeOut = await handleTelegramCommand("/closetrade SBIN 550", deps);
      expect(closeOut).toContain("Trade Closed");
      expect(closeOut).toContain("+₹225.29");
      expect(closeOut).toContain("Gross +₹250.00");
      expect(closeOut).toContain("+2.25R");

      const logsTradeOut = await handleTelegramCommand("/logsTrade", deps);
      expect(logsTradeOut).toContain("Closed Personal Trades");
      expect(logsTradeOut).toContain("PROFIT");
      expect(logsTradeOut).toContain("+₹225.29");

      const helpOut = await handleTelegramCommand("/help", deps);
      expect(helpOut).toContain("/listtrade");
      expect(helpOut).not.toContain("/ip");
      expect(helpOut).not.toContain("/ailog");
      expect(helpOut).not.toContain("/breadth");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);

  test("device benchmark produces department scores and persists scorecard JSON", () => {
    const tmp = mkdtempSync(join(tmpdir(), "agy-swing-bench-"));
    try {
      const dbPath = join(tmp, "test.duckdb");
      const watchlistPath = join(tmp, "watchlist.json");
      const outPath = join(tmp, "device_benchmark.json");

      const db = new DuckDBClient(dbPath);
      db.initSchema();
      upsertOhlcvRows(db, makeBreakoutCandles("SBIN.NS", 60, 480));
      writeFileSync(watchlistPath, JSON.stringify({ symbols: ["SBIN.NS"] }), "utf-8");

      const report = runDeviceBenchmark({
        dbPath,
        watchlistPath,
        outputPath: outPath,
        quick: true,
        save: true,
      });

      expect(existsSync(outPath)).toBe(true);
      expect(report.departments.length).toBe(5);
      expect(report.overall_score).toBeGreaterThanOrEqual(0);
      expect(report.overall_score).toBeLessThanOrEqual(100);
      for (const dept of report.departments) {
        expect(dept.score).toBeGreaterThanOrEqual(0);
        expect(dept.score).toBeLessThanOrEqual(100);
        expect(dept.elapsed_ms).toBeGreaterThan(0);
      }
      expect(report.telemetry.cpu_cores).toBeGreaterThanOrEqual(1);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("Zerodha CNC fee engine, Bhavcopy 2y prune/split adjust, sandbox compounding, and 15:05 pre-close", async () => {
    const rt = calculateZerodhaCncRoundTrip(2500, 2500);
    expect(rt.buy.total_inr).toBe(2.97);
    expect(rt.sell.total_inr).toBe(21.47);
    expect(rt.total_charges_inr).toBe(24.44);

    // Micro-sell (< ₹500) DP fee waiver: ₹4.13 instead of ₹18.88
    const microSell = calculateZerodhaCncSellCharges(400);
    expect(microSell.dp_charge_inr).toBe(4.13);

    // Offline split adjustment on Bhavcopy series using PrvsClsgPric
    const adjusted = adjustBhavcopySeriesForSplits([
      { date: "2026-12-09", symbol: "TST.NS", open: 990, high: 1010, low: 980, close: 1000, prevClose: 995, volume: 1000 },
      { date: "2026-12-10", symbol: "TST.NS", open: 202, high: 210, low: 198, close: 205, prevClose: 200, volume: 5000 },
    ]);
    expect(adjusted[0].close).toBe(200);
    expect(adjusted[0].volume).toBe(5000);

    const tmp = mkdtempSync(join(tmpdir(), "agy-swing-sbx-"));
    try {
      // Bhavcopy 2-year retention prune test
      const bhavDir = join(tmp, "bhav");
      const { mkdirSync } = await import("node:fs");
      mkdirSync(bhavDir, { recursive: true });
      writeFileSync(join(bhavDir, "2024-01-01.csv.zip"), "old");
      writeFileSync(join(bhavDir, "2026-12-11.csv.zip"), "recent");
      const pruned = pruneOldBhavcopyFiles(bhavDir, 730, new Date("2026-12-15T00:00:00Z"));
      expect(pruned).toEqual(["2024-01-01.csv.zip"]);
      expect(existsSync(join(bhavDir, "2026-12-11.csv.zip"))).toBe(true);

      // Sandbox compounding + fees + pre-close + Telegram /sandbox
      const sandboxPath = join(tmp, "sandbox.json");
      const dbPath = join(tmp, "test.duckdb");
      const alertsPath = join(tmp, "alerts.json");
      const db = new DuckDBClient(dbPath);
      db.initSchema();
      upsertOhlcvRows(db, makeBreakoutCandles("SBIN.NS", 60, 480));

      const openRes = openSandboxPosition({
        symbol: "SBIN.NS",
        entryPrice: 500,
        stopLoss: 480,
        target: 550,
        entryDate: "2026-12-08",
        sandboxPath,
      });
      expect(openRes.opened).toBe(true);
      expect(openRes.position?.qty).toBe(5);
      expect(openRes.portfolio.cash_inr).toBe(2497.03); // 5000 - 2500 - 2.97

      const closeRes = closeSandboxPosition({
        symbol: "SBIN.NS",
        exitPrice: 550,
        exitReason: "TARGET_HIT",
        exitDate: "2026-12-14",
        daysHeld: 4,
        sandboxPath,
      });
      expect(closeRes.closed).toBe(true);
      expect(closeRes.trade?.gross_pnl_inr).toBe(250);
      expect(closeRes.trade?.charges_inr).toBe(24.71);
      expect(closeRes.trade?.net_pnl_inr).toBe(225.29); // 250 - (2.97 + 21.74)

      const eqAfter = computeSandboxEquity(closeRes.portfolio);
      expect(eqAfter.total_equity_inr).toBe(5225.29);
      expect(eqAfter.compounding_max_risk_inr).toBe(104.51); // 2% of ₹5,225.29!

      // Pre-close pipeline opens a breached ABOVE alert into sandbox
      upsertAlert({
        symbol: "SBIN.NS",
        condition: "ABOVE",
        price: 505,
        stopLoss: 485,
        target: 568,
        alertsPath,
      });
      const arenaPath = join(tmp, "sandbox_arena.json");
      const preRes = await runPreClosePipeline({
        dbPath,
        alertsPath,
        arenaPath,
        asOfDate: "2026-12-15",
        sandboxEnabled: true,
        skipNotify: true,
        skipAi: true,
        fetchLtpFn: async () => ({ "SBIN.NS": 508 }),
      });
      expect((preRes.sandbox_opened as unknown[]).length).toBe(1);

      const arenaTradesOut = await handleTelegramCommand("/arenatrades", {
        arenaPath,
        asOfDate: "2026-12-15",
        fetchLtpFn: async () => ({ "SBIN.NS": 512 }),
      });
      expect(arenaTradesOut).toContain("Arena Open &amp; Closed Trades");
      expect(arenaTradesOut).toContain("SBIN.NS");

      const sbxOut = await handleTelegramCommand("/sandbox", {
        sandboxPath,
        asOfDate: "2026-12-15",
        fetchLtpFn: async () => ({ "SBIN.NS": 512 }),
      });
      expect(sbxOut).toContain("Sandbox Compounding Portfolio");
      expect(sbxOut).toContain("5225.29");

      const sbxTradesOut = await handleTelegramCommand("/sandboxtrades", { sandboxPath });
      expect(sbxTradesOut).toContain("TARGET_HIT");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("AI analyst: header auth, fallback on 429, EOD filter + A/B shadow log, post-mortem, pre-close tie-breaker, and /explain /ask /ailog", async () => {
    // 1. Verify callGemini uses x-goog-api-key header (never ?key= in URL) and handles 429 gracefully
    let capturedUrl = "";
    let capturedHeaders: Record<string, string> = {};
    const okCall = await callGemini({
      prompt: "test",
      apiKey: "secret-test-key",
      jsonMode: true,
      httpFn: async (url, opts) => {
        capturedUrl = url;
        capturedHeaders = opts?.headers ?? {};
        return {
          ok: true,
          status: 200,
          text: JSON.stringify({ candidates: [{ content: { parts: [{ text: "{\"ok\":true}" }] } }] }),
        };
      },
    });
    expect(okCall.ok).toBe(true);
    expect(capturedUrl).not.toContain("secret-test-key");
    expect(capturedHeaders["x-goog-api-key"]).toBe("secret-test-key");

    const err429 = await callGemini({
      prompt: "test",
      apiKey: "secret-test-key",
      httpFn: async () => ({ ok: false, status: 429, text: "rate limited" }),
    });
    expect(err429.ok).toBe(false);
    expect(err429.error).toContain("429");

    const tmp = mkdtempSync(join(tmpdir(), "agy-swing-ai-"));
    try {
      const dbPath = join(tmp, "test.duckdb");
      const watchlistPath = join(tmp, "watchlist.json");
      const alertsPath = join(tmp, "alerts.json");
      const sandboxPath = join(tmp, "sandbox.json");
      const shadowPath = join(tmp, "ai_shadow_log.json");
      const journalPath = join(tmp, "journal.yaml");

      const db = new DuckDBClient(dbPath);
      db.initSchema();
      upsertOhlcvRows(db, makeBreakoutCandles("SBIN.NS", 60, 480));
      upsertOhlcvRows(db, makeBreakoutCandles("BANKINDIA.NS", 60, 150));
      writeFileSync(watchlistPath, JSON.stringify({ symbols: ["SBIN.NS", "BANKINDIA.NS"] }), "utf-8");

      // 2. Fallback check when Gemini fails
      const candidates = runEodScan({ db, symbols: ["SBIN.NS", "BANKINDIA.NS"], topN: 2 });
      expect(candidates.length).toBe(2);
      const fallbackRes = await evaluateCandidatesWithAi({
        candidates,
        candlesBySymbol: new Map(),
        openSymbols: [],
        regime: "RISK_ON",
        journalPath,
        fetchNewsFn: async () => [],
        geminiFn: async () => ({ ok: false, text: "", latency_ms: 10, model: "mock", error: "429" }),
      });
      expect(fallbackRes.used_ai).toBe(false);
      expect(fallbackRes.evaluations.every((e) => e.decision === "APPROVE")).toBe(true);

      // 3. EOD pipeline is pure deterministic for Track 1 breakout (no AI filter/SKIP blocking)
      const eodMsgs: string[] = [];
      const eodRes = await runEodPipeline({
        dbPath,
        watchlistPath,
        alertsPath,
        arenaPath: join(tmp, "sandbox_arena.json"),
        shadowPath,
        journalPath,
        skipIngest: true,
        sandboxEnabled: true,
        fetchNewsFn: async () => ["Sample NSE headline"],
        notifyFn: async (text: string) => {
          eodMsgs.push(text);
          return { sent: true, statusCode: 200 };
        },
        // Even if Gemini returns SKIP, breakout track must ignore AI gating and open both slots
        geminiFn: async () => ({
          ok: true,
          latency_ms: 120,
          model: "gemini-3.5-flash-lite",
          text: JSON.stringify([
            {
              symbol: "SBIN.NS",
              decision: "SKIP",
              confidence: 2,
              risk_flags: ["mock_skip"],
              thesis: "Should be ignored by deterministic breakout track.",
            },
            {
              symbol: "BANKINDIA.NS",
              decision: "SKIP",
              confidence: 3,
              risk_flags: ["sector_overlap_with_SBIN"],
              thesis: "Should be ignored by deterministic breakout track.",
            },
          ]),
        }),
      });

      const sbxStats = eodRes.sandbox as { opened_today: number };
      expect(eodRes.ai_filter).toBeNull();
      expect(sbxStats.opened_today).toBe(2);
      expect(eodMsgs[0]).not.toContain("AI Trap/Overlap Skips");
      expect(eodMsgs[0]).not.toContain("AI Filter (");

      // Standalone shadow log helpers still work for historical /ailog reads
      const sampleDate = candidates[0].as_of_date;
      recordAiShadowDecisions({
        date: sampleDate,
        regime: "RISK_ON",
        candidates,
        evaluations: [
          {
            symbol: "SBIN.NS",
            decision: "APPROVE",
            confidence: 8,
            risk_flags: [],
            thesis: "Clean breakout.",
          },
          {
            symbol: "BANKINDIA.NS",
            decision: "SKIP",
            confidence: 3,
            risk_flags: ["sector_overlap_with_SBIN"],
            thesis: "Overlap.",
          },
        ],
        shadowPath,
      });
      const shadow = loadAiShadowLog(shadowPath);
      expect(shadow.entries.length).toBe(2);
      expect(shadow.entries.find((e) => e.symbol === "SBIN.NS")?.decision).toBe("APPROVE");
      expect(shadow.entries.find((e) => e.symbol === "BANKINDIA.NS")?.decision).toBe("SKIP");

      const watchAlert = buildBreakoutWatchAlert(
        {
          symbol: "HDFCLIFE.NS",
          as_of_date: "2026-12-15",
          close: 609.3,
          dma20: 587.76,
          dma50: 560.87,
          volume_ratio: 1.44,
          consolidation_range_pct: 6.8,
          prior_15d_high: 609.1,
          suggested_stop_loss: 581.88,
          suggested_target: 680.59,
          score: 44.43,
          qty: 3,
          position_value_inr: 1827.9,
          max_risk_inr: 82.26,
          risk_reward_ratio: 2.6,
          ticket: "",
        },
        "AI_WATCH"
      );
      expect(watchAlert.price).toBe(612.35);
      expect(watchAlert.target).toBe(691.57);
      const watchSizing = calculatePositionSize({
        symbol: watchAlert.symbol,
        entryPrice: watchAlert.price,
        stopLoss: watchAlert.stopLoss,
        target: watchAlert.target,
      });
      expect(watchSizing.approved).toBe(true);
      expect(watchSizing.risk_reward_ratio).toBeGreaterThanOrEqual(2.5);

      // 4. Advance candles by 4 days hitting targets, run preclose + post-mortem check
      const lastDate = shadow.entries[0].date;
      const baseDt = new Date(`${lastDate}T00:00:00Z`);
      const followRows: OhlcvRow[] = [];
      for (let i = 1; i <= 5; i++) {
        const d = new Date(baseDt.getTime());
        d.setUTCDate(baseDt.getUTCDate() + i);
        const dateStr = d.toISOString().slice(0, 10);
        followRows.push(
          { date: dateStr, symbol: "SBIN.NS", open: 550, high: 560, low: 545, close: 555, volume: 200_000 },
          { date: dateStr, symbol: "BANKINDIA.NS", open: 160, high: 165, low: 158, close: 162, volume: 150_000 }
        );
      }
      upsertOhlcvRows(db, followRows);

      // Run EOD again to close shadow + sandbox trades and auto-generate post-mortem into journal.yaml
      await runEodPipeline({
        dbPath,
        watchlistPath,
        alertsPath,
        arenaPath: join(tmp, "sandbox_arena.json"),
        shadowPath,
        journalPath,
        skipIngest: true,
        sandboxEnabled: true,
        skipNotify: true,
        skipAi: true,
      });
      const journal = queryJournal({ event: "POSTMORTEM", journalPath });
      expect(journal.length).toBeGreaterThanOrEqual(2);
      const pmSymbols = journal.map((e) => e.symbol);
      expect(pmSymbols).toContain("SBIN.NS");
      expect(pmSymbols).toContain("BANKINDIA.NS");

      // 5. Pre-close breakout alerts do NOT call AI tie-breaker and are never blocked by AI SKIP
      upsertAlert({
        symbol: "BANKINDIA.NS",
        condition: "ABOVE",
        price: 160,
        stopLoss: 154,
        target: 180,
        alertsPath,
      });
      const preMsgs: string[] = [];
      const preRes = await runPreClosePipeline({
        dbPath,
        alertsPath,
        watchlistPath,
        arenaPath: join(tmp, "sandbox_arena.json"),
        journalPath,
        asOfDate: "2026-11-05",
        sandboxEnabled: true,
        fetchLtpFn: async () => ({ "BANKINDIA.NS": 163 }),
        notifyFn: async (text: string) => {
          preMsgs.push(text);
          return { sent: true, statusCode: 200 };
        },
        geminiFn: async () => ({
          ok: true,
          latency_ms: 95,
          model: "gemini-3.5-flash-lite",
          text: JSON.stringify([
            {
              symbol: "BANKINDIA.NS",
              action_hint: "SKIP",
              rationale: "Should not block deterministic breakout entry.",
            },
          ]),
        }),
      });
      expect((preRes.ai_tie_breaker as { used_ai: boolean }).used_ai).toBe(false);
      expect(preMsgs[0]).not.toContain("SKIP:");

      // 6. Telegram /explain, /ask, and /ailog
      const botDeps = {
        dbPath,
        alertsPath,
        watchlistPath,
        arenaPath: join(tmp, "sandbox_arena.json"),
        shadowPath,
        journalPath,
        fetchLtpFn: async () => ({ "SBIN.NS": 555 }),
        fetchNewsFn: async () => ["SBI credit growth remains steady"],
        geminiFn: async () => ({
          ok: true,
          latency_ms: 85,
          model: "gemini-3.5-flash-lite",
          text: "SBIN.NS is above 20DMA and 50DMA with controlled ₹100 risk.",
        }),
      };
      const explainOut = await handleTelegramCommand("/explain SBIN", botDeps);
      expect(explainOut).toContain("AI Stock Breakdown");
      expect(explainOut).toContain("SBIN.NS");

      const askOut = await handleTelegramCommand("/ask should I enter SBIN today?", botDeps);
      expect(askOut).toContain("Gemini Swing Analyst");
      expect(askOut).toContain("controlled ₹100 risk");

      const ailogOut = await handleTelegramCommand("/ailog", botDeps);
      expect(ailogOut).toContain("AI A/B Shadow Scorecard");
      expect(ailogOut).toContain("APPROVE:");
      expect(ailogOut).toContain("SKIP (Shadow):");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 20_000);

  test("isWithinIstWindow blocks weekend/boot runs and allows scheduled IST windows", () => {
    // Regression: Sunday 02:52 IST server restart (must skip preclose & eod)
    const sunBoot = new Date("2026-12-20T02:52:00+05:30");
    expect(isWithinIstWindow(14, 55, 15, 25, sunBoot)).toBe(false);
    expect(isWithinIstWindow(17, 0, 17, 45, sunBoot)).toBe(false);

    // Regression: Wednesday 09:44 IST PM2 resurrect (must skip preclose & eod)
    const wedMorning = new Date("2026-12-16T09:44:00+05:30");
    expect(isWithinIstWindow(14, 55, 15, 25, wedMorning)).toBe(false);
    expect(isWithinIstWindow(17, 0, 17, 45, wedMorning)).toBe(false);

    // Valid weekday cron windows
    const wedPreClose = new Date("2026-12-16T15:05:00+05:30");
    expect(isWithinIstWindow(14, 55, 15, 25, wedPreClose)).toBe(true);
    expect(isWithinIstWindow(17, 0, 17, 45, wedPreClose)).toBe(false);

    const wedEod = new Date("2026-12-16T17:15:00+05:30");
    expect(isWithinIstWindow(17, 0, 17, 45, wedEod)).toBe(true);
    expect(isWithinIstWindow(14, 55, 15, 25, wedEod)).toBe(false);
  });
});
