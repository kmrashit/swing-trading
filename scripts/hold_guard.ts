import { MAX_HOLD_DAYS, MIN_HOLD_DAYS, getIstParts, normalizeNseSymbol } from "./common.ts";
import { DuckDBClient } from "./db.ts";

export interface OpenTradeRecord {
  trade_id: string;
  symbol: string;
  qty: number;
  entry_price: number;
  stop_loss: number;
  target: number;
  entry_date: string;
}

export type HoldAction =
  | "STOP_LOSS_EXIT"
  | "HOLD_MIN_WINDOW"
  | "TARGET_HIT"
  | "TIME_STOP_REVIEW"
  | "HOLD_IN_WINDOW";

export interface HoldGuardDecision {
  symbol: string;
  trade_id: string;
  ltp: number;
  entry_date: string;
  as_of_date: string;
  trading_days_held: number;
  action: HoldAction;
  allow_sell_evaluation: boolean;
  reason: string;
}

/**
 * Count weekday (Mon-Fri) trading sessions strictly after entryDateIso up to asOfDateIso.
 * Ensures a stock bought today (days=0) or within < 3 sessions isn't sold prematurely.
 */
export function countTradingDaysHeld(entryDateIso: string, asOfDateIso: string): number {
  const start = new Date(`${entryDateIso.slice(0, 10)}T00:00:00Z`);
  const end = new Date(`${asOfDateIso.slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) {
    return 0;
  }

  let count = 0;
  const cursor = new Date(start.getTime());
  cursor.setUTCDate(cursor.getUTCDate() + 1);
  while (cursor <= end) {
    const day = cursor.getUTCDay();
    if (day !== 0 && day !== 6) {
      count += 1;
    }
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return count;
}

/**
 * Enforce the 3-15 trading day swing holding window:
 * - Hard Stop-Loss (ltp <= stop_loss) ALWAYS triggers immediately for ₹100 risk protection.
 * - Within < 3 trading days, target/discretionary sell alerts are suppressed ("too soon to sell").
 * - At >= 15 trading days, prompts a time-stop review.
 */
export function evaluateHoldGuard(
  position: OpenTradeRecord,
  ltp: number,
  asOfDateIso: string = getIstParts().date
): HoldGuardDecision {
  const symbol = normalizeNseSymbol(position.symbol);
  const daysHeld = countTradingDaysHeld(position.entry_date, asOfDateIso);

  if (ltp <= position.stop_loss) {
    return {
      symbol,
      trade_id: position.trade_id,
      ltp,
      entry_date: position.entry_date,
      as_of_date: asOfDateIso,
      trading_days_held: daysHeld,
      action: "STOP_LOSS_EXIT",
      allow_sell_evaluation: true,
      reason: `Hard stop-loss ₹${position.stop_loss.toFixed(2)} breached (LTP ₹${ltp.toFixed(2)}). Exit immediately regardless of hold duration.`,
    };
  }

  if (daysHeld < MIN_HOLD_DAYS) {
    return {
      symbol,
      trade_id: position.trade_id,
      ltp,
      entry_date: position.entry_date,
      as_of_date: asOfDateIso,
      trading_days_held: daysHeld,
      action: "HOLD_MIN_WINDOW",
      allow_sell_evaluation: false,
      reason: `Bought too recently (${daysHeld}/${MIN_HOLD_DAYS} trading days held). Suppressing sell/target evaluation while above GTT stop ₹${position.stop_loss.toFixed(2)}.`,
    };
  }

  if (position.target > 0 && ltp >= position.target) {
    return {
      symbol,
      trade_id: position.trade_id,
      ltp,
      entry_date: position.entry_date,
      as_of_date: asOfDateIso,
      trading_days_held: daysHeld,
      action: "TARGET_HIT",
      allow_sell_evaluation: true,
      reason: `Target ₹${position.target.toFixed(2)} reached after ${daysHeld} trading days.`,
    };
  }

  if (daysHeld >= MAX_HOLD_DAYS) {
    return {
      symbol,
      trade_id: position.trade_id,
      ltp,
      entry_date: position.entry_date,
      as_of_date: asOfDateIso,
      trading_days_held: daysHeld,
      action: "TIME_STOP_REVIEW",
      allow_sell_evaluation: true,
      reason: `Reached ${daysHeld}/${MAX_HOLD_DAYS} trading-day swing horizon; review for time-stop exit.`,
    };
  }

  return {
    symbol,
    trade_id: position.trade_id,
    ltp,
    entry_date: position.entry_date,
    as_of_date: asOfDateIso,
    trading_days_held: daysHeld,
    action: "HOLD_IN_WINDOW",
    allow_sell_evaluation: false,
    reason: `Holding cleanly in swing window (${daysHeld}/${MAX_HOLD_DAYS} trading days).`,
  };
}

export function fetchOpenTrades(db: DuckDBClient): OpenTradeRecord[] {
  const rows = db.query<{
    trade_id: string;
    symbol: string;
    qty: number;
    entry_price: number;
    stop_loss: number;
    target: number;
    entry_date: string;
  }>(
    "SELECT trade_id, symbol, qty, entry_price, stop_loss, target, " +
      "CAST(CAST(updated_at AS DATE) AS VARCHAR) AS entry_date " +
      "FROM trade_log " +
      "WHERE UPPER(status) IN ('OPEN', 'ACTIVE')"
  );
  return rows.map((r) => ({
    trade_id: String(r.trade_id),
    symbol: normalizeNseSymbol(String(r.symbol)),
    qty: Number(r.qty),
    entry_price: Number(r.entry_price),
    stop_loss: Number(r.stop_loss),
    target: Number(r.target),
    entry_date: String(r.entry_date),
  }));
}
