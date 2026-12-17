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
  runLiveOrderFn?: (prompt: string) => Promise<string>;
  geminiFn?: typeof callGemini;
  fetchNewsFn?: typeof fetchStockNewsHeadlines;
}

export const BOT_COMMANDS = [
  { command: "listtrade", description: "My open holdings, Kite snapshot & hold-guard" },
  { command: "buytrade", description: "IP-gated real CNC BUY ticket & confirmation" },
  { command: "selltrade", description: "Hold-guard + IP-gated real CNC SELL confirmation" },
  { command: "addtrade", description: "Log mobile BUY or SELL fill cleanly" },
  { command: "logstrade", description: "My last 5 closed trades (Profit / Loss ₹)" },
  { command: "arenatrade", description: "3-metric Arena open holdings & scores" },
  { command: "logsarena", description: "Last 5 closed trades per Arena method (₹ P&L)" },
  { command: "watch", description: "Watched prices (real+Arena unique syms) or set alert" },
  { command: "unwatch", description: "Deactivate active alert: /unwatch SYMBOL" },
  { command: "alerts", description: "Active & triggered BUY/SELL signals by method" },
  { command: "scan", description: "Top breakout setups & market breadth" },
  { command: "explain", description: "AI + math breakdown: /explain SYMBOL" },
  { command: "ask", description: "Ask Gemini analyst: /ask QUESTION" },
  { command: "size", description: "Size trade: /size SYMBOL ENTRY SL [TARGET]" },
  { command: "ltp", description: "Live price & DMA check: /ltp SYMBOL..." },
  { command: "journal", description: "Recent AI post-mortem lessons in journal" },
  { command: "status", description: "DuckDB, market hours, alerts, IP & battery" },
  { command: "preclose", description: "Run 15:05 pre-close exit/entry check now" },
  { command: "eod", description: "Run EOD Bhavcopy ingest, scan & Arena now" },
  { command: "help", description: "Show all bot commands & examples" },
] as const;
