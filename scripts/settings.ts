import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  DEFAULT_SETTINGS_PATH,
  MAX_HOLD_DAYS,
  MAX_OPEN_POSITIONS,
  MAX_RISK_INR,
  MIN_HOLD_DAYS,
  MIN_RISK_REWARD,
  PROJECT_ROOT,
  TOTAL_CAPITAL_INR,
  loadEnvFile,
} from "./common.ts";
import { writeJsonAtomic } from "./utils/fs.ts";

export interface AppSettings {
  total_capital_inr: number;
  max_risk_inr: number;
  max_open_positions: number;
  min_risk_reward: number;
  min_hold_days: number;
  max_hold_days: number;
  watcher_interval_seconds: number;
  sandbox_mode: boolean;
  eod_sync_top_alerts: number;
  gemini_model: string;
  setup_completed: boolean;
}

export interface SettingFieldMeta {
  key: string;
  label: string;
  storage: "env" | "json";
  type: "text" | "secret" | "number" | "boolean";
  info: string;
  placeholder?: string;
}

export const DEFAULT_APP_SETTINGS: AppSettings = {
  total_capital_inr: TOTAL_CAPITAL_INR,
  max_risk_inr: MAX_RISK_INR,
  max_open_positions: MAX_OPEN_POSITIONS,
  min_risk_reward: MIN_RISK_REWARD,
  min_hold_days: MIN_HOLD_DAYS,
  max_hold_days: MAX_HOLD_DAYS,
  watcher_interval_seconds: 60,
  sandbox_mode: true,
  eod_sync_top_alerts: 5,
  gemini_model: "gemini-3.5-flash-lite",
  setup_completed: false,
};

export const SETTINGS_FIELDS: readonly SettingFieldMeta[] = [
  {
    key: "total_capital_inr",
    label: "Total Capital (INR)",
    storage: "json",
    type: "number",
    info: "Total cash-equity swing capital used for position sizing (default ₹5,000).",
  },
  {
    key: "max_risk_inr",
    label: "Max Risk / Trade (INR)",
    storage: "json",
    type: "number",
    info: "Hard maximum loss per trade (strictly 2% of capital = ₹100 by default).",
  },
  {
    key: "max_open_positions",
    label: "Max Concurrent Positions",
    storage: "json",
    type: "number",
    info: "Maximum simultaneous open CNC stocks (splits capital evenly across slots).",
  },
  {
    key: "min_risk_reward",
    label: "Min Risk : Reward",
    storage: "json",
    type: "number",
    info: "Minimum target-to-stop distance ratio required before recommending any BUY (e.g. 2.5).",
  },
  {
    key: "min_hold_days",
    label: "Min Hold Guard (days)",
    storage: "json",
    type: "number",
    info: "Suppresses premature target/sell alerts before this many trading days (hard STOP_LOSS always fires).",
  },
  {
    key: "max_hold_days",
    label: "Max Hold Horizon (days)",
    storage: "json",
    type: "number",
    info: "Time-stop review triggers after holding this many trading days.",
  },
  {
    key: "watcher_interval_seconds",
    label: "Watcher Poll Interval (s)",
    storage: "json",
    type: "number",
    info: "How often agy-watcher checks live prices during NSE hours (09:15–15:30 IST).",
  },
  {
    key: "eod_sync_top_alerts",
    label: "EOD Synced Buy Watches",
    storage: "json",
    type: "number",
    info: "How many top EOD setups automatically get added to the watcher To-Buy list.",
  },
  {
    key: "gemini_model",
    label: "Gemini Model",
    storage: "json",
    type: "text",
    info: "Model name used for optional AI setup filtering, pre-close tie-breakers & Arena Track 3.",
    placeholder: "gemini-3.5-flash-lite",
  },
  {
    key: "sandbox_mode",
    label: "Sandbox Paper Mode",
    storage: "json",
    type: "boolean",
    info: "Simulates Arena tracks on paper without placing real Zerodha orders.",
  },
  {
    key: "TELEGRAM_BOT_TOKEN",
    label: "Telegram Bot Token",
    storage: "env",
    type: "secret",
    info: "Secret token from @BotFather. Enables phone BUY/SELL briefs & interactive bot commands. Stored in .env (chmod 600).",
    placeholder: "Leave blank to keep existing",
  },
  {
    key: "TELEGRAM_CHAT_ID",
    label: "Telegram Chat ID",
    storage: "env",
    type: "text",
    info: "Your numeric Telegram chat ID so only you receive alerts and can run commands.",
    placeholder: "e.g. 123456789",
  },
  {
    key: "ALLOWED_STATIC_IP",
    label: "Allowed Static IPv4",
    storage: "env",
    type: "text",
    info: "Whitelisted outbound static IP for Zerodha Kite MCP order calls. On mismatch, alerts route to Telegram instead.",
    placeholder: "e.g. 49.200.31.58",
  },
  {
    key: "GEMINI_API_KEY",
    label: "Gemini API Key",
    storage: "env",
    type: "secret",
    info: "Optional Google AI Studio API key for AI filtering, post-mortems & Arena Track 3. Stored in .env.",
    placeholder: "Leave blank to keep existing",
  },
  {
    key: "PRICE_FEED_URL",
    label: "Custom Price Feed URL",
    storage: "env",
    type: "text",
    info: "Optional HTTP JSON endpoint returning live prices; falls back to Yahoo chart quotes when empty.",
    placeholder: "Optional",
  },
  {
    key: "DB_EXPLORER_PASSWORD",
    label: "Dashboard Password",
    storage: "env",
    type: "secret",
    info: "Login password for this Control Center UI. Required when listening on LAN (0.0.0.0).",
    placeholder: "Leave blank to keep existing",
  },
];

