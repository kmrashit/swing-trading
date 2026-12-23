<p align="center"><img src="assets/brand-logo.png" alt="agy-swing logo" width="80" /></p>

# `agy-swing` Architecture & Trading Logic

**One-line summary:** `agy-swing` is a semi-autonomous NSE Cash-Equity (`CNC`) swing trading system running on your phone (`Ubuntu chroot + Bun + DuckDB + PM2`) that scans 151 liquid stocks daily, filters traps with `gemini-3.5-flash-lite`, paper-trades in a compounding ₹5,000 sandbox with exact Zerodha fees, and never touches real money without static-IP verification (`49.200.31.58`) + your explicit confirmation (or Telegram phone alert).

---

## 1. Core Rules in Plain Simple Lines

### Capital & Risk Rules (Never Broken)
- **Total Capital:** ₹5,000 INR (`SANDBOX_MODE=true` compounds profits/losses into virtual capital; real mode enforces ₹5,000 / ₹2,500 per slot).
- **Max Concurrent Trades:** `2` open positions at any time (~₹2,500 budget per stock; stocks above slot budget like `> ₹2,500` are auto-skipped).
- **Max Risk per Trade:** `2%` of capital (`₹100` max loss on ₹5,000) — `qty = min(floor(max_risk / (entry - stop_loss)), floor(slot_budget / entry))`.
- **Minimum R:R:** `1 : 2.5` gross Risk-to-Reward (`target = entry + 2.6 * (entry - stop_loss)` in scanner) AND net expected profit must be `> ₹0` after exact Zerodha CNC delivery fees (~₹24.44 round-trip on ₹2,500).
- **Market Regime Filter:** Measured by `% of watchlist above 20-DMA` and `50-DMA`:
  - `RISK_ON`: `>= 60%` above 20-DMA and `>= 55%` above 50-DMA → breakouts allowed.
  - `NEUTRAL`: `>= 40%` above 20-DMA → selective breakouts allowed.
  - `DEFENSIVE`: `< 40%` above 20-DMA → **no new buys / watches synced**; protect open stops only.

### When It Buys (Entry Conditions)
1. **Market Regime** is `RISK_ON` or `NEUTRAL` (not `DEFENSIVE`), and **open slots < 2**.
2. **Trend Alignment:** `Close > 20-DMA > 50-DMA`.
3. **15-Day Tight Breakout:** `Close > prior_15d_high` AND 15-day consolidation range `(prior_15d_high - prior_15d_low) / Close <= 15%`.
4. **Volume Surge:**
   - **Confirmed Breakout (`>= 1.25x` 20-day avg volume):** Eligible for AI filtering, `alerts.json`, and sandbox entry.
   - **Near-Breakout (`1.05x–1.24x` volume):** Synced to `alerts.json` as an `ABOVE (close * 1.005)` watch trigger for intraday breakout follow-through.
5. **Position Sizer Approves:** `qty >= 1`, `risk <= ₹100`, `R:R >= 1:2.5`, and `net_reward > ₹0` after Zerodha CNC fees.
6. **AI Co-Pilot (`gemini-3.5-flash-lite`) Approves:** Top 3–6 confirmed setups are checked against last 12 candles (no huge upper wick / exhaustion), open slots (no sector/group overlap), Google News RSS headlines (no event/earnings trap), and last 8 lessons in `memory/journal.yaml`.
   - `APPROVE` → enters sandbox + synced to `alerts.json`.
   - `WATCH` → synced as intraday watch (`close * 1.005`), skipped at EOD.
   - `SKIP` → rejected from trading, logged to `data/ai_shadow_log.json` to measure 30-day A/B accuracy.
   - If Gemini times out (`> 8s`) or hits `429`, deterministic math `APPROVE` is used automatically.

### When It Holds vs. When It Sells (Exit Conditions)
1. **Hard Stop-Loss (`LTP <= stop_loss`):** **SELL IMMEDIATELY** on Day 0, Day 1, or any day — overrides everything to cap loss at ~₹100.
2. **Minimum Hold Guard (`< 3` trading days held):** **HOLD** even if price touches target (`HOLD_MIN_WINDOW` suppresses premature target/sell triggers).
3. **Target Hit (`days_held >= 3` AND `LTP >= target`):** **SELL / EXIT** to lock in `>= 1:2.5` R:R gains.
4. **Time-Stop Review (`days_held >= 15` trading days):** **REVIEW / EXIT** (`TIME_STOP_REVIEW`) so capital does not sit stagnant; at `15:05 IST`, Gemini gives a 2-line hold-vs-exit rationale.
5. **Auto Post-Mortem:** Whenever a real (`/closetrade`) or sandbox trade closes, Gemini writes a 1–2 line lesson + tags into `memory/journal.yaml` for future EOD scans.

