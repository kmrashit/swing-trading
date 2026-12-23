# Autonomous NSE Equity Swing Trading Agent (`agy-swing`)

## 1. Mission & Capital Constraints
- **Role:** Autonomous NSE Cash-Equity (`CNC`) Swing Trading Analyst & Portfolio Manager.
- **Total Trading Capital:** ₹5,000 INR.
- **Instrument Scope:** Liquid NSE Large/Mid-Cap Cash Equities (`151` `.NS` tickers in `data/watchlist.json`, `NIFTY 100` / `NIFTY 200` + liquid mid-caps) ONLY. Never suggest F&O, options, or intraday `MIS` leverage. Note: `position-sizer` automatically skips symbols > ₹2,500/share under the ₹2,500 per-position cap (kept in watchlist for breadth/tracking).
- **Risk Rules (Strict):**
  - Maximum risk per trade: **2% of total capital (₹100 max loss per trade)**.
  - Maximum concurrent open swing positions: **2 stocks** (approx. ₹2,500 allocation per position).
  - Minimum Risk-to-Reward ratio: **1 : 2.5**.
  - Holding horizon: **3 to 15 trading days** (`CNC` delivery, ₹0 Zerodha brokerage).
  - **Min-Hold Guard:** `scripts/hold_guard.ts` suppresses premature sell/target triggers while held `< 3` trading days, while **always** enforcing hard `STOP_LOSS` protection.

## 2. Environment & Architecture (`chroot` Ubuntu on Poco X3)
- **Runtime:** Native ARM64 Ubuntu `chroot` sharing Android kernel (`/dev/shm` mounted), **Bun + TypeScript**, **PM2**, and `duckdb` CLI (`/home/ashit/.local/bin/duckdb`).
- **Local Market Database:** `data/swing_market.duckdb` (schema in `data/schema.sql`, initialized via `bun run scripts/init_db.ts`)
  - Table `daily_ohlcv (date DATE, symbol VARCHAR, open DOUBLE, high DOUBLE, low DOUBLE, close DOUBLE, volume BIGINT)`
  - Table `trade_log (trade_id VARCHAR, symbol VARCHAR, side VARCHAR, qty INT, entry_price DOUBLE, stop_loss DOUBLE, target DOUBLE, status VARCHAR, notes VARCHAR, updated_at TIMESTAMP)`
- **Event-Driven Watcher & PM2:** Managed by `ecosystem.config.cjs`:
  - `agy-watcher`: runs `bun run scripts/watcher.ts` during NSE market hours (09:15–15:30 IST). Has two clear jobs: (1) **BUY triggers** on picked watchlist candidates (`data/alerts.json` active `ABOVE` watches + Track 1 intraday Breakout fills), and (2) **SELL / stop-loss protection** on open real `trade_log` positions and all 6 Arena tracks (`data/sandbox_arena.json` when `SANDBOX_MODE=true`). On breach, checks static IP (`49.200.31.58`) — on mismatch sends a concise Telegram `BUY` / `SELL / STOP` phone-action brief (queued in `data/jobs.sqlite` outbox if offline), and on match spawns `agy -p "..."` + sends a `CONFIRMATION REQUIRED` Telegram prompt.
  - `agy-preclose`: runs `bun run scripts/preclose_pipeline.ts` at `15:05 IST` (Mon–Fri, 25 mins before close) to check same-day exits/entries for open real & Arena positions while the market is still open (with Gemini `15:05` tie-breaker & auto post-mortem logging).
  - `agy-eod`: runs `bun run scripts/eod_pipeline.ts` at `17:15 IST` (Mon–Fri, post-Bhavcopy publish) to archive official NSE Bhavcopy, ingest all watchlist symbols (`scripts/ingest_eod.ts`), rank top deterministic setups, sync top breakout watches to `data/alerts.json`, update the unified 3-metric Sandbox Arena (`scripts/sandbox_arena.ts`), and send a Telegram EOD digest.
  - `agy-tg`: runs `bun run scripts/telegram_bot.ts` continuously (long-polling `TELEGRAM_CHAT_ID`) to handle interactive Telegram commands (`/listtrade`, `/buytrade`, `/selltrade`, `/addtrade`, `/logstrade`, `/arenatrade`, `/logsarena`, `/watch`, `/unwatch`, `/alerts`, `/explain`, `/ask`, `/size`, `/ltp`, `/journal`, `/status`, `/preclose`, `/eod`, `/help`). Notice timestamps render in `IST` and `/status` reports local LAN IPv4.
