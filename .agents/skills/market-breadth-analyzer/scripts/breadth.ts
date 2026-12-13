import { parseArgs } from "node:util";
import { DEFAULT_DB_PATH } from "../../../../scripts/common.ts";
import { DuckDBClient, loadCandlesBySymbol } from "../../../../scripts/db.ts";

export interface MarketBreadthResult {
  as_of_date: string | null;
  symbols_evaluated: number;
  above_20dma: number;
  pct_above_20dma: number;
  symbols_with_50dma: number;
  above_50dma: number;
  pct_above_50dma: number;
  advancers: number;
  decliners: number;
  regime: "NO_DATA" | "RISK_ON" | "NEUTRAL" | "DEFENSIVE";
}

const round2 = (n: number): number => Math.round(n * 100) / 100;
const mean = (arr: number[]): number => arr.reduce((a, b) => a + b, 0) / arr.length;

export function computeMarketBreadth(db: DuckDBClient): MarketBreadthResult {
  const bySymbol = loadCandlesBySymbol(db);

  let evaluated = 0;
  let above20 = 0;
  let above50 = 0;
  let evaluated50 = 0;
  let advancers = 0;
  let decliners = 0;
  let latestDate: string | null = null;

  for (const candles of bySymbol.values()) {
    if (candles.length < 20) continue;

    evaluated += 1;
    const closes = candles.map((c) => Number(c.close));
    const latestClose = closes[closes.length - 1];
    const prevClose = closes[closes.length - 2];
    const candDate = String(candles[candles.length - 1].date);
    if (latestDate === null || candDate > latestDate) {
      latestDate = candDate;
    }

    if (latestClose > prevClose) advancers += 1;
    else if (latestClose < prevClose) decliners += 1;

    const dma20 = mean(closes.slice(-20));
    if (latestClose > dma20) above20 += 1;

    if (closes.length >= 50) {
      evaluated50 += 1;
      const dma50 = mean(closes.slice(-50));
      if (latestClose > dma50) above50 += 1;
    }
  }

  const pct20 = evaluated ? round2((above20 / evaluated) * 100) : 0;
  const pct50 = evaluated50 ? round2((above50 / evaluated50) * 100) : 0;

  let regime: MarketBreadthResult["regime"] = "NO_DATA";
  if (evaluated > 0) {
    if (pct20 >= 60 && (evaluated50 === 0 || pct50 >= 55)) {
      regime = "RISK_ON";
    } else if (pct20 >= 40) {
      regime = "NEUTRAL";
    } else {
      regime = "DEFENSIVE";
    }
  }

  return {
    as_of_date: latestDate,
    symbols_evaluated: evaluated,
    above_20dma: above20,
    pct_above_20dma: pct20,
    symbols_with_50dma: evaluated50,
    above_50dma: above50,
    pct_above_50dma: pct50,
    advancers,
    decliners,
    regime,
  };
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: { db: { type: "string", default: DEFAULT_DB_PATH } },
  });
  console.log(JSON.stringify(computeMarketBreadth(new DuckDBClient(values.db)), null, 2));
}
