<p align="center"><img src="assets/brand-logo.png" alt="agy-swing logo" width="80" /></p>

# DuckDB Commands & Local Explorer Guide (`agy-swing`)

Always pass **`-readonly`** when inspecting `data/swing_market.duckdb` from the CLI so you never hold a write lock that could block `agy-eod` (`17:15 IST`), `agy-preclose` (`15:05 IST`), or `agy-watcher`.

---

## 1. One-Shot Stats Script

Run the bundled summary report ([scripts/duckdb_stats.sql](scripts/duckdb_stats.sql)):

```bash
bun run db-stats
```

Or invoke DuckDB directly:

```bash
duckdb -readonly data/swing_market.duckdb < scripts/duckdb_stats.sql
```

Output formats you can pass to `duckdb`:
- Default: pretty box table
- `-markdown`: Markdown table (great for pasting into chat/notes)
- `-csv`: CSV export
- `-json`: JSON array

Example:
```bash
duckdb -readonly data/swing_market.duckdb -markdown -c "SELECT symbol, COUNT(*) AS bars, MAX(date) AS last_date FROM daily_ohlcv GROUP BY symbol ORDER BY bars ASC LIMIT 10;"
```

---

## 2. Auto-Restarting Localhost Web Explorer (`agy-db-ui`)

