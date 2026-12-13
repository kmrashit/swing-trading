# `agy-swing` — Autonomous NSE Equity Swing Trading Agent

An autonomous NSE Cash-Equity (`CNC`) swing trading analyst and portfolio manager powered by **Bun + TypeScript + PM2 + DuckDB CLI + Telegram Notify**.

## Capital & Risk Rules
- **Capital:** ₹5,000 INR (`CNC` delivery only — no F&O, no `MIS`)
- **Max Risk / Trade:** 2% (₹100 max loss)
- **Max Concurrent Positions:** 2 (~₹2,500 allocation each)
- **Min Risk : Reward:** `1 : 2.5`
- **Holding Horizon:** 3 to 15 trading days (with `hold_guard.ts` suppressing premature `< 3` day sell triggers while keeping hard stop-loss active)

## Quick Start
```bash
cp .env.example .env
# Fill in TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, and ALLOWED_STATIC_IP
bun run init-db
bun test
```

### Start Background Services with PM2
```bash
pm2 start ecosystem.config.cjs
pm2 status
pm2 logs agy-watcher
```

### Manual Runs
```bash
bun run ingest      # Concurrent EOD OHLCV fetch across 125 NSE watchlist tickers
bun run scan        # Top 2 consolidation + 20/50-DMA breakout setups
bun run eod         # Full EOD ingest + scan + alerts sync + Telegram digest
```