### Real Money Safety Boundary (Static IP + Confirmation)
- **Unified 3-Metric Sandbox Arena (`SANDBOX_MODE=true`, `data/sandbox_arena.json`, `/arenatrade`, `/logsarena`):** Runs 3 parallel `₹5,000` compounding portfolios side-by-side with exact Zerodha CNC fees (`₹0` brokerage, `0.1%` STT each side, `0.015%` buy stamp duty, NSE+SEBI+IPFT, `18%` GST, `₹18.88` sell DP or `₹4.13` micro-sell `< ₹500`), pluggable via `ENABLED_STRATEGIES`:
  1. **Breakout+AI+Intra (`breakout`):** Price > 20-DMA > 50-DMA, 15d high breakout (`>= 1.25x` vol) + Gemini EOD trap/sector/news filter (`APPROVE`) + `15:05 IST` pre-close & `09:15–15:30 IST` intraday alert triggers (`scripts/watcher.ts`).
  2. **Pullback (`pullback`):** Rising 20-DMA > 50-DMA, pullback to 20-DMA within 3 bars, green bounce close `>= 20-DMA`, `>= 0.9x` vol (`evaluatePullbackCandles`).
  3. **Gemini 10+News+AI (`gemini_research`):** `requestGeminiTenStockShortlist` selects 10 affordable watchlist stocks → `followUpTenStocksWithNews` checks Google News RSS + sizing to answer `why_buy` & `BUY`/`WATCH`/`SKIP` → `evaluateHoldingsSellOrHoldWithAi` reviews `>= 3d` holdings against market trends and exits on `SELL` as `AI_SELL_TREND`. Hard `STOP_LOSS_EXIT`, `< 3d` `MIN_HOLD_DAYS`, and `15d` `TIME_STOP_REVIEW` remain deterministically enforced.
- **Real Orders (`Kite MCP`):**
  - **IF** outbound IP `!= 49.200.31.58` → **BLOCK** Kite MCP orders; send a concise `BUY` / `SELL / STOP` Telegram brief for manual execution on your phone.
  - **IF** outbound IP `== 49.200.31.58` → send a **CONFIRMATION REQUIRED** CNC Order & GTT Ticket; only submit via Kite MCP after you explicitly confirm.

---

## 2. IF-THEN Pseudocode

### A. Daily Schedule (PM2 Daemons & Crons)
```text
EVERY 60s (09:15 - 15:30 IST, Mon-Fri) -> scripts/watcher.ts (agy-watcher)
AT 15:05 IST (Mon-Fri)                  -> scripts/preclose_pipeline.ts (agy-preclose)
AT 17:15 IST (Mon-Fri)                  -> scripts/eod_pipeline.ts (agy-eod)
ALWAYS ON (24/7)                        -> scripts/telegram_bot.ts (agy-tg)
```