export const SECRET_ENV_KEYS = new Set(["TELEGRAM_BOT_TOKEN", "GEMINI_API_KEY", "DB_EXPLORER_PASSWORD"]);
export const EDITABLE_ENV_KEYS = new Set([
  "TELEGRAM_BOT_TOKEN",
  "TELEGRAM_CHAT_ID",
  "ALLOWED_STATIC_IP",
  "GEMINI_API_KEY",
  "PRICE_FEED_URL",
  "DB_EXPLORER_PASSWORD",
]);

export function loadAppSettings(settingsPath: string = DEFAULT_SETTINGS_PATH): AppSettings {
  if (!existsSync(settingsPath)) return { ...DEFAULT_APP_SETTINGS };
  try {
    const raw = JSON.parse(readFileSync(settingsPath, "utf8")) as Partial<AppSettings>;
    return {
      total_capital_inr: Number(raw.total_capital_inr ?? DEFAULT_APP_SETTINGS.total_capital_inr),
      max_risk_inr: Number(raw.max_risk_inr ?? DEFAULT_APP_SETTINGS.max_risk_inr),
      max_open_positions: Number(raw.max_open_positions ?? DEFAULT_APP_SETTINGS.max_open_positions),
      min_risk_reward: Number(raw.min_risk_reward ?? DEFAULT_APP_SETTINGS.min_risk_reward),
      min_hold_days: Number(raw.min_hold_days ?? DEFAULT_APP_SETTINGS.min_hold_days),
      max_hold_days: Number(raw.max_hold_days ?? DEFAULT_APP_SETTINGS.max_hold_days),
      watcher_interval_seconds: Number(
        raw.watcher_interval_seconds ?? DEFAULT_APP_SETTINGS.watcher_interval_seconds
      ),
      sandbox_mode: Boolean(raw.sandbox_mode ?? DEFAULT_APP_SETTINGS.sandbox_mode),
      eod_sync_top_alerts: Number(raw.eod_sync_top_alerts ?? DEFAULT_APP_SETTINGS.eod_sync_top_alerts),
      gemini_model: String(raw.gemini_model ?? DEFAULT_APP_SETTINGS.gemini_model).trim() || DEFAULT_APP_SETTINGS.gemini_model,
      setup_completed: Boolean(raw.setup_completed ?? false),
    };
  } catch {
    return { ...DEFAULT_APP_SETTINGS };
  }
}

export function validateAndSaveAppSettings(
  patch: Record<string, unknown>,
  settingsPath: string = DEFAULT_SETTINGS_PATH
): AppSettings {
  const cur = loadAppSettings(settingsPath);
  const num = (key: string, fallback: number, min: number, max: number): number => {
    if (patch[key] === undefined) return fallback;
    const v = Number(patch[key]);
    if (!Number.isFinite(v) || v < min || v > max) {
      throw new Error(`Invalid '${key}': must be a number between ${min} and ${max}.`);
    }
    return v;
  };

  const next: AppSettings = {
    total_capital_inr: num("total_capital_inr", cur.total_capital_inr, 500, 100_000_000),
    max_risk_inr: num("max_risk_inr", cur.max_risk_inr, 10, 10_000_000),
    max_open_positions: Math.round(num("max_open_positions", cur.max_open_positions, 1, 25)),
    min_risk_reward: num("min_risk_reward", cur.min_risk_reward, 1.0, 15.0),
    min_hold_days: Math.round(num("min_hold_days", cur.min_hold_days, 1, 30)),
    max_hold_days: Math.round(num("max_hold_days", cur.max_hold_days, 1, 120)),
    watcher_interval_seconds: Math.round(num("watcher_interval_seconds", cur.watcher_interval_seconds, 15, 600)),
    sandbox_mode: patch.sandbox_mode === undefined ? cur.sandbox_mode : Boolean(patch.sandbox_mode),
    eod_sync_top_alerts: Math.round(num("eod_sync_top_alerts", cur.eod_sync_top_alerts, 0, 25)),
    gemini_model:
      patch.gemini_model === undefined
        ? cur.gemini_model
        : String(patch.gemini_model).trim() || DEFAULT_APP_SETTINGS.gemini_model,
    setup_completed: true,
  };

  if (next.min_hold_days > next.max_hold_days) {
    throw new Error("min_hold_days cannot be greater than max_hold_days.");
  }

  writeJsonAtomic(settingsPath, next);
  process.env.SANDBOX_MODE = next.sandbox_mode ? "true" : "false";
  process.env.WATCHER_INTERVAL_SECONDS = String(next.watcher_interval_seconds);
  process.env.EOD_SYNC_TOP_ALERTS = String(next.eod_sync_top_alerts);
  process.env.GEMINI_MODEL = next.gemini_model;
  return next;
}

