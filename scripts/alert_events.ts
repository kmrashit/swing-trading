import { existsSync, readFileSync } from "node:fs";
import { DEFAULT_ALERT_EVENTS_PATH, getIstParts } from "./common.ts";
import { writeJsonAtomic } from "./utils/fs.ts";

export type AlertEventType = "BUY_ALERT" | "SELL_ALERT" | "GEMINI_SUGGESTION" | "IP_MISMATCH" | "SYSTEM";
export type IpEventStatus = "MATCHED" | "MISMATCH" | "SKIPPED" | "UNCONFIGURED";
export type TelegramDeliveryStatus = "SENT" | "QUEUED" | "SKIPPED";

export interface AlertEventRecord {
  id: string;
  type: AlertEventType;
  symbol: string;
  price: number | null;
  stop_loss: number | null;
  target: number | null;
  suggested_target: number | null;
  source: string;
  message: string;
  ip_status: IpEventStatus;
  telegram_status: TelegramDeliveryStatus;
  created_at: string;
}

const MAX_EVENTS = 200;

export function loadAlertEvents(eventsPath: string = DEFAULT_ALERT_EVENTS_PATH): AlertEventRecord[] {
  if (!existsSync(eventsPath)) return [];
  try {
    const raw = JSON.parse(readFileSync(eventsPath, "utf8")) as { events?: AlertEventRecord[] };
    return Array.isArray(raw.events) ? raw.events : [];
  } catch {
    return [];
  }
}

export function appendAlertEvent(
  event: Omit<AlertEventRecord, "id" | "created_at"> & { created_at?: string },
  eventsPath: string = DEFAULT_ALERT_EVENTS_PATH
): AlertEventRecord {
  const createdAt = event.created_at ?? getIstParts().iso;
  const record: AlertEventRecord = {
    ...event,
    id: `EVT-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    created_at: createdAt,
  };
  const existing = loadAlertEvents(eventsPath);
  const next = [record, ...existing].slice(0, MAX_EVENTS);
  writeJsonAtomic(eventsPath, { events: next });
  return record;
}
