import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DuckDBClient } from "../scripts/db.ts";
import {
  evaluateFlagMomentumCandles,
  evaluatePullbackCandles,
  evaluateRsi2ReversionCandles,
  evaluateVcpSqueezeCandles,
  type DailyCandle,
} from "../scripts/eod_scan.ts";
import { computeRsi } from "../scripts/utils/math.ts";
import { upsertOhlcvRows, type OhlcvRow } from "../scripts/ingest_eod.ts";
import { runBacktest } from "../.agents/skills/backtest-expert/scripts/backtest.ts";

function makeUptrendPullbackCandles(symbol: string, days = 65, base = 300): OhlcvRow[] {
  const rows: OhlcvRow[] = [];
  const start = new Date("2026-09-01T00:00:00Z");

  for (let i = 0; i < days; i++) {
    const d = new Date(start.getTime());
    d.setUTCDate(start.getUTCDate() + i);
    const date = d.toISOString().slice(0, 10);

    // Steady uptrend for first 60 bars, then a 3-bar pullback to ~20-DMA, then a green bounce
    let close: number;
    let open: number;
    let high: number;
    let low: number;
    let volume = 120_000;

    if (i < days - 5) {
      close = base + i * 1.4;
      open = close - 0.8;
      high = close + 1.2;
      low = close - 1.5;
    } else if (i === days - 5) {
      // Upswing peak well above 20-DMA
      close = base + (days - 5) * 1.4 + 12;
      open = close - 2;
      high = close + 2;
      low = close - 3;
    } else if (i >= days - 4 && i <= days - 2) {
      // Pullback touching 20-DMA (~base + (i - 10) * 1.4)
      const approxDma20 = base + (i - 10) * 1.4;
      close = approxDma20 + 0.5;
      open = close + 2.0;
      high = open + 1.0;
      low = approxDma20 - 1.0;
    } else {
      // Final day: green bounce closing above prevClose & 20-DMA
      const approxDma20 = base + (i - 10) * 1.4;
      open = approxDma20 - 0.5;
      close = approxDma20 + 6.0;
      high = close + 1.5;
      low = approxDma20 - 1.5;
      volume = 160_000;
    }

    rows.push({
      date,
      symbol,
      open: Math.round(open * 100) / 100,
      high: Math.round(high * 100) / 100,
      low: Math.round(low * 100) / 100,
      close: Math.round(close * 100) / 100,
      volume,
    });
  }
  return rows;
}

function makeDowntrendCandles(days = 65, startPrice = 500): DailyCandle[] {
  const rows: DailyCandle[] = [];
  const start = new Date("2026-09-01T00:00:00Z");
  for (let i = 0; i < days; i++) {
    const d = new Date(start.getTime());
    d.setUTCDate(start.getUTCDate() + i);
    const close = startPrice - i * 1.5;
    rows.push({
      date: d.toISOString().slice(0, 10),
      open: close + 1,
      high: close + 2,
      low: close - 2,
      close,
      volume: 150_000,
    });
  }
  return rows;
}