### B. Buy & Sell Decision Logic (Pseudocode)
```text
FUNCTION evaluate_open_position(pos, ltp, today):
  days_held = count_weekdays(pos.entry_date, today)

  IF ltp <= pos.stop_loss:
    RETURN EXIT_NOW("STOP_LOSS_EXIT")        // Overrides 3-day min hold!
  ELSE IF days_held < 3:
    RETURN HOLD("HOLD_MIN_WINDOW")           // Never sell too early above SL
  ELSE IF ltp >= pos.target:
    RETURN EXIT_NOW("TARGET_HIT")
  ELSE IF days_held >= 15:
    RETURN EXIT_OR_REVIEW("TIME_STOP_REVIEW")
  ELSE:
    RETURN HOLD("HOLD_IN_WINDOW")

FUNCTION check_buy_candidate(symbol, candles, open_positions, capital):
  IF regime == "DEFENSIVE" OR len(open_positions) >= 2:
    RETURN REJECT

  IF NOT (close > dma20 AND dma20 > dma50):
    RETURN REJECT
  IF NOT (close > max_high_15d AND range_15d_pct <= 15%):
    RETURN REJECT
  IF volume_ratio < 1.25:
    RETURN WATCH_ONLY if volume_ratio >= 1.05 ELSE REJECT

  stop_loss = min(max(low_10d * 0.995, dma20 * 0.99), close * 0.97)
  target    = close + 2.6 * (close - stop_loss)
  qty       = min(floor(max_risk / (close - stop_loss)), floor(slot_budget / close))

  IF qty < 1 OR gross_rr < 2.5 OR net_reward_after_zerodha_fees <= 0:
    RETURN REJECT

  ai_decision = gemini_filter(symbol, last_12_bars, open_positions, news, journal_lessons)
  // On Gemini timeout (>8s) or HTTP 429 -> fallback to APPROVE
  log_to_ai_shadow_log(symbol, ai_decision)

  IF ai_decision == "APPROVE":
    RETURN BUY_CANDIDATE
  ELSE IF ai_decision == "WATCH":
    RETURN WATCH_ABOVE(close * 1.005)
  ELSE: // "SKIP"
    RETURN SHADOW_TRACK_ONLY

FUNCTION route_real_order_or_exit(signal):
  current_ip = check_ip_strict()
  IF current_ip != "49.200.31.58":
    send_telegram("STATIC IP MISMATCH -> Handle BUY/SELL manually on phone")
    STOP // Never call Kite MCP
  ELSE:
    send_telegram("CONFIRMATION REQUIRED: CNC Ticket + GTT")
    WAIT for user confirmation -> THEN place via Kite MCP
```

### C. `15:05 IST` Pre-Close & `17:15 IST` EOD Pipelines
```text
AT 15:05 IST (preclose_pipeline.ts):
  1. Fetch live LTPs for open real trades, open sandbox trades, open Arena positions, and active alerts.
  2. Evaluate hold_guard on real & sandbox open positions -> same-day exit window if triggered.
  3. Check active ABOVE breakout alerts breached before market close.
  4. Ask Gemini 15:05 tie-breaker for any 15d TIME_STOP_REVIEW or provisional breakout.
  5. If SANDBOX_MODE == true: close triggered exits (+ log AI post-mortem), open approved breakouts, and run 3-metric Arena pre-close exits (incl. Gemini >=3d Sell/Hold review).
  6. Send 15:05 IST Telegram brief.

AT 17:15 IST (eod_pipeline.ts):
  1. Download NSE UDiFF CM Bhavcopy ZIP -> cache in data/bhavcopy/ -> prune files > 730 days old.
  2. Check PrvsClsgPric vs DuckDB close (corporate-action/split guard) -> upsert 151 symbols into DuckDB.
  3. Close sandbox exits & update open AI shadow outcomes (+ log AI post-mortems to memory/journal.yaml).
  4. Compute market breadth (RISK_ON / NEUTRAL / DEFENSIVE).
  5. Scan confirmed breakouts (>=1.25x vol), near-breakouts (>=1.05x vol), and pullbacks-in-uptrend (>=0.9x vol).
  6. Run Gemini trap/sector/news filter on top 3-6 confirmed breakout picks -> log all decisions to data/ai_shadow_log.json.
  7. Sync top APPROVE/WATCH setups to data/alerts.json (with >= 1:2.6 target scaling, unless DEFENSIVE).
  8. Open sandbox positions for APPROVE setups, run 3-Metric Arena EOD cycle (Breakout, Pullback, Gemini 10-Stock+News BUY + >=3d SELL/HOLD advisor), record daily equity & reliability metrics, and send Telegram EOD digest.
```

---

## 3. System Architecture (Mermaid)

