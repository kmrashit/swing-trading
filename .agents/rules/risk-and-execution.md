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
4. **IP-Gated & Confirmation-First Execution Boundary:**
   - Before placing, modifying, or cancelling any order or GTT via Zerodha Kite MCP (`kite`), ALWAYS run `bun run scripts/check_ip.ts --strict` against `ALLOWED_STATIC_IP` (`49.200.31.58`).
   - **If Static IP mismatches (or check fails):** Do NOT call Kite MCP order/GTT mutation tools. Send a concise Telegram brief (`bun run scripts/notify.ts`) specifying **BUY** or **SELL / STOP**, symbol, qty, price, stop-loss, target, and max risk so the user can handle it from their phone.
   - **If Static IP matches (`49.200.31.58`):** Present the **CNC Order & GTT Ticket** and wait for explicit user confirmation before placing any order or GTT via Kite MCP. Never claim an order or GTT was placed unless confirmed directly in live Kite orders/holdings.
5. **Static IP Guard:** Never bypass `scripts/check_ip.ts --strict` when executing orders; mismatch must always route to Telegram phone-action alert instead of execution.
