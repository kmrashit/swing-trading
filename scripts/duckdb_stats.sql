-- agy-swing DuckDB Quick Stats (run read-only so PM2 jobs are never locked)
-- Usage:
--   bun run db-stats
--   duckdb -readonly data/swing_market.duckdb < scripts/duckdb_stats.sql

SELECT '=== 1. DATABASE OVERVIEW ===' AS section;
SELECT
    COUNT(*) AS total_rows,
    COUNT(DISTINCT symbol) AS unique_symbols,
    MIN(date) AS first_date,
    MAX(date) AS latest_date,
    COUNT(DISTINCT date) AS trading_days
FROM daily_ohlcv;

SELECT '=== 2. STORAGE & TABLES ===' AS section;
SELECT
    table_name,
    estimated_size AS est_rows,
    column_count
FROM duckdb_tables()
WHERE schema_name = 'main'
ORDER BY table_name;

SELECT '=== 3. LATEST FULL SESSION MARKET BREADTH (20-DMA & 50-DMA) ===' AS section;
WITH latest_dt AS (
    SELECT COALESCE(
        (SELECT MAX(date) FROM (SELECT date FROM daily_ohlcv GROUP BY date HAVING COUNT(*) >= 10)),
        (SELECT MAX(date) FROM daily_ohlcv)
    ) AS dt
),
ranked AS (
    SELECT
        symbol,
        date,
        close,
        LAG(close) OVER (PARTITION BY symbol ORDER BY date) AS prev_close,
        AVG(close) OVER (PARTITION BY symbol ORDER BY date ROWS BETWEEN 19 PRECEDING AND CURRENT ROW) AS sma20,
        AVG(close) OVER (PARTITION BY symbol ORDER BY date ROWS BETWEEN 49 PRECEDING AND CURRENT ROW) AS sma50,
        COUNT(*) OVER (PARTITION BY symbol ORDER BY date ROWS BETWEEN 49 PRECEDING AND CURRENT ROW) AS bars50
    FROM daily_ohlcv
),
latest AS (
    SELECT * FROM ranked WHERE date = (SELECT dt FROM latest_dt)
)
SELECT
    MAX(date) AS as_of_date,
    COUNT(*) AS symbols,
    SUM(CASE WHEN close > prev_close THEN 1 ELSE 0 END) AS advancers,
    SUM(CASE WHEN close < prev_close THEN 1 ELSE 0 END) AS decliners,
    SUM(CASE WHEN close = prev_close THEN 1 ELSE 0 END) AS unchanged,
    ROUND(100.0 * AVG(CASE WHEN close > sma20 THEN 1.0 ELSE 0.0 END), 1) AS pct_above_20dma,
    ROUND(100.0 * AVG(CASE WHEN bars50 >= 50 AND close > sma50 THEN 1.0 ELSE 0.0 END), 1) AS pct_above_50dma
FROM latest;

SELECT '=== 4. TOP 10 GAINERS (LATEST FULL SESSION) ===' AS section;
WITH latest_dt AS (
    SELECT COALESCE(
        (SELECT MAX(date) FROM (SELECT date FROM daily_ohlcv GROUP BY date HAVING COUNT(*) >= 10)),
        (SELECT MAX(date) FROM daily_ohlcv)
    ) AS dt
),
latest_two AS (
    SELECT
        symbol,
        date,
        close,
        volume,
        LAG(close) OVER (PARTITION BY symbol ORDER BY date) AS prev_close
    FROM daily_ohlcv
)
SELECT
    symbol,
    CAST(date AS VARCHAR) AS date,
    ROUND(close, 2) AS close,
    ROUND(100.0 * (close - prev_close) / NULLIF(prev_close, 0), 2) AS chg_pct,
    volume
FROM latest_two
WHERE date = (SELECT dt FROM latest_dt)
  AND prev_close > 0
ORDER BY chg_pct DESC
LIMIT 10;

SELECT '=== 5. TOP 10 LOSERS (LATEST FULL SESSION) ===' AS section;
WITH latest_dt AS (
    SELECT COALESCE(
        (SELECT MAX(date) FROM (SELECT date FROM daily_ohlcv GROUP BY date HAVING COUNT(*) >= 10)),
        (SELECT MAX(date) FROM daily_ohlcv)
    ) AS dt
),
latest_two AS (
    SELECT
        symbol,
        date,
        close,
        volume,
        LAG(close) OVER (PARTITION BY symbol ORDER BY date) AS prev_close
    FROM daily_ohlcv
)
SELECT
    symbol,
    CAST(date AS VARCHAR) AS date,
    ROUND(close, 2) AS close,
    ROUND(100.0 * (close - prev_close) / NULLIF(prev_close, 0), 2) AS chg_pct,
    volume
FROM latest_two
WHERE date = (SELECT dt FROM latest_dt)
  AND prev_close > 0
ORDER BY chg_pct ASC
LIMIT 10;

SELECT '=== 6. TOP 10 VOLUME SURGES (VS 20-DAY AVG) ===' AS section;
WITH latest_dt AS (
    SELECT COALESCE(
        (SELECT MAX(date) FROM (SELECT date FROM daily_ohlcv GROUP BY date HAVING COUNT(*) >= 10)),
        (SELECT MAX(date) FROM daily_ohlcv)
    ) AS dt
),
vol_calc AS (
    SELECT
        symbol,
        date,
        close,
        volume,
        AVG(volume) OVER (
            PARTITION BY symbol ORDER BY date
            ROWS BETWEEN 20 PRECEDING AND 1 PRECEDING
        ) AS avg_vol_20d
    FROM daily_ohlcv
)
SELECT
    symbol,
    CAST(date AS VARCHAR) AS date,
    ROUND(close, 2) AS close,
    volume,
    ROUND(avg_vol_20d, 0) AS avg_vol_20d,
    ROUND(volume / NULLIF(avg_vol_20d, 0), 2) AS vol_ratio
FROM vol_calc
WHERE date = (SELECT dt FROM latest_dt)
  AND avg_vol_20d > 0
ORDER BY vol_ratio DESC
LIMIT 10;

SELECT '=== 7. TRADE LOG SUMMARY ===' AS section;
SELECT
    status,
    COUNT(*) AS count,
    ROUND(SUM(qty * entry_price), 2) AS notional_inr
FROM trade_log
GROUP BY status
ORDER BY status;

SELECT '=== 8. RECENT DATE COVERAGE (DETECT PARTIAL INGEST) ===' AS section;
SELECT
    CAST(date AS VARCHAR) AS date,
    COUNT(*) AS symbols
FROM daily_ohlcv
GROUP BY date
ORDER BY date DESC
LIMIT 10;

SELECT '=== 9. STALE SYMBOLS (NOT UPDATED ON LATEST FULL DATE) ===' AS section;
WITH latest_dt AS (
    SELECT COALESCE(
        (SELECT MAX(date) FROM (SELECT date FROM daily_ohlcv GROUP BY date HAVING COUNT(*) >= 10)),
        (SELECT MAX(date) FROM daily_ohlcv)
    ) AS dt
)
SELECT
    symbol,
    CAST(MAX(date) AS VARCHAR) AS last_date,
    COUNT(*) AS bars
FROM daily_ohlcv
GROUP BY symbol
HAVING MAX(date) < (SELECT dt FROM latest_dt)
ORDER BY last_date ASC, symbol ASC
LIMIT 15;