```mermaid
flowchart TD
    subgraph Sources["Market Data & External APIs"]
        NSE["NSE UDiFF Bhavcopy ZIP (Primary EOD)"]
        Yahoo["Yahoo Finance (Intraday LTP & Fallback)"]
        GNews["Google News RSS (7d Headlines)"]
        Gemini["Gemini 3.5 Flash-Lite (x-goog-api-key)"]
        KiteMCP["Zerodha Kite MCP (Holdings, Margins, Orders/GTT)"]
    end

    subgraph Storage["Local State (Poco X3 ARM64 Chroot)"]
        BhavCache["data/bhavcopy/*.csv.zip (2y Rolling Cache)"]
        DuckDB["data/swing_market.duckdb (daily_ohlcv + trade_log)"]
        Alerts["data/alerts.json (Active Price Triggers)"]
        Sandbox["data/sandbox_portfolio.json (Virtual ₹5,000 + Fees)"]
        Arena["data/sandbox_arena.json (3-Metric Arena: Breakout vs Pullback vs Gemini)"]
        Shadow["data/ai_shadow_log.json (30d A/B Scorecard)"]
        Journal["memory/journal.yaml (Post-Mortem Lessons)"]
    end

    subgraph Daemons["PM2 Processes"]
        EOD["agy-eod (17:15 IST Mon-Fri)"]
        PreClose["agy-preclose (15:05 IST Mon-Fri)"]
        Watcher["agy-watcher (Every 60s, 09:15-15:30 IST)"]
        TGBot["agy-tg (24/7 Telegram Bot)"]
    end

    NSE -->|"Archive & Prune >730d"| BhavCache --> EOD
    Yahoo --> EOD & PreClose & Watcher & TGBot
    EOD -->|"Split Guard & Upsert"| DuckDB
    DuckDB --> EOD & PreClose & Watcher & TGBot
    GNews --> Gemini
    Journal -->|"Latest 8 Lessons"| Gemini
    EOD -->|"Top 3-6 Candidates"| Gemini
    Gemini -->|"APPROVE / WATCH / SKIP"| EOD
    Gemini -->|"15:05 Tie-Breaker"| PreClose
    Gemini -->|"Trade Lesson"| Journal
    Gemini -->|"/explain & /ask"| TGBot
    EOD -->|"Log APPROVE/WATCH/SKIP"| Shadow
    EOD -->|"Sync Top Watches"| Alerts
    Alerts --> Watcher & PreClose
    Watcher & PreClose --> Sandbox
    EOD & PreClose --> Arena
    Gemini -->|"10-Stock + News Why-Buy + Sell/Hold"| Arena
    TGBot <-->|"Commands (/arena, /status...) & Alerts"| UserTG["User on Telegram"]
    Watcher -->|"Static IP == 49.200.31.58 + Confirm"| KiteMCP
    Watcher -->|"IP Mismatch -> Phone Brief"| UserTG
```

### Buy / Hold / Sell & IP Safety Flow

```mermaid
flowchart LR
    Start["Candidate or Open Position"] --> CheckType{"Open Trade or New Entry?"}

    CheckType -->|"Open Trade"| SL{"LTP <= Stop-Loss?"}
    SL -->|"Yes"| ExitNow["STOP_LOSS_EXIT (Immediate)"]
    SL -->|"No"| Days3{"Trading Days >= 3?"}
    Days3 -->|"No"| HoldMin["HOLD_MIN_WINDOW (Suppress Target)"]
    Days3 -->|"Yes"| Tgt{"LTP >= Target or Days >= 15?"}
    Tgt -->|"Yes"| ExitNow2["TARGET_HIT / TIME_STOP_REVIEW"]
    Tgt -->|"No"| HoldWin["HOLD_IN_WINDOW"]

    CheckType -->|"New Entry"| Regime{"Regime != DEFENSIVE & Slots < 2?"}
    Regime -->|"No"| Skip["Reject / Hold Cash"]
    Regime -->|"Yes"| Math["Trend + 15d Breakout + Vol >= 1.25x + Sizing (₹100 Risk, 1:2.5 R:R)"]
    Math -->|"Fail"| Skip
    Math -->|"Pass"| AI{"Gemini Trap/Overlap/News Filter"}
    AI -->|"SKIP"| ShadowOnly["Log to ai_shadow_log.json Only"]
    AI -->|"WATCH"| AlertOnly["Sync ABOVE Trigger to alerts.json"]
    AI -->|"APPROVE (or Timeout Fallback)"| SbxOpen["Open in Sandbox + Sync Alert"]

    ExitNow & ExitNow2 --> PostMortem["Auto Post-Mortem -> memory/journal.yaml"]
    SbxOpen & ExitNow & ExitNow2 --> LiveGate{"Real Trade? Check Static IP"}
    LiveGate -->|"IP != 49.200.31.58"| PhoneBrief["Telegram Phone-Action Brief (No Kite Call)"]
    LiveGate -->|"IP == 49.200.31.58"| Confirm["Telegram CONFIRMATION REQUIRED -> Kite MCP"]
```
