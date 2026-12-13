CREATE TABLE IF NOT EXISTS daily_ohlcv (
    date DATE NOT NULL,
    symbol VARCHAR NOT NULL,
    open DOUBLE NOT NULL,
    high DOUBLE NOT NULL,
    low DOUBLE NOT NULL,
    close DOUBLE NOT NULL,
    volume BIGINT NOT NULL,
    PRIMARY KEY (date, symbol)
);

CREATE TABLE IF NOT EXISTS trade_log (
    trade_id VARCHAR PRIMARY KEY,
    symbol VARCHAR NOT NULL,
    side VARCHAR NOT NULL,
    qty INT NOT NULL,
    entry_price DOUBLE NOT NULL,
    stop_loss DOUBLE NOT NULL,
    target DOUBLE NOT NULL,
    status VARCHAR NOT NULL,
    notes VARCHAR,
    updated_at TIMESTAMP NOT NULL
);
