import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  evaluateHoldingsSellOrHoldWithAi,
  followUpTenStocksWithNews,
  requestGeminiTenStockShortlist,
} from "../scripts/ai_analyst.ts";
import {
  evaluatePullbackCandles,
  evaluateSymbolCandles,
  type DailyCandle,
} from "../scripts/eod_scan.ts";
import {
  loadSandboxArena,
  runArenaBreakoutIntradayCycle,
  runSandboxArenaEodCycle,
} from "../scripts/sandbox_arena.ts";
import { handleTelegramCommand } from "../scripts/telegram_bot.ts";

function makeBreakoutCandles(days = 55, base = 300): DailyCandle[] {
  const rows: DailyCandle[] = [];
  const start = new Date("2026-10-01T00:00:00Z");
  for (let i = 0; i < days; i++) {
    const d = new Date(start.getTime());
    d.setUTCDate(start.getUTCDate() + i);
    const date = d.toISOString().slice(0, 10);
    if (i < days - 15) {
      const close = base + i * 1.1;
      rows.push({ date, open: close - 1, high: close + 1.5, low: close - 1.5, close, volume: 100_000 });
    } else if (i < days - 1) {
      const flat = base + (days - 15) * 1.1;
      rows.push({ date, open: flat - 0.5, high: flat + 2, low: flat - 2, close: flat + 0.5, volume: 90_000 });
    } else {
      const prevFlat = base + (days - 15) * 1.1;
      rows.push({
        date,
        open: prevFlat + 1,
        high: prevFlat + 11,
        low: prevFlat,
        close: prevFlat + 9,
        volume: 220_000,
      });
    }
  }
  return rows;
}

function makePullbackCandles(days = 65, base = 250): DailyCandle[] {
  const rows: DailyCandle[] = [];
  const start = new Date("2026-09-20T00:00:00Z");
  for (let i = 0; i < days; i++) {
    const d = new Date(start.getTime());
    d.setUTCDate(start.getUTCDate() + i);
    const date = d.toISOString().slice(0, 10);
    if (i < days - 5) {
      const close = base + i * 1.4;
      rows.push({ date, open: close - 0.8, high: close + 1.2, low: close - 1.5, close, volume: 120_000 });
    } else if (i === days - 5) {
      const close = base + (days - 5) * 1.4 + 12;
      rows.push({ date, open: close - 2, high: close + 2, low: close - 3, close, volume: 120_000 });
    } else if (i >= days - 4 && i <= days - 2) {
      const approxDma20 = base + (i - 10) * 1.4;
      rows.push({
        date,
        open: approxDma20 + 2.5,
        high: approxDma20 + 3.5,
        low: approxDma20 - 1.0,
        close: approxDma20 + 0.5,
        volume: 110_000,
      });
    } else {
      const approxDma20 = base + (i - 10) * 1.4;
      rows.push({
        date,
        open: approxDma20 - 0.5,
        high: approxDma20 + 7.5,
        low: approxDma20 - 1.5,
        close: approxDma20 + 6.0,
        volume: 170_000,
      });
    }
  }
  return rows;
}

