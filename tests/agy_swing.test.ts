import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";

import { runDeviceBenchmark } from "../scripts/benchmark.ts";
import { normalizeNseSymbol } from "../scripts/common.ts";
import { DuckDBClient } from "../scripts/db.ts";
import { runEodScan } from "../scripts/eod_scan.ts";
import { countTradingDaysHeld, evaluateHoldGuard } from "../scripts/hold_guard.ts";
import {
  buildNseBhavcopyUrl,
  detectCorporateActionMismatches,
  extractFirstCsvFromZip,
  getDefaultBhavcopyDate,
  loadWatchlist,
  parseNseBhavcopyCsv,
  upsertOhlcvRows,
  type OhlcvRow,
} from "../scripts/ingest_eod.ts";
import { loadAlerts, syncEodWatchAlerts, upsertAlert } from "../scripts/manage_alerts.ts";
import { sendTelegramMessage } from "../scripts/notify.ts";
import { calculatePositionSize, countOpenPositions, formatCncTicket } from "../scripts/sizing.ts";
import { handleTelegramCommand } from "../scripts/telegram_bot.ts";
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

  test("Telegram bot handles /holdings, /logtrade, /closetrade, /watch, /alerts, /size, /scan, /ip, /status", async () => {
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

      const deps = {
        dbPath,
        alertsPath,
        watchlistPath,
        kiteSnapshotPath: snapshotPath,
        journalPath,
        asOfDate: "2026-12-14",
        fetchLtpFn: async () => ({ "SBIN.NS": 510, "ITC.NS": 425 }),
        verifyIpFn: async () => ({
          ok: false,
          status: "MISMATCH" as const,
          current_ip: "152.57.137.44",
          expected_ip: "49.200.31.58",
        }),
      };

      const logOut = await handleTelegramCommand("/logtrade BUY SBIN 5 500 480 550", deps);
      expect(logOut).toContain("Open Trade Logged");
      expect(logOut).toContain("SBIN.NS");

      const holdingsOut = await handleTelegramCommand("/holdings@agy_bot", deps);
      expect(holdingsOut).toContain("Open Swing Slots: <b>1/2</b>");
      expect(holdingsOut).toContain("SBIN.NS");
      expect(holdingsOut).toContain("+₹50.00");
      expect(holdingsOut).toContain("Available Cash: <b>₹3200.00</b>");
      expect(holdingsOut).toContain("ITC.NS");

      const watchOut = await handleTelegramCommand("/watch RELIANCE ABOVE 1340 1280 1510", deps);
      expect(watchOut).toContain("Alert Activated");
      const alertsOut = await handleTelegramCommand("/alerts", deps);
      expect(alertsOut).toContain("RELIANCE.NS");
      const unwatchOut = await handleTelegramCommand("/unwatch RELIANCE", deps);
      expect(unwatchOut).toContain("Deactivated <b>1</b>");

      const sizeOut = await handleTelegramCommand("/size TCS 2650 2580 2850", deps);
      expect(sizeOut).toContain("Position Rejected");

      const scanOut = await handleTelegramCommand("/scan", deps);
      expect(scanOut).toContain("Swing EOD Scan");

      const ipOut = await handleTelegramCommand("/ip", deps);
      expect(ipOut).toContain("MISMATCH");
      expect(ipOut).toContain("49.200.31.58");

      const statusOut = await handleTelegramCommand("/status", deps);
      expect(statusOut).toContain("Open Trades: 1/2");

      const closeOut = await handleTelegramCommand("/closetrade SBIN 550", deps);
      expect(closeOut).toContain("Trade Closed");
      expect(closeOut).toContain("+₹250.00");
      expect(closeOut).toContain("+2.50R");

      const helpOut = await handleTelegramCommand("/help", deps);
      expect(helpOut).toContain("/holdings");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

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
});
