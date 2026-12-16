import { type callGemini, type fetchStockNewsHeadlines } from "../ai_analyst.ts";
import { type LocalIpInfo, type StaticIpCheckResult } from "../check_ip.ts";

export interface KiteHoldingSnapshot {
  symbol: string;
  qty: number;
  avg_cost: number;
  ltp?: number;
  stop_loss?: number | null;
  target?: number | null;
}

export interface KiteSnapshot {
  synced_at: string;
  available_cash_inr?: number;
  holdings?: KiteHoldingSnapshot[];
  notes?: string;
}

export interface BatteryStatus {
  percentage: number;
  status: string;
}

export interface BotCommandDeps {
  dbPath?: string;
  alertsPath?: string;
  watchlistPath?: string;
  journalPath?: string;
  kiteSnapshotPath?: string;
  sandboxPath?: string;
  arenaPath?: string;
  shadowPath?: string;
  pricesJsonPath?: string;
  asOfDate?: string;
  skipAi?: boolean;
  verifyIpFn?: () => Promise<StaticIpCheckResult>;
  getLocalIpsFn?: () => LocalIpInfo[];
  getBatteryFn?: () => BatteryStatus | null;
  fetchLtpFn?: (symbols: string[]) => Promise<Record<string, number>>;
  runEodFn?: () => Promise<Record<string, unknown>>;
  runPreCloseFn?: () => Promise<Record<string, unknown>>;
  runLiveKiteFn?: () => Promise<string>;
  geminiFn?: typeof callGemini;
  fetchNewsFn?: typeof fetchStockNewsHeadlines;
}

export const BOT_COMMANDS = [
  { command: "holdings", description: "Portfolio, P&L, cash margin, hold-guard & GTTs" },
  { command: "sandbox", description: "Compounding paper portfolio, P&L & net fees" },
  { command: "sandboxtrades", description: "Recent closed sandbox paper trades" },
  { command: "arena", description: "3-metric sandbox: Breakout vs Pullback vs Gemini" },
  { command: "scan", description: "Top breakout & near-breakout swing setups" },
  { command: "explain", description: "AI + math breakdown: /explain SYMBOL" },
  { command: "ask", description: "Ask Gemini analyst: /ask QUESTION" },
  { command: "ailog", description: "30-day AI A/B filter vs skipped shadow log" },
  { command: "breadth", description: "NSE watchlist breadth & market regime" },
  { command: "alerts", description: "List active & recently triggered price alerts" },
  { command: "watch", description: "Set alert: /watch SYMBOL ABOVE PRICE [SL] [TGT]" },
  { command: "unwatch", description: "Deactivate active alert: /unwatch SYMBOL" },
  { command: "size", description: "Size trade: /size SYMBOL ENTRY SL [TARGET]" },
  { command: "ltp", description: "Live price & DMA check: /ltp SYMBOL..." },
  { command: "trades", description: "Recent open & closed trades in trade_log" },
  { command: "logtrade", description: "Log fill: /logtrade BUY SYM QTY ENTRY SL TGT" },
  { command: "closetrade", description: "Close open trade: /closetrade SYM EXIT_PRICE" },
  { command: "journal", description: "Recent decision journal entries" },
  { command: "status", description: "DuckDB, market hours, alerts, IP & battery" },
  { command: "preclose", description: "Run 15:05 pre-close exit/entry check now" },
  { command: "eod", description: "Run EOD Bhavcopy ingest, scan & digest now" },
  { command: "help", description: "Show all bot commands & examples" },
] as const;