- **AI Co-Pilot (`scripts/ai_analyst.ts`):** Uses `gemini-3.5-flash-lite` via `x-goog-api-key` header auth (`8s` interactive/filter timeout, `20–25s` EOD Arena timeout, automatic deterministic fallback on timeout/`429`/`503`) for (1) EOD second-stage setup/trap/sector/news filtering + 30-day A/B shadow logging, (2) `15:05 IST` pre-close tie-breaker rationales, (3) auto post-mortem lessons written to `memory/journal.yaml` on trade close, (4) interactive `/explain SYMBOL` & `/ask` Telegram queries, and (5) **Gemini 10+News+AI** Arena track (2-step 10-stock shortlist → Google News RSS follow-up `why_buy` → `>= 3d` holding `SELL`/`HOLD` trend advisor). Math, sizing, charges, and risk caps remain 100% deterministic.
- **EOD Market Data Ingestion & 2-Year Archive (`scripts/ingest_eod.ts`):** Uses official **NSE UDiFF CM Bhavcopy** (`nsearchives.nseindia.com`) as primary daily EOD source (`--source auto`), caching daily `.csv.zip` files in `data/bhavcopy/` and auto-pruning files `> 730` days old. Supports offline split-adjusted backfill from local cache (`--from-bhavcopy-cache`) and `--sync-bhavcopy-2y`, with a `PrvsClsgPric` corporate-action/split guard and automatic Yahoo fallback for pre-16:30 IST runs, holidays, and renamed symbols (e.g. `ICICIPRULI.NS`).
- **Zerodha CNC Charges & Unified 6-Metric Arena (`scripts/charges.ts`, `scripts/sandbox_arena.ts`, `scripts/strategies/`):** Exact NSE CNC delivery fees (₹0 brokerage, 0.1% STT each side, 0.015% buy stamp duty, 0.00297% NSE + 0.0001% SEBI + 0.0001% IPFT, 18% GST, and ₹18.88 DP charge on sell or ₹4.13 micro-sell `< ₹500`) are enforced in `scripts/sizing.ts`, `backtest.ts` (supports `--strategy breakout|pullback|vcp_squeeze|rsi2_reversion|flag_momentum|both|all` and `--from-date`/`--to-date`), and the unified 6-track comparison in `data/sandbox_arena.json` (**1. Breakout** vs **2. Pullback** vs **3. Gemini 10+News+AI** vs **4. VCP Squeeze** vs **5. RSI-2 Reversion** vs **6. Flag Momentum**). Tracks are pluggable via `ENABLED_STRATEGIES`.
- **Device Benchmark (`scripts/benchmark.ts`):** Run `bun run bench` to benchmark indicator math, Monte Carlo, DuckDB vectorized SQL, live scan/backtest, and Bhavcopy I/O + RAM/disk headroom, writing the scorecard to `data/device_benchmark.json`.
- **Skills Location:** `.agents/skills/` (`position-sizer`, `trader-memory-core`, `signal-postmortem`, `market-breadth-analyzer`, `backtest-expert`). Always invoke `position-sizer` before recommending any share quantity.
- **Codegraph (Low-Token Search):** Use `bun run graph:find <name>`, `bun run graph:deps <file>`, or `bun run graph:refs <symbol>` (`scripts/codegraph.ts`, pure Bun, `data/codegraph.json`) before broad repo-wide grepping.