describe("Gemini 10-stock research, sell/hold advisor & 3-metric Sandbox Arena", () => {
  test("shortlist filters to eligible affordable stocks, follow-up fetches news & enforces sizing caps", async () => {
    const candlesBySymbol = new Map<string, DailyCandle[]>();
    const symbols = [
      "SBIN.NS",
      "INFY.NS",
      "WIPRO.NS",
      "AXISBANK.NS",
      "HDFCBANK.NS",
      "ICICIBANK.NS",
      "NTPC.NS",
      "POWERGRID.NS",
      "COALINDIA.NS",
      "ITC.NS",
      "EXPENSIVE.NS",
    ];

    for (const sym of symbols) {
      const base = sym === "EXPENSIVE.NS" ? 3200 : 350;
      candlesBySymbol.set(sym, makeBreakoutCandles(55, base));
    }

    const shortlistRes = await requestGeminiTenStockShortlist({
      candlesBySymbol,
      breadth: {
        regime: "RISK_ON",
        pct_above_20dma: 68,
        pct_above_50dma: 62,
        as_of_date: "2026-12-01",
      },
      openSymbols: [],
      geminiFn: async () => ({
        ok: true,
        latency_ms: 120,
        model: "gemini-3.5-flash-lite",
        text: JSON.stringify({
          shortlist: [
            { symbol: "SBIN", reason: "Strong PSU momentum" },
            { symbol: "INFY.NS", reason: "IT leadership" },
            { symbol: "EXPENSIVE.NS", reason: "Should be filtered >2500 cap" },
            { symbol: "FAKEUNKNOWN.NS", reason: "Should be filtered" },
            { symbol: "WIPRO.NS", reason: "Tight base" },
            { symbol: "AXISBANK.NS", reason: "Private bank breakout" },
            { symbol: "HDFCBANK.NS", reason: "Volume pickup" },
            { symbol: "ICICIBANK.NS", reason: "Steady uptrend" },
            { symbol: "NTPC.NS", reason: "Power breakout" },
            { symbol: "POWERGRID.NS", reason: "Utility strength" },
            { symbol: "COALINDIA.NS", reason: "Dividend + momentum" },
            { symbol: "ITC.NS", reason: "FMCG defensive growth" },
          ],
        }),
      }),
    });

    expect(shortlistRes.used_ai).toBe(true);
    expect(shortlistRes.shortlist).toHaveLength(10);
    expect(shortlistRes.shortlist.some((s) => s.symbol === "EXPENSIVE.NS")).toBe(false);
    expect(shortlistRes.shortlist.some((s) => s.symbol === "FAKEUNKNOWN.NS")).toBe(false);

    const followRes = await followUpTenStocksWithNews({
      shortlist: shortlistRes.shortlist,
      candlesBySymbol,
      breadth: {
        regime: "RISK_ON",
        pct_above_20dma: 68,
        pct_above_50dma: 62,
        as_of_date: "2026-12-01",
      },
      openSymbols: [],
      availableCashInr: 5000,
      fetchNewsFn: async (sym) => [`${sym} wins major order`, `${sym} Q3 guidance upbeat`],
      geminiFn: async () => ({
        ok: true,
        latency_ms: 180,
        model: "gemini-3.5-flash-lite",
        text: JSON.stringify(
          shortlistRes.shortlist.map((s, idx) => ({
            symbol: s.symbol,
            rank: idx + 1,
            decision: idx === 0 ? "BUY" : idx < 4 ? "WATCH" : "SKIP",
            confidence: idx === 0 ? 9 : 6,
            news_summary: "Order win and strong guidance.",
            why_buy: idx === 0 ? "Clean trend with positive order catalyst." : "Wait for confirmation.",
            risk_flags: [],
          }))
        ),
      }),
    });

    expect(followRes.used_ai).toBe(true);
    expect(followRes.evaluations[0].symbol).toBe("SBIN.NS");
    expect(followRes.evaluations[0].decision).toBe("BUY");
    expect(followRes.evaluations[0].headlines).toHaveLength(2);
    expect(followRes.evaluations[0].sizing_approved).toBe(true);
    expect(followRes.evaluations[0].gross_rr).toBeGreaterThanOrEqual(2.5);
  });

  test("3-Metric Sandbox Arena runs Breakout, Pullback, and Gemini 10+News+Sell/Hold with hold_guard", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "agy-arena-test-"));
    try {
      const arenaPath = join(tmp, "sandbox_arena.json");
      const candlesBySymbol = new Map<string, DailyCandle[]>();
      const boCandles = makeBreakoutCandles(55, 340);
      const pbCandles = makePullbackCandles(65, 250);
      const gmCandles = makeBreakoutCandles(55, 310);

      candlesBySymbol.set("TATASTEEL.NS", boCandles);
      candlesBySymbol.set("WIPRO.NS", pbCandles);
      candlesBySymbol.set("SBIN.NS", gmCandles);

      const boCand = evaluateSymbolCandles({ symbol: "TATASTEEL.NS", candles: boCandles });
      const pbCand = evaluatePullbackCandles({ symbol: "WIPRO.NS", candles: pbCandles });
      expect(boCand).not.toBeNull();
      expect(pbCand).not.toBeNull();

      const ltpDay1: Record<string, number> = {
        "TATASTEEL.NS": boCand!.close,
        "WIPRO.NS": pbCand!.close,
        "SBIN.NS": gmCandles[gmCandles.length - 1].close,
      };

      const fakeGeminiDay1 = async (opts: { prompt: string }) => {
        if (opts.prompt.includes("select a shortlist of EXACTLY 10")) {
          return {
            ok: true,
            latency_ms: 80,
            model: "gemini-3.5-flash-lite",
            text: JSON.stringify({
              shortlist: [{ symbol: "SBIN.NS", reason: "Clean breakout + momentum" }],
            }),
          };
        }
        return {
          ok: true,
          latency_ms: 90,
          model: "gemini-3.5-flash-lite",
          text: JSON.stringify([
            {
              symbol: "SBIN.NS",
              rank: 1,
              decision: "BUY",
              confidence: 9,
              news_summary: "Strong credit growth headlines.",
              why_buy: "Momentum breakout backed by sector tailwind.",
              risk_flags: [],
            },
          ]),
        };
      };

      // Day 1: All 3 tracks open 1 position
      const day1 = await runSandboxArenaEodCycle({
        candlesBySymbol,
        ltpMap: ltpDay1,
        breadth: {
          regime: "RISK_ON",
          pct_above_20dma: 65,
          pct_above_50dma: 58,
          as_of_date: "2026-12-01",
        },
        breakoutCandidates: [boCand!],
        pullbackCandidates: [pbCand!],
        arenaPath,
        fetchNewsFn: async () => ["PSU banks rally on strong credit demand"],
        geminiFn: fakeGeminiDay1 as never,
      });

      expect(day1.opened_today.breakout).toBe(1);
      expect(day1.opened_today.pullback).toBe(1);
      expect(day1.opened_today.gemini_research).toBe(1);

      // Day 2 (< 3 trading days held): Gemini advisor must NOT sell before 3 trading days
      let sellAdvisorCalledOnDay2 = false;
      const day2 = await runSandboxArenaEodCycle({
        candlesBySymbol,
        ltpMap: {
          "TATASTEEL.NS": boCand!.close + 4,
          "WIPRO.NS": pbCand!.close + 5,
          "SBIN.NS": ltpDay1["SBIN.NS"] + 6,
        },
        breadth: {
          regime: "NEUTRAL",
          pct_above_20dma: 50,
          pct_above_50dma: 48,
          as_of_date: "2026-12-02",
        },
        breakoutCandidates: [],
        pullbackCandidates: [],
        arenaPath,
        fetchNewsFn: async () => [],
        geminiFn: (async (opts: { prompt: string }) => {
          if (opts.prompt.includes("open holdings")) {
            sellAdvisorCalledOnDay2 = true;
          }
          return { ok: false, text: "", latency_ms: 10, model: "gemini-3.5-flash-lite" };
        }) as never,
      });
      expect(sellAdvisorCalledOnDay2).toBe(false);
      expect(day2.closed_today.gemini_research).toBe(0);

      // Day 6 (5 trading days later >= 3d min-hold): Gemini sees weakening market trend & recommends SELL
      const sbinProfitPx = ltpDay1["SBIN.NS"] + 16;
      const day6 = await runSandboxArenaEodCycle({
        candlesBySymbol,
        ltpMap: {
          "TATASTEEL.NS": boCand!.close + 3,
          "WIPRO.NS": pbCand!.close + 4,
          "SBIN.NS": sbinProfitPx,
        },
        breadth: {
          regime: "DEFENSIVE",
          pct_above_20dma: 28,
          pct_above_50dma: 34,
          as_of_date: "2026-12-08",
        },
        breakoutCandidates: [],
        pullbackCandidates: [],
        arenaPath,
        fetchNewsFn: async () => ["Market breadth weakens amid global caution"],
        geminiFn: (async (opts: { prompt: string }) => {
          if (opts.prompt.includes("open holding")) {
            return {
              ok: true,
              latency_ms: 85,
              model: "gemini-3.5-flash-lite",
              text: JSON.stringify([
                {
                  symbol: "SBIN.NS",
                  decision: "SELL",
                  confidence: 8,
                  trend_assessment: "Market flipped DEFENSIVE (<20DMA 28%).",
                  rationale: "Lock gains while breadth weakens below 30%.",
                },
              ]),
            };
          }
          return { ok: false, text: "", latency_ms: 10, model: "gemini-3.5-flash-lite" };
        }) as never,
      });

      expect(day6.closed_today.gemini_research).toBe(1);
      const saved = loadSandboxArena(arenaPath);
      expect(saved.tracks.gemini_research.portfolio.closed_trades).toHaveLength(1);
      expect(saved.tracks.gemini_research.portfolio.closed_trades[0].exit_reason).toBe(
        "AI_SELL_TREND"
      );
      expect(day6.summary.gemini_reliability.ai_sell_exits).toBe(1);
      expect(day6.summary.gemini_reliability.ai_sell_calls).toBe(1);
      expect(day6.summary.gemini_reliability.shortlist_runs).toBe(1);

      const tgReply = await handleTelegramCommand("/arena", {
        arenaPath,
        asOfDate: "2026-12-08",
        fetchLtpFn: async () => ({
          "TATASTEEL.NS": boCand!.close + 3,
          "WIPRO.NS": pbCand!.close + 4,
          "SBIN.NS": sbinProfitPx,
        }),
      });
      expect(tgReply).toContain("3-Metric Sandbox Arena");
      expect(tgReply).toContain("1. Breakout+AI+Intra");
      expect(tgReply).toContain("2. Pullback");
      expect(tgReply).toContain("3. Gemini 10+News+AI");
      expect(tgReply).toContain("Gemini Reliability Scorecard");
      expect(tgReply).toContain("SBIN.NS");

      // /arenatrades displays open positions and closed AI_SELL_TREND history
      const tradesReply = await handleTelegramCommand("/arenatrades", {
        arenaPath,
        asOfDate: "2026-12-08",
        fetchLtpFn: async () => ({
          "TATASTEEL.NS": boCand!.close + 3,
          "WIPRO.NS": pbCand!.close + 4,
        }),
      });
      expect(tradesReply).toContain("Arena Open &amp; Closed Trades");
      expect(tradesReply).toContain("TATASTEEL.NS");
      expect(tradesReply).toContain("WIPRO.NS");
      expect(tradesReply).toContain("AI_SELL_TREND");

      // Intraday watcher cycle opens slot #2 on Track 1 (Breakout+AI+Intra)
      const intraRes = runArenaBreakoutIntradayCycle({
        arenaPath,
        asOfDate: "2026-12-08",
        ltpMap: {
          "TATASTEEL.NS": boCand!.close + 3,
          "INFY.NS": 400,
        },
        entries: [
          {
            symbol: "INFY.NS",
            entryPrice: 400,
            stopLoss: 380,
            target: 455,
            notes: "AI_WATCH intraday breakout",
          },
        ],
      });
      expect(intraRes.opened_positions).toHaveLength(1);
      expect(intraRes.opened_positions[0].symbol).toBe("INFY.NS");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
