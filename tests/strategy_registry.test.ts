import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ScanCandidate } from "../scripts/eod_scan.ts";
import { runSandboxArenaEodCycle } from "../scripts/sandbox_arena.ts";
import {
  getEnabledStrategyPlugins,
  parseEnabledStrategies,
} from "../scripts/strategies/registry.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeCandidate(symbol: string, close: number): ScanCandidate {
  return {
    symbol,
    as_of_date: "2026-12-16",
    close,
    dma20: close * 0.96,
    dma50: close * 0.92,
    volume_ratio: 1.8,
    consolidation_range_pct: 5.0,
    prior_15d_high: close * 0.99,
    suggested_stop_loss: close * 0.95,
    suggested_target: close * 1.13,
    score: 85,
    qty: 4,
    position_value_inr: close * 4,
    max_risk_inr: 100,
    risk_reward_ratio: 2.6,
    ticket: "TEST",
  };
}

describe("strategy registry & ENABLED_STRATEGIES", () => {
  test("parseEnabledStrategies defaults to all 3 and supports unplugging tracks", () => {
    expect(Array.from(parseEnabledStrategies(""))).toEqual([
      "breakout",
      "pullback",
      "gemini_research",
    ]);
    expect(Array.from(parseEnabledStrategies("all"))).toEqual([
      "breakout",
      "pullback",
      "gemini_research",
    ]);
    expect(getEnabledStrategyPlugins("breakout,gemini_research").map((p) => p.id)).toEqual([
      "breakout",
      "gemini_research",
    ]);
    expect(getEnabledStrategyPlugins(["pullback"]).map((p) => p.id)).toEqual(["pullback"]);
  });

  test("runSandboxArenaEodCycle skips unplugged tracks while running enabled ones", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-strat-reg-"));
    tempDirs.push(dir);
    const arenaPath = join(dir, "arena.json");

    const res = await runSandboxArenaEodCycle({
      candlesBySymbol: new Map(),
      ltpMap: { "SBIN.NS": 500, "TATASTEEL.NS": 150 },
      breadth: {
        regime: "RISK_ON",
        pct_above_20dma: 70,
        pct_above_50dma: 65,
        as_of_date: "2026-12-16",
      },
      breakoutCandidates: [makeCandidate("SBIN.NS", 500)],
      pullbackCandidates: [makeCandidate("TATASTEEL.NS", 150)],
      arenaPath,
      skipAi: true,
      enabledStrategies: ["breakout"],
    });

    expect(res.opened_today.breakout).toBe(1);
    expect(res.opened_today.pullback).toBe(0);
    expect(res.opened_today.gemini_research).toBe(0);
    expect(res.arena.tracks.breakout.portfolio.open_positions).toHaveLength(1);
    expect(res.arena.tracks.pullback.portfolio.open_positions).toHaveLength(0);
  });
});
