---
name: market-breadth-analyzer
description: >-
  Computes NSE watchlist market breadth from data/swing_market.duckdb (% above
  20-DMA, % above 50-DMA, advancers/decliners) to gauge whether swing
  conditions are RISK_ON, NEUTRAL, or DEFENSIVE.
---

# Market Breadth Analyzer

Run [breadth.ts](./scripts/breadth.ts) before taking new breakout entries or during End-of-Day scans.

```bash
bun run .agents/skills/market-breadth-analyzer/scripts/breadth.ts
```

## Regime Interpretation
- **RISK_ON (`>= 60%` above 20-DMA and 50-DMA):** Full 2-position capacity allowed (₹2,500 each, ₹100 max risk).
- **NEUTRAL (`40%–59%` above 20-DMA):** Be selective; prefer highest relative-volume breakouts only.
- **DEFENSIVE (`< 40%` above 20-DMA):** Avoid fresh breakout longs; prioritize tightening GTT stops on open positions.
