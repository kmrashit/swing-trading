import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { DEFAULT_ALERTS_PATH, getIstParts, normalizeNseSymbol } from "./common.ts";

export type AlertCondition = "ABOVE" | "BELOW" | "STOP_LOSS" | "TARGET";
export type AlertStatus = "ACTIVE" | "TRIGGERED" | "INACTIVE";
export type AlertSource = "MANUAL" | "EOD_SCAN";

export interface AlertRule {
  id: string;
  symbol: string;
  condition: AlertCondition;
  price: number;
  stop_loss: number | null;
  target: number | null;
  status: AlertStatus;
  source?: AlertSource;
  notes: string;
  created_at: string;
  triggered_at: string | null;
}

const VALID_CONDITIONS = new Set<AlertCondition>(["ABOVE", "BELOW", "STOP_LOSS", "TARGET"]);
const VALID_STATUSES = new Set<AlertStatus>(["ACTIVE", "TRIGGERED", "INACTIVE"]);

export function loadAlerts(alertsPath: string = DEFAULT_ALERTS_PATH): AlertRule[] {
  if (!existsSync(alertsPath)) return [];
  const raw = JSON.parse(readFileSync(alertsPath, "utf-8"));
  if (Array.isArray(raw)) return raw as AlertRule[];
  if (raw && typeof raw === "object" && Array.isArray(raw.alerts)) {
    return raw.alerts as AlertRule[];
  }
  throw new Error(`Invalid alerts JSON structure in ${alertsPath}`);
}

export function saveAlerts(alerts: AlertRule[], alertsPath: string = DEFAULT_ALERTS_PATH): void {
  mkdirSync(dirname(alertsPath), { recursive: true });
  const tmpPath = `${alertsPath}.tmp`;
  writeFileSync(tmpPath, JSON.stringify({ alerts }, null, 2) + "\n", "utf-8");
  renameSync(tmpPath, alertsPath);
}

export function upsertAlert(params: {
  symbol: string;
  condition: string;
  price: number;
  stopLoss?: number | null;
  target?: number | null;
  notes?: string;
  source?: AlertSource;
  alertsPath?: string;
}): AlertRule {
  const normSymbol = normalizeNseSymbol(params.symbol);
  const cond = params.condition.trim().toUpperCase() as AlertCondition;
  if (!VALID_CONDITIONS.has(cond)) {
    throw new Error(`Invalid condition: ${params.condition}`);
  }
  if (!Number.isFinite(params.price) || params.price <= 0) {
    throw new Error("Alert price must be positive");
  }

  const roundedPrice = Math.round(params.price * 100) / 100;
  const alertId = `${normSymbol}-${cond}-${roundedPrice.toFixed(2)}`;
  const entry: AlertRule = {
    id: alertId,
    symbol: normSymbol,
    condition: cond,
    price: roundedPrice,
    stop_loss: params.stopLoss != null ? Math.round(params.stopLoss * 100) / 100 : null,
    target: params.target != null ? Math.round(params.target * 100) / 100 : null,
    status: "ACTIVE",
    source: params.source ?? "MANUAL",
    notes: (params.notes ?? "").trim(),
    created_at: getIstParts().iso,
    triggered_at: null,
  };

  const alertsPath = params.alertsPath ?? DEFAULT_ALERTS_PATH;
  const alerts = loadAlerts(alertsPath);
  const existingIdx = alerts.findIndex((a) => a.id === alertId);
  if (existingIdx >= 0) {
    alerts[existingIdx] = entry;
  } else {
    alerts.push(entry);
  }
  saveAlerts(alerts, alertsPath);
  return entry;
}

export function syncEodWatchAlerts(
  eodAlerts: Array<{
    symbol: string;
    price: number;
    stopLoss: number;
    target: number;
    notes: string;
  }>,
  alertsPath: string = DEFAULT_ALERTS_PATH
): AlertRule[] {
  const existing = loadAlerts(alertsPath);
  // Keep all manual rules + any already-triggered historical entries; replace stale ACTIVE EOD_SCAN rules
  const preserved = existing.filter(
    (a) => !(a.source === "EOD_SCAN" && a.status === "ACTIVE")
  );
  saveAlerts(preserved, alertsPath);

  const synced: AlertRule[] = [];
  for (const item of eodAlerts) {
    synced.push(
      upsertAlert({
        symbol: item.symbol,
        condition: "ABOVE",
        price: item.price,
        stopLoss: item.stopLoss,
        target: item.target,
        notes: item.notes,
        source: "EOD_SCAN",
        alertsPath,
      })
    );
  }
  return synced;
}

export function setAlertStatus(
  alertId: string,
  status: string,
  alertsPath: string = DEFAULT_ALERTS_PATH
): AlertRule {
  const normStatus = status.trim().toUpperCase() as AlertStatus;
  if (!VALID_STATUSES.has(normStatus)) {
    throw new Error(`Invalid alert status: ${status}`);
  }
  const alerts = loadAlerts(alertsPath);
  const found = alerts.find((a) => a.id === alertId);
  if (!found) {
    throw new Error(`Alert not found: ${alertId}`);
  }
  found.status = normStatus;
  if (normStatus === "TRIGGERED") {
    found.triggered_at = getIstParts().iso;
  }
  saveAlerts(alerts, alertsPath);
  return found;
}

if (import.meta.main) {
  const [cmd, ...rest] = Bun.argv.slice(2);
  if (!cmd) {
    console.error("Usage: bun run scripts/manage_alerts.ts <add|list|deactivate> ...");
    process.exit(1);
  }

  if (cmd === "list") {
    const { values } = parseArgs({
      args: rest,
      options: { alerts: { type: "string", default: DEFAULT_ALERTS_PATH } },
    });
    console.log(JSON.stringify(loadAlerts(values.alerts), null, 2));
  } else if (cmd === "add") {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: {
        alerts: { type: "string", default: DEFAULT_ALERTS_PATH },
        "stop-loss": { type: "string" },
        target: { type: "string" },
        notes: { type: "string", default: "" },
      },
    });
    const [symbol, condition, rawPrice] = positionals;
    if (!symbol || !condition || !rawPrice) {
      console.error("Usage: bun run scripts/manage_alerts.ts add <SYMBOL> <ABOVE|BELOW|STOP_LOSS|TARGET> <PRICE>");
      process.exit(1);
    }
    const created = upsertAlert({
      symbol,
      condition,
      price: Number(rawPrice),
      stopLoss: values["stop-loss"] ? Number(values["stop-loss"]) : null,
      target: values.target ? Number(values.target) : null,
      notes: values.notes,
      alertsPath: values.alerts,
    });
    console.log(JSON.stringify(created, null, 2));
  } else if (cmd === "deactivate") {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: { alerts: { type: "string", default: DEFAULT_ALERTS_PATH } },
    });
    const [alertId] = positionals;
    if (!alertId) {
      console.error("Usage: bun run scripts/manage_alerts.ts deactivate <ALERT_ID>");
      process.exit(1);
    }
    console.log(JSON.stringify(setAlertStatus(alertId, "INACTIVE", values.alerts), null, 2));
  } else {
    console.error(`Unknown subcommand: ${cmd}`);
    process.exit(1);
  }
}
