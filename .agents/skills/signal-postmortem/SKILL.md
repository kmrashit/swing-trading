---
name: signal-postmortem
description: >-
  Structured post-mortem workflow for reviewing closed CNC swing trades in
  trade_log, measuring realized R-multiple, checking risk-rule and min-hold
  adherence, and persisting lessons into memory/journal.yaml.
---

# Signal Postmortem

Use this skill whenever a swing trade closes (hit target, stopped out, or time-stopped after 15 trading days).

## Review Procedure
1. Query closed trades from `data/swing_market.duckdb`:
   ```bash
   duckdb data/swing_market.duckdb -json -c "SELECT * FROM trade_log WHERE UPPER(status) IN ('CLOSED', 'EXITED') ORDER BY updated_at DESC LIMIT 10;"
   ```
2. Recall the original entry thesis and past pattern outcomes in `memory/journal.yaml`:
   ```bash
   bun run .agents/skills/trader-memory-core/scripts/journal.ts list --symbol <SYMBOL> --limit 10
   ```
3. Compute and evaluate:
   - **Planned Risk (1R):** `(entry_price - stop_loss) * qty` (must be `<= ₹100`).
   - **Realized P&L & R-Multiple:** `(exit_price - entry_price) * qty` divided by `1R`.
   - **Holding Duration:** Confirm 3–15 trading day swing adherence (or note if hard stop-loss triggered early).
   - **Execution Audit:** Slippage vs. plan, GTT adherence, and market breadth regime.
4. Record the post-mortem lesson via `trader-memory-core`:
   ```bash
   bun run .agents/skills/trader-memory-core/scripts/journal.ts add \
     --symbol <SYMBOL> \
     --event POSTMORTEM \
     --decision <WIN|LOSS|BREAKEVEN> \
     --summary "<R-multiple, root cause, and actionable rule>" \
     --tags "postmortem,breakout"
   ```