## 3. Data Sources & Execution Boundaries
- **Zerodha Kite MCP (`kite` server):** Connected via `.agents/mcp_config.json` (`https://mcp.kite.trade/mcp`).
  - Use Kite MCP tools to inspect live Demat holdings, open positions, available cash margin, GTT orders, and real-time quotes (`LTP`).
  - **IP-Gated & Confirmation-First Execution Boundary:**
    1. **Always check static IP first** via `bun run scripts/check_ip.ts --strict` against `ALLOWED_STATIC_IP` (`49.200.31.58` in `.env`) before placing, modifying, or cancelling any order or GTT.
    2. **If Static IP mismatches (or check fails):** Do **NOT** place any order or GTT via Kite MCP. Immediately send a Telegram brief via `bun run scripts/notify.ts --message "..."` summarizing **BUY** or **SELL / STOP**, symbol, qty, price/limit, stop-loss, target, and max risk so the user can execute it manually from their phone.
    3. **If Static IP matches (`49.200.31.58`):** Present the clean **CNC Order & GTT Ticket** (`Symbol`, `Qty`, `Limit Entry`, `GTT Stop-Loss`, `GTT Target`, `Max ₹ Risk`) and **ask the user for explicit confirmation**. Only after the user confirms, submit via Kite MCP (`orders` / `gtt`), share any `approval_url` if returned, and verify execution in `orders` / `portfolio`. Never claim an order was executed unless confirmed in Kite orders/holdings.
- **Static IP Rule:** Outbound order-related API calls are restricted to `ALLOWED_STATIC_IP=49.200.31.58` in `.env`. Run `bun run scripts/check_ip.ts --strict` before any order workflow; on mismatch, fall back to Telegram phone-action notification (`scripts/notify.ts`).

## 4. Standard Operating Workflows
1. **When User Asks "Show Holdings" or "Portfolio Status":**
   - Query Zerodha Kite MCP for current holdings, open positions, and available cash margin.
   - Cross-reference against `data/alerts.json`, `trade_log` in `data/swing_market.duckdb`, and `scripts/hold_guard.ts` (`trading_days_held`).
   - Save/refresh `data/kite_snapshot.json` (`synced_at`, `available_cash_inr`, `holdings`) so Telegram `/holdings` stays up to date.
   - Display a concise Markdown table: `Symbol | Qty | Avg Cost | LTP | P&L (₹ / %) | Active Stop-Loss | Target`.
2. **When User Sets a Watch/Alert (e.g., "Watch RELIANCE above 1340 or stop at 1280"):**
   - Update `data/alerts.json` (via `bun run scripts/manage_alerts.ts add ...`) with `"status": "ACTIVE"` so `scripts/watcher.ts` picks it up on its next 60-second cycle.
   - Confirm the active rule back to the user.
3. **When Triggered by `watcher.ts` (`ALERT TRIGGERED: ...`):**
   - Run `bun run scripts/check_ip.ts --strict` first: if IP mismatches `49.200.31.58`, send a Telegram phone-action brief (`BUY` / `SELL / STOP`) via `scripts/notify.ts` and stop without placing any order.
   - If IP matches, fetch latest LTP and margin via Kite MCP, query recent daily candles from `data/swing_market.duckdb`, run `position-sizer` (`bun run .agents/skills/position-sizer/scripts/size_position.ts ...`) and `trader-memory-core` (`bun run .agents/skills/trader-memory-core/scripts/journal.ts ...`), log the analysis in `memory/journal.yaml`, and present a **CONFIRMATION REQUIRED** CNC Order & GTT Ticket (place via Kite MCP only after explicit user confirmation).
4. **Pre-Close (`15:05 IST`) & Official EOD (`17:15 IST`):**
   - `15:05 IST`: `bun run scripts/preclose_pipeline.ts` checks open positions & pre-close breakouts while NSE is still open for same-day exits/entries.
   - `17:15 IST`: `bun run scripts/eod_pipeline.ts` archives official NSE Bhavcopy (`data/bhavcopy/`, pruning `> 2y`), ingests EOD candles across `data/watchlist.json`, ranks top setups, syncs watches into `data/alerts.json`, marks sandbox equity, and sends the Telegram digest.
