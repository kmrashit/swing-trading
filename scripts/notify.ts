import { parseArgs } from "node:util";
import { loadEnvFile } from "./common.ts";
import { httpRequest } from "./http.ts";

export interface NotifyResult {
  sent: boolean;
  skipped?: boolean;
  reason?: string;
  statusCode?: number;
}

export async function sendTelegramMessage(
  text: string,
  options?: {
    botToken?: string;
    chatId?: string;
    parseMode?: "Markdown" | "HTML";
    fetchFn?: typeof fetch;
  }
): Promise<NotifyResult> {
  loadEnvFile();
  const botToken = (options?.botToken ?? process.env.TELEGRAM_BOT_TOKEN ?? "").trim();
  const chatId = (options?.chatId ?? process.env.TELEGRAM_CHAT_ID ?? "").trim();

  if (!botToken || !chatId) {
    return {
      sent: false,
      skipped: true,
      reason: "TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID is not configured.",
    };
  }

  const url = `https://api.telegram.org/bot${botToken}/sendMessage`;
  const payload: Record<string, unknown> = {
    chat_id: chatId,
    text: text.slice(0, 4000),
    disable_web_page_preview: true,
  };
  if (options?.parseMode) {
    payload.parse_mode = options.parseMode;
  }
  const body = JSON.stringify(payload);

  if (options?.fetchFn) {
    const resp = await options.fetchFn(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
      signal: AbortSignal.timeout(10_000),
    });
    if (!resp.ok) {
      throw new Error(`Telegram sendMessage failed (${resp.status}): ${await resp.text()}`);
    }
    return { sent: true, statusCode: resp.status };
  }

  const resp = await httpRequest(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
    timeoutMs: 10_000,
  });

  if (!resp.ok) {
    throw new Error(`Telegram sendMessage failed (${resp.status}): ${resp.text}`);
  }

  return { sent: true, statusCode: resp.status };
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      message: { type: "string" },
    },
  });
  if (!values.message) {
    console.error("Usage: bun run scripts/notify.ts --message 'hello'");
    process.exit(1);
  }
  const res = await sendTelegramMessage(values.message);
  console.log(JSON.stringify(res, null, 2));
}
