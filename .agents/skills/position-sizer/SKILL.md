---
name: position-sizer
description: >-
  Calculates exact NSE CNC share quantities and copy-ready Order & GTT tickets
  enforcing ₹5,000 capital, ₹100 max risk per trade, max 2 concurrent open
  positions, and minimum 1:2.5 Risk-to-Reward. Always invoke before recommending
  any share quantity.
---

# Position Sizer

Use this skill before recommending any share quantity or CNC order ticket.

## Hard Constraints
- Total trading capital: ₹5,000 INR (`CNC` delivery only, `.NS` equities).
- Max loss per trade: ₹100 (2% of ₹5,000).
- Max concurrent open positions: 2 (~₹2,500 target allocation per trade).
- Minimum Risk-to-Reward ratio: `1 : 2.5`.

## Usage
Run [size_position.ts](./scripts/size_position.ts):

```bash
bun run .agents/skills/position-sizer/scripts/size_position.ts \
  --symbol RELIANCE.NS \
  --entry 1340 \
  --stop-loss 1315 \
  --target 1405
```

Optional flags:
- `--cash 2500` (available cash margin from Kite MCP)
- `--open-positions 1` (override open-position count from `trade_log`)
- `--db data/swing_market.duckdb`

## Validation
Confirm `"approved": true`, `"max_risk_inr" <= 100`, `"position_value_inr" <= 2500`, and `"risk_reward_ratio" >= 2.5` in the JSON output before presenting the **CNC Order & GTT Ticket**.
