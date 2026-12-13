---
name: backtest-expert
description: >-
  Runs deterministic CNC swing-strategy backtests against daily_ohlcv in
  data/swing_market.duckdb while enforcing ₹5,000 capital, ₹100 max risk per
  trade, max 2 concurrent positions, 1:2.5 minimum R:R, and 3-15 day holding
  limits (including the minimum hold guard).
---

# Backtest Expert

Validate swing breakout parameters on historical `daily_ohlcv` data before changing scanner thresholds.

## Usage
Run [backtest.ts](./scripts/backtest.ts):

```bash
bun run .agents/skills/backtest-expert/scripts/backtest.ts
```

Optional flags:
- `--max-hold 15` (trading-day time stop)
- `--min-hold 3` (minimum holding window before taking target exits)
- `--min-vol-ratio 1.25` (volume expansion multiplier vs. 20-day average)
- `--db data/swing_market.duckdb`