describe("pullback-in-uptrend evaluator & backtest comparison", () => {
  test("evaluatePullbackCandles approves uptrend bounce and rejects falling knife or red candle", () => {
    const rows = makeUptrendPullbackCandles("INFY.NS", 65, 300);
    const cand = evaluatePullbackCandles({
      symbol: "INFY.NS",
      candles: rows,
    });

    expect(cand).not.toBeNull();
    expect(cand!.symbol).toBe("INFY.NS");
    expect(cand!.risk_reward_ratio).toBeGreaterThanOrEqual(2.5);
    expect(cand!.max_risk_inr).toBeLessThanOrEqual(100);
    expect(cand!.qty).toBeGreaterThanOrEqual(1);

    // Turning the bounce candle red must fail bounce confirmation
    const redBounce = rows.map((r, idx) =>
      idx === rows.length - 1 ? { ...r, open: r.close + 3 } : r
    );
    expect(evaluatePullbackCandles({ symbol: "INFY.NS", candles: redBounce })).toBeNull();

    // Downtrending stock must be rejected
    expect(
      evaluatePullbackCandles({ symbol: "DOWN.NS", candles: makeDowntrendCandles(65, 500) })
    ).toBeNull();
  });

  test("runBacktest supports pullback strategy and fromDate/toDate windowing", () => {
    const tmp = mkdtempSync(join(tmpdir(), "agy-swing-strat-"));
    try {
      const dbPath = join(tmp, "test.duckdb");
      const db = new DuckDBClient(dbPath);
      db.initSchema();

      // Create two uptrend pullback series with follow-through bars hitting target after >= 3 days
      const baseRows = [
        ...makeUptrendPullbackCandles("INFY.NS", 65, 300),
        ...makeUptrendPullbackCandles("WIPRO.NS", 65, 250),
      ];
      const lastDate = baseRows[baseRows.length - 1].date;
      const baseDt = new Date(`${lastDate}T00:00:00Z`);
      for (let i = 1; i <= 6; i++) {
        const d = new Date(baseDt.getTime());
        d.setUTCDate(baseDt.getUTCDate() + i);
        const date = d.toISOString().slice(0, 10);
        baseRows.push(
          { date, symbol: "INFY.NS", open: 385, high: 430, low: 382, close: 425, volume: 180_000 },
          { date, symbol: "WIPRO.NS", open: 335, high: 380, low: 332, close: 375, volume: 180_000 }
        );
      }
      upsertOhlcvRows(db, baseRows);

      const res = runBacktest({
        db,
        strategy: "pullback",
        fromDate: lastDate,
        minBreadth20Pct: 40,
      });

      expect(res.total_trades).toBeGreaterThanOrEqual(1);
      expect(res.total_charges_inr).toBeGreaterThan(0);
      for (const t of res.trades) {
        expect(t.entry_date >= lastDate).toBe(true);
        if (t.exit_reason === "TARGET") {
          expect(t.days_held).toBeGreaterThanOrEqual(3);
        }
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("computeRsi and new evaluators: VCP Squeeze, RSI-2 Reversion, and Flag Momentum", () => {
    expect(computeRsi([10, 12, 14, 16, 18], 2)).toBe(100);
    expect(computeRsi([18, 16, 14, 12, 10], 2)).toBe(0);

    // 1. VCP Squeeze: wide swings early, then tight 10-day squeeze above 50-DMA, then volume breakout
    const vcp: DailyCandle[] = [];
    const start = new Date("2026-08-01T00:00:00Z");
    for (let i = 0; i < 65; i++) {
      const d = new Date(start.getTime());
      d.setUTCDate(start.getUTCDate() + i);
      const date = d.toISOString().slice(0, 10);
      if (i < 52) {
        const swing = i % 2 === 0 ? 8 : -8;
        const c = 300 + i * 1.1 + swing * 0.4;
        vcp.push({ date, open: c - 2, high: c + 9, low: c - 9, close: c, volume: 120_000 });
      } else if (i < 64) {
        const c = 358 + (i - 52) * 0.25;
        vcp.push({ date, open: c - 0.5, high: c + 2, low: c - 2, close: c, volume: 90_000 });
      } else {
        vcp.push({ date, open: 360, high: 369, low: 359, close: 367, volume: 220_000 });
      }
    }
    const vcpCand = evaluateVcpSqueezeCandles({ symbol: "VCP.NS", candles: vcp });
    expect(vcpCand).not.toBeNull();
    expect(vcpCand!.risk_reward_ratio).toBeGreaterThanOrEqual(2.5);
    expect(vcpCand!.max_risk_inr).toBeLessThanOrEqual(100);
    expect(
      evaluateVcpSqueezeCandles({ symbol: "DOWN.NS", candles: makeDowntrendCandles(65, 500) })
    ).toBeNull();

    // 2. RSI-2 Reversion: strong uptrend, sharp 3-day washout below 20-DMA, then green reversal
    const rsiRows: DailyCandle[] = [];
    for (let i = 0; i < 65; i++) {
      const d = new Date(start.getTime());
      d.setUTCDate(start.getUTCDate() + i);
      const date = d.toISOString().slice(0, 10);
      if (i < 61) {
        const c = 300 + i * 1.8;
        rsiRows.push({ date, open: c - 1, high: c + 1.5, low: c - 1.5, close: c, volume: 120_000 });
      } else if (i === 61) {
        rsiRows.push({ date, open: 410, high: 411, low: 399, close: 400, volume: 130_000 });
      } else if (i === 62) {
        rsiRows.push({ date, open: 400, high: 401, low: 391, close: 392, volume: 140_000 });
      } else if (i === 63) {
        rsiRows.push({ date, open: 392, high: 393, low: 384, close: 385, volume: 150_000 });
      } else {
        rsiRows.push({ date, open: 386, high: 394, low: 385, close: 392, volume: 165_000 });
      }
    }
    const rsiCand = evaluateRsi2ReversionCandles({ symbol: "RSI2.NS", candles: rsiRows });
    expect(rsiCand).not.toBeNull();
    expect(rsiCand!.risk_reward_ratio).toBeGreaterThanOrEqual(2.5);
    expect(rsiCand!.max_risk_inr).toBeLessThanOrEqual(100);
    expect(
      evaluateRsi2ReversionCandles({ symbol: "DOWN.NS", candles: makeDowntrendCandles(65, 500) })
    ).toBeNull();

    // 3. Flag Momentum: flat base, strong impulse pole (>=7%), tight low-vol 5d flag, volume breakout
    const flag: DailyCandle[] = [];
    for (let i = 0; i < 65; i++) {
      const d = new Date(start.getTime());
      d.setUTCDate(start.getUTCDate() + i);
      const date = d.toISOString().slice(0, 10);
      if (i < 48) {
        const c = 300 + i * 0.4;
        flag.push({ date, open: c - 0.5, high: c + 1.5, low: c - 1.5, close: c, volume: 110_000 });
      } else if (i < 59) {
        const c = 319 + (i - 48) * 3.5; // strong ~12% flagpole
        flag.push({ date, open: c - 2, high: c + 2, low: c - 2.5, close: c, volume: 180_000 });
      } else if (i < 64) {
        const c = 354 - (i - 59) * 0.6; // tight low-vol drift
        flag.push({ date, open: c + 0.5, high: c + 2.5, low: c - 1.5, close: c, volume: 85_000 });
      } else {
        flag.push({ date, open: 353, high: 363, low: 352, close: 361, volume: 220_000 });
      }
    }
    const flagCand = evaluateFlagMomentumCandles({ symbol: "FLAG.NS", candles: flag });
    expect(flagCand).not.toBeNull();
    expect(flagCand!.risk_reward_ratio).toBeGreaterThanOrEqual(2.5);
    expect(flagCand!.max_risk_inr).toBeLessThanOrEqual(100);
    expect(
      evaluateFlagMomentumCandles({ symbol: "DOWN.NS", candles: makeDowntrendCandles(65, 500) })
    ).toBeNull();
  });
});
