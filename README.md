<div align="center">

<img src="assets/brand-logo.png" alt="agy-swing brand logo" width="110" style="border-radius:18px" />

# `agy-swing`

**Autonomous NSE Cash-Equity (`CNC`) Swing Trading Agent & Control Center**

Strict risk discipline · Zero brokerage delivery · Offline-resilient scheduling · Lightweight local web UI

[![Runtime](https://img.shields.io/badge/runtime-Bun%201.5+-000000?logo=bun&logoColor=white)](https://bun.sh)
[![Language](https://img.shields.io/badge/language-TypeScript-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![Database](https://img.shields.io/badge/OLAP-DuckDB-FFF000?logo=duckdb&logoColor=black)](https://duckdb.org)
[![Queue](https://img.shields.io/badge/queue-bun%3Asqlite-10b981)](https://bun.sh/docs/api/sqlite)
[![Process Manager](https://img.shields.io/badge/PM2-managed-2B037A)](https://pm2.keymetrics.io)

</div>

---

## Overview

`agy-swing` is a self-hosted, single-device swing trading analyst, backtester, paper-trading arena, and monitoring console for liquid NSE cash equities (`NIFTY 100 / 200` + mid-caps). Designed to run comfortably on resource-constrained ARM64 hardware (e.g., an Ubuntu chroot on a Poco X3) with **zero heavy frontend frameworks, zero Node/npm dependencies, and zero Redis overhead**.

### Key Capabilities

| Area | Details |
| --- | --- |
| **Strict Risk Engine** | Enforces ₹5,000 capital, ₹100 max risk/trade (2%), max 2 concurrent `CNC` positions, minimum `1:2.5` R:R, and `3–15` trading-day hold guard (`scripts/hold_guard.ts`). |
| **Official NSE EOD Data** | Primary daily ingestion via **NSE UDiFF CM Bhavcopy** (`data/bhavcopy/`, rolling 2-year cache + split/corporate-action guard) with automatic Yahoo fallback. |
| **6-Track Sandbox Arena** | Side-by-side paper comparison with exact Zerodha `CNC` charges: **Breakout**, **Pullback**, **Gemini 10+News+AI**, **VCP Squeeze**, **RSI-2 Reversion**, and **Flag Momentum**. |
| **Control Center Web UI** | Password-protected, read-only, lock-free **shadcn/ui-styled** dashboard (`http://<host>:4213`) with 5 tabs: **User Details**, **Arena**, **Live Alerts**, **Jobs & Logs**, and **DB Explorer**. |
| **Offline-Resilient Queue** | Built-in `bun:sqlite` durable job queue (`data/jobs.sqlite`) with exponential retry/backoff, missed-EOD catch-up, and an **offline Telegram outbox** so DNS outages (`EAI_AGAIN`) never crash pipelines. |
| **IP-Gated Execution** | Strict static-IP check (`check_ip.ts --strict`) before any Kite MCP order/GTT workflow; falls back to Telegram phone-action briefs on mismatch and requires explicit confirmation on match. |
| **Low-Token Codegraph** | Zero-dependency pure-Bun AST import & symbol indexer (`scripts/codegraph.ts`) mapping files, exports, call edges, and references in ~30 ms. |

---

## Architecture

```mermaid
flowchart LR
    NSE["NSE Bhavcopy / Yahoo"] --> EOD["EOD & Pre-Close Pipelines"]
    EOD --> DDB[("DuckDB (daily_ohlcv, trade_log)")]
    EOD --> JSON["JSON State (alerts, arena, portfolio)"]
    EOD --> TGQ["bun:sqlite Outbox & Job Queue"]
    TGQ --> TG["Telegram Bot & Alerts"]
    DDB --> UI["agy-db-ui Control Center (:4213)"]
    JSON --> UI
    TGQ --> UI
    W["agy-watcher (60s market poll)"] --> TGQ
    W --> JSON
    KITE["Zerodha Kite MCP (IP-gated)"] <--> W
```

---

## Capital & Risk Rules

| Rule | Limit |
| --- | --- |
| Instrument scope | Liquid NSE Cash Equities (`CNC`, `.NS` tickers) — no F&O, no `MIS` |
| Total trading capital | **₹5,000 INR** |
| Max risk per trade | **₹100 INR** (2%) |
| Max concurrent positions | **2** (~₹2,500 allocation each; symbols `> ₹2,500` auto-skipped by `position-sizer`) |
| Minimum Risk : Reward | **`1 : 2.5`** |
| Holding horizon | **3–15 trading days** (hard stop-loss always enforced) |

---

## Quick Start

### Prerequisites
- **Bun** `>= 1.5`
- **DuckDB CLI** (on `PATH` or configured via `DUCKDB_BIN`)
- **PM2** (for continuous background execution)

### 1. Start the Control Center (First-Run Auto-Setup)
No manual `.env` editing required — on first launch, `agy-db-ui` automatically creates `.env` (with a generated `DB_EXPLORER_PASSWORD`, `chmod 600`) and `data/settings.json` with safe defaults:
```bash
bun run db-ui
```
Open **`http://127.0.0.1:4213`** (or **`http://<LAN-IP>:4213`**), sign in with the printed password, and finish setup in the **Settings** tab (each field has an **`i`** tooltip and shows whether it saves to `.env` or `data/settings.json`).

*(Or copy `.env.example` to `.env` manually if you prefer headless setup.)*

### 2. Initialize database & run tests
```bash
bun run init-db
bun test
```

### 3. Launch services with PM2
```bash
pm2 start ecosystem.config.cjs
pm2 save
pm2 status
```

Open the Control Center at **`http://127.0.0.1:4213`** (or **`http://<LAN-IP>:4213`** on your trusted Wi-Fi).

---

## Control Center (`agy-db-ui`)

Served by [scripts/db_explorer.ts](scripts/db_explorer.ts) and [scripts/db_explorer_ui.ts](scripts/db_explorer_ui.ts):

- **Fast & Lock-Free:** single-spawn DuckDB metadata query + `mtimeMs`-keyed RAM cache (~2–15 ms responses). Every SQL query runs in a short-lived `-readonly` subprocess so writes from `ingest` / `eod` never lock.
- **Security:** fail-closed password auth (`timingSafeEqual` SHA-256), `HttpOnly; SameSite=Strict` 24h session cookies, `Bearer` / `Basic` header support, same-origin CSRF checks, per-IP brute-force lockout (`429`), and strict read-only SQL validation (blocks DDL/DML, multi-statements, and file-reader functions).
- **Layout:** phone-friendly collapsible **sidebar** + **Day / Night** theme toggle + unmistakable **`REAL · CNC`** vs **`ARENA · PAPER ONLY`** banners so real trades and simulation never mix.
- **Navigation:**
  - **Real Trading:** **Portfolio** (`Overview & Kite` | `Trade Log` with `+ Log Buy` & `Sell` local ledger + Search), **Watchlist** (`All` | `To Buy` | `Real Sell Guard` | `Arena Open` + `Gemini` button), **Alerts** (`Buy` | `Sell` | `Gemini` | `IP Mismatch` live log).
  - **Simulation:** **Arena** (`Leaderboard` | `Open Positions` | `Gemini Picks` | `Closed` — all paper trading lives here).
  - **Data & Ops:** **DB Explorer** (`Query & Presets` | `Backfill & Sync`: Catch Up EOD / 2Y Bhavcopy / Single Symbol), **System** (`Workers` | `RAM Cleaner` | `Job Queue` | `Outbox` | `Logs`), **Settings** (compact one-line rows with **`i`** tooltips splitting `data/settings.json` from masked `.env`).

---

## Commands Reference

### Operations & Trading
| Command | Purpose |
| --- | --- |
| `bun run ingest` | Fetch EOD OHLCV (NSE Bhavcopy primary, Yahoo fallback) |
| `bun run sync-bhavcopy-2y` | Sync & backfill 2 years of rolling NSE UDiFF CM Bhavcopy zips |
| `bun run scan` | Rank top deterministic consolidation/breakout setups |
| `bun run preclose` | Run `15:05 IST` pre-close exit/entry & Arena check |
| `bun run eod` | Run full EOD ingest, scan, AI filter, Arena update & digest |
| `bun run watch` | Start 60s market-hours alert & Arena watcher |
| `bun run tg` | Run interactive Telegram bot (`/listtrade`, `/buytrade`, `/alerts`, `/ask`, ...) |
| `bun run sandbox` | Inspect compounding paper portfolio |
| `bun run bench` | Run device benchmark → `data/device_benchmark.json` |
| `bun run check-ip` | Verify outbound static IPv4 against `ALLOWED_STATIC_IP` |

### Data, UI & Developer Tools
| Command | Purpose |
| --- | --- |
| `bun run db-stats` | Print read-only DuckDB summary stats ([scripts/duckdb_stats.sql](scripts/duckdb_stats.sql)) |
| `bun run db-ui` | Start the Control Center & job scheduler on port `4213` |
| `bun run graph` | Rebuild local Codegraph index (`data/codegraph.json`) |
| `bun run graph:find <q>` | Fuzzy-search symbols & files with line numbers |
| `bun run graph:deps <file>` | Show imports, dependents (`importedBy`), and exports |
| `bun run graph:refs <symbol>` | Locate every reference to a symbol across the repo |
| `bun test` | Run unit & integration test suite |

---

## Project Layout

```text
agy-swing/
├── scripts/
│   ├── db_explorer.ts       # Control Center API, auth, DuckDB cache & SQLite job scheduler
│   ├── db_explorer_ui.ts    # Zero-build shadcn/ui-styled 6-tab dashboard
│   ├── settings.ts          # First-run .env bootstrap & data/settings.json store
│   ├── job_queue.ts         # bun:sqlite durable job queue & offline Telegram outbox
│   ├── codegraph.ts         # Pure-Bun import & symbol indexer
│   ├── eod_pipeline.ts      # Official EOD ingest, scan, AI filter & Arena cycle
│   ├── preclose_pipeline.ts # 15:05 IST pre-close exit/entry checks
│   ├── watcher.ts           # 60s live alert & Arena stop/target watcher
│   ├── ingest_eod.ts        # NSE UDiFF CM Bhavcopy + Yahoo fallback ingestion
│   ├── sandbox_arena.ts     # 6-track paper trading comparison engine
│   ├── ai_analyst.ts        # Gemini setup filter, tie-breaker & post-mortem helper
│   ├── charges.ts           # Exact Zerodha CNC delivery fee model
│   ├── hold_guard.ts        # 3–15 trading-day minimum hold guard
│   ├── notify.ts            # Telegram sender with offline SQLite outbox fallback
│   ├── duckdb_stats.sql     # Printable read-only DuckDB stats report
│   └── strategies/          # Pluggable strategy registry & evaluators
├── data/                    # Runtime DuckDB, SQLite queue, Bhavcopy cache & JSON state
├── tests/                   # Bun unit & integration tests
├── .agents/                 # Rules, skills (position-sizer, etc.) & MCP config
├── AGENTS.md                # Agent operating rules & risk boundaries
├── ARCHITECTURE.md          # Detailed system design
├── DUCKDB_COMMANDS.md       # Read-only DuckDB CLI cheatsheet
└── ecosystem.config.cjs     # PM2 service definitions
```

---

## Further Reading

- [AGENTS.md](AGENTS.md) — risk rules, execution boundaries, and standard workflows
- [ARCHITECTURE.md](ARCHITECTURE.md) — pipeline architecture and strategy arena details
- [DUCKDB_COMMANDS.md](DUCKDB_COMMANDS.md) — copy-paste `-readonly` DuckDB CLI queries

---

## Disclaimer

This software is for personal research, analytics, and educational paper-trading workflows. It does **not** constitute financial or investment advice. All live order execution remains strictly confirmation-first and gated behind static-IP verification.