Instead of DuckDB's built-in `-ui` (which holds a file lock on the `.duckdb` file while open), `agy-swing` includes a lightweight, **read-only, lock-free** web explorer at [scripts/db_explorer.ts](scripts/db_explorer.ts):
- Runs on port **`4213`** (`agy-db-ui` binds `0.0.0.0:4213` so it's reachable at both `http://127.0.0.1:4213` and your LAN IP, e.g. `http://192.168.6.14:4213`) using Bun's built-in HTTP server (zero extra dependencies, tiny RAM footprint on Poco X3).
- Executes each query via a short-lived `duckdb -readonly` subprocess — **never blocks** `agy-eod`, `agy-preclose`, or `agy-watcher`.
- Rejects write/DDL SQL (`INSERT`, `UPDATE`, `DELETE`, `DROP`, `ATTACH`, `COPY`, etc.) both in validation and at the DuckDB `-readonly` engine level.
- Includes one-click presets (Overview, Breadth, Gainers, Losers, Volume Surges, 52W High Proximity, Trade Log, Stale Symbols, Schema), a table browser, custom SQL editor (`Ctrl+Enter` / `Cmd+Enter`), and CSV/JSON export.

### Run manually
```bash
bun run db-ui
```

### Run continuously with PM2 auto-restart
```bash
pm2 start ecosystem.config.cjs --only agy-db-ui
pm2 save
```

Manage it:
```bash
pm2 status agy-db-ui
pm2 logs agy-db-ui
pm2 restart agy-db-ui
pm2 stop agy-db-ui
```

### Optional `.env` settings
```env
DB_EXPLORER_HOST=0.0.0.0     # Use 127.0.0.1 for localhost-only access
DB_EXPLORER_PORT=4213
DB_EXPLORER_PASSWORD=your-strong-password   # Required whenever host is not loopback
```

Change the password anytime in `.env`, then restart:
```bash
pm2 restart agy-db-ui
```

---

## 3. Useful CLI One-Liners (Copy & Paste)

### Open an interactive shell (read-only)
```bash
duckdb -readonly data/swing_market.duckdb
```
Inside the shell:
```sql
SHOW TABLES;
DESCRIBE daily_ohlcv;
DESCRIBE trade_log;
.mode markdown
.timer on
.quit
```

### Row counts, symbols & date range
```bash
duckdb -readonly data/swing_market.duckdb -c "
SELECT COUNT(*) AS rows, COUNT(DISTINCT symbol) AS symbols, MIN(date) AS min_date, MAX(date) AS max_date
FROM daily_ohlcv;"
```

### Check file size on disk
```bash
ls -lh data/swing_market.duckdb
```

### Single stock recent candles (`RELIANCE.NS`)
```bash
duckdb -readonly data/swing_market.duckdb -c "
SELECT date, ROUND(open,2) AS o, ROUND(high,2) AS h, ROUND(low,2) AS l, ROUND(close,2) AS c, volume
FROM daily_ohlcv
WHERE symbol = 'RELIANCE.NS'
ORDER BY date DESC
LIMIT 20;"
```

### Symbols under ₹2,500/share (eligible under `position-sizer` cap)
```bash
duckdb -readonly data/swing_market.duckdb -c "
SELECT symbol, ROUND(close, 2) AS close, volume
FROM daily_ohlcv
WHERE date = (SELECT MAX(date) FROM daily_ohlcv)
  AND close <= 2500
ORDER BY close ASC
LIMIT 30;"
```

### Latest market breadth (% above 20-DMA and 50-DMA)
```bash
duckdb -readonly data/swing_market.duckdb -c "
WITH r AS (
  SELECT symbol, date, close,
    AVG(close) OVER (PARTITION BY symbol ORDER BY date ROWS BETWEEN 19 PRECEDING AND CURRENT ROW) AS sma20,
    AVG(close) OVER (PARTITION BY symbol ORDER BY date ROWS BETWEEN 49 PRECEDING AND CURRENT ROW) AS sma50,
    COUNT(*) OVER (PARTITION BY symbol ORDER BY date ROWS BETWEEN 49 PRECEDING AND CURRENT ROW) AS n50
  FROM daily_ohlcv
)
SELECT MAX(date) AS as_of, COUNT(*) AS symbols,
  ROUND(100.0 * AVG(CASE WHEN close > sma20 THEN 1.0 ELSE 0.0 END), 1) AS above_20dma_pct,
  ROUND(100.0 * AVG(CASE WHEN n50 >= 50 AND close > sma50 THEN 1.0 ELSE 0.0 END), 1) AS above_50dma_pct
FROM r WHERE date = (SELECT MAX(date) FROM daily_ohlcv);"
```

### Top 15 closest to 52-week high (~252 trading days)
```bash
duckdb -readonly data/swing_market.duckdb -c "
WITH w AS (
  SELECT symbol, date, close,
    MAX(high) OVER (PARTITION BY symbol ORDER BY date ROWS BETWEEN 251 PRECEDING AND CURRENT ROW) AS high_52w
  FROM daily_ohlcv
)
SELECT symbol, ROUND(close, 2) AS close, ROUND(high_52w, 2) AS high_52w,
  ROUND(100.0 * (close - high_52w) / high_52w, 2) AS dist_from_high_pct
FROM w
WHERE date = (SELECT MAX(date) FROM daily_ohlcv)
ORDER BY dist_from_high_pct DESC
LIMIT 15;"
```

### Top 15 volume surges vs 20-day average
```bash
duckdb -readonly data/swing_market.duckdb -c "
WITH v AS (
  SELECT symbol, date, close, volume,
    AVG(volume) OVER (PARTITION BY symbol ORDER BY date ROWS BETWEEN 20 PRECEDING AND 1 PRECEDING) AS avg_vol_20
  FROM daily_ohlcv
)
SELECT symbol, ROUND(close, 2) AS close, volume, ROUND(volume / NULLIF(avg_vol_20, 0), 2) AS vol_ratio
FROM v
WHERE date = (SELECT MAX(date) FROM daily_ohlcv) AND avg_vol_20 > 0
ORDER BY vol_ratio DESC
LIMIT 15;"
```

### Check stale or short-history symbols
```bash
duckdb -readonly data/swing_market.duckdb -c "
SELECT symbol, COUNT(*) AS bars, MIN(date) AS first_date, MAX(date) AS last_date
FROM daily_ohlcv
GROUP BY symbol
HAVING MAX(date) < (SELECT MAX(date) FROM daily_ohlcv) OR COUNT(*) < 200
ORDER BY last_date ASC, bars ASC;"
```

### Monthly bar coverage & date gaps
```bash
duckdb -readonly data/swing_market.duckdb -c "
SELECT STRFTIME(date, '%Y-%m') AS month, COUNT(DISTINCT date) AS trading_days, COUNT(*) AS rows
FROM daily_ohlcv
GROUP BY month
ORDER BY month DESC
LIMIT 12;"
```

### View open & recent trades in `trade_log`
```bash
duckdb -readonly data/swing_market.duckdb -c "
SELECT trade_id, symbol, side, qty, entry_price, stop_loss, target, status, updated_at
FROM trade_log
ORDER BY updated_at DESC
LIMIT 20;"
```

### Check for duplicate or suspicious OHLCV rows
```bash
duckdb -readonly data/swing_market.duckdb -c "
SELECT COUNT(*) AS bad_rows
FROM daily_ohlcv
WHERE close <= 0 OR open <= 0 OR high < low OR volume < 0;"
```

### Export a symbol (or full query) to CSV
```bash
duckdb -readonly data/swing_market.duckdb -csv -c "
SELECT * FROM daily_ohlcv WHERE symbol = 'RELIANCE.NS' ORDER BY date;" > reliance.csv
```

### Summarize Parquet/Bhavcopy or CSV directly without importing
```bash
duckdb -c "SELECT * FROM read_csv_auto('reliance.csv') LIMIT 10;"
```

### Check `agy-swing` DuckDB stats via `SUMMARIZE`
```bash
duckdb -readonly data/swing_market.duckdb -c "SUMMARIZE daily_ohlcv;"
```

---

## 4. Alternative: DuckDB Built-in UI (`duckdb -ui`)

DuckDB v2.x ships an optional `ui` extension (`INSTALL ui; LOAD ui; CALL start_ui();`), **however**:
1. It is not pre-installed on this device.
2. It keeps `swing_market.duckdb` open in-process, which can cause lock errors when `agy-eod` writes at `17:15 IST`.

Prefer `agy-db-ui` (`http://127.0.0.1:4213`) for always-on local exploration.
