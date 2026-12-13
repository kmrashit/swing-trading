---
trigger: always_on
---

# `agy-swing` Hard Risk & Execution Boundaries

1. **Cash Equity (`CNC`) Only:** Only recommend liquid NSE Large/Mid-Cap stocks (`NIFTY 100` / `NIFTY 200`, `.NS` suffix in DuckDB). Never suggest F&O, options, futures, or intraday `MIS` leverage.
2. **Hard Capital & Risk Caps:**
   - Total trading capital: ₹5,000 INR.
   - Max risk per trade: ₹100 (2% of ₹5,000).
   - Max concurrent open swing positions: 2 (target ~₹2,500 allocation each).
   - Minimum Risk-to-Reward ratio: `1 : 2.5`.
   - Always run `.agents/skills/position-sizer/scripts/size_position.ts` before outputting any recommended share quantity.
3. **Minimum Hold Guard (`3–15` Trading Days):** Never recommend selling an open CNC position held fewer than 3 trading days unless its hard stop-loss (`<= stop_loss`) is breached.
4. **Read-Only Execution Boundary:** Treat Zerodha Kite MCP (`kite`) as read-only. Never claim an order or GTT was placed unless confirmed directly in live Kite holdings/orders. Always provide a copy-ready **CNC Order & GTT Ticket**.
5. **Static IP Guard:** Do not proceed with order-related recommendations or watcher triggers if `scripts/check_ip.ts` fails against `ALLOWED_STATIC_IP`.
