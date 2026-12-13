import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { normalizeNseSymbol } from "../scripts/common.ts";
import { DuckDBClient } from "../scripts/db.ts";
import { runEodScan } from "../scripts/eod_scan.ts";
import { countTradingDaysHeld, evaluateHoldGuard } from "../scripts/hold_guard.ts";
import { loadWatchlist, upsertOhlcvRows, type OhlcvRow } from "../scripts/ingest_eod.ts";
import { loadAlerts, syncEodWatchAlerts, upsertAlert } from "../scripts/manage_alerts.ts";
import { sendTelegramMessage } from "../scripts/notify.ts";
import { calculatePositionSize, countOpenPositions, formatCncTicket } from "../scripts/sizing.ts";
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
});