export function updateEnvFile(
  patch: Record<string, string>,
  envPath: string = resolve(PROJECT_ROOT, ".env")
): string[] {
  const cleanEntries: Array<[string, string]> = [];
  for (const [k, rawVal] of Object.entries(patch)) {
    if (!EDITABLE_ENV_KEYS.has(k)) continue;
    const val = String(rawVal ?? "").replace(/[\r\n]/g, "").trim();
    if (!val && SECRET_ENV_KEYS.has(k)) continue; // keep existing secret when left blank
    if (k === "DB_EXPLORER_PASSWORD" && val.length < 6) {
      throw new Error("Dashboard password must be at least 6 characters.");
    }
    cleanEntries.push([k, val]);
  }
  if (cleanEntries.length === 0) return [];

  const existing = existsSync(envPath) ? readFileSync(envPath, "utf8") : "";
  const lines = existing ? existing.split(/\r?\n/) : [];
  const updatedKeys: string[] = [];

  for (const [key, val] of cleanEntries) {
    const idx = lines.findIndex((ln) => new RegExp(`^\\s*${key}=`).test(ln));
    const entry = `${key}=${val}`;
    if (idx >= 0) lines[idx] = entry;
    else lines.push(entry);
    process.env[key] = val;
    updatedKeys.push(key);
  }

  writeFileSync(envPath, lines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n", "utf8");
  try { chmodSync(envPath, 0o600); } catch {}
  return updatedKeys;
}

export function getEnvStatusSummary(envPath: string = resolve(PROJECT_ROOT, ".env")): Record<
  string,
  { isSet: boolean; value?: string; hint?: string }
> {
  loadEnvFile(envPath);
  const out: Record<string, { isSet: boolean; value?: string; hint?: string }> = {};
  for (const key of EDITABLE_ENV_KEYS) {
    const raw = (process.env[key] ?? "").trim();
    if (SECRET_ENV_KEYS.has(key)) {
      out[key] = {
        isSet: raw.length > 0,
        hint: raw.length >= 4 ? `••••${raw.slice(-4)}` : raw.length > 0 ? "••••" : "",
      };
    } else {
      out[key] = { isSet: raw.length > 0, value: raw };
    }
  }
  return out;
}

/** Auto-scaffolds .env (with generated login password) and data/settings.json on first run. */
export function ensureFirstRunConfig(options?: {
  envPath?: string;
  settingsPath?: string;
}): { createdEnv: boolean; createdSettings: boolean; generatedPassword?: string } {
  const envPath = options?.envPath ?? resolve(PROJECT_ROOT, ".env");
  const settingsPath = options?.settingsPath ?? DEFAULT_SETTINGS_PATH;
  let createdEnv = false;
  let createdSettings = false;
  let generatedPassword: string | undefined;

  if (!existsSync(envPath)) {
    generatedPassword = randomBytes(12).toString("base64url");
    const examplePath = resolve(PROJECT_ROOT, ".env.example");
    let template = existsSync(examplePath)
      ? readFileSync(examplePath, "utf8")
      : [
          "ALLOWED_STATIC_IP=",
          "TELEGRAM_BOT_TOKEN=",
          "TELEGRAM_CHAT_ID=",
          "GEMINI_API_KEY=",
          "DB_EXPLORER_HOST=0.0.0.0",
          "DB_EXPLORER_PORT=4213",
          "DB_EXPLORER_PASSWORD=",
        ].join("\n");
    if (/^DB_EXPLORER_PASSWORD=.*$/m.test(template)) {
      template = template.replace(/^DB_EXPLORER_PASSWORD=.*$/m, `DB_EXPLORER_PASSWORD=${generatedPassword}`);
    } else {
      template += `\nDB_EXPLORER_PASSWORD=${generatedPassword}\n`;
    }
    writeFileSync(envPath, template.trimEnd() + "\n", "utf8");
    try { chmodSync(envPath, 0o600); } catch {}
    createdEnv = true;
    loadEnvFile(envPath);
  }

  if (!existsSync(settingsPath)) {
    writeJsonAtomic(settingsPath, DEFAULT_APP_SETTINGS);
    createdSettings = true;
  }

  return { createdEnv, createdSettings, generatedPassword };
}
