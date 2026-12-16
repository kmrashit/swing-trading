import { loadEnvFile } from "../common.ts";
import { httpRequest } from "../http.ts";
import { sendTelegramMessage } from "../notify.ts";
import { escHtml } from "../utils/format.ts";
import { handleTelegramCommand } from "./commands.ts";
import { BOT_COMMANDS } from "./types.ts";

async function sendChunkedHtml(
  text: string,
  botToken: string,
  chatId: string
): Promise<void> {
  const maxLen = 3900;
  if (text.length <= maxLen) {
    await sendTelegramMessage(text, { botToken, chatId, parseMode: "HTML" });
    return;
  }
  const lines = text.split("\n");
  let chunk = "";
  for (const line of lines) {
    if (chunk.length + line.length + 1 > maxLen && chunk.length > 0) {
      await sendTelegramMessage(chunk, { botToken, chatId, parseMode: "HTML" });
      chunk = "";
    }
    chunk += (chunk ? "\n" : "") + line;
  }
  if (chunk) {
    await sendTelegramMessage(chunk, { botToken, chatId, parseMode: "HTML" });
  }
}

async function registerBotCommands(botToken: string): Promise<void> {
  try {
    await httpRequest(`https://api.telegram.org/bot${botToken}/setMyCommands`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ commands: BOT_COMMANDS }),
      timeoutMs: 10_000,
    });
  } catch (err) {
    console.warn(`[tg] Failed to register Telegram commands: ${String(err)}`);
  }
}

interface TelegramUpdate {
  update_id: number;
  message?: {
    message_id: number;
    date?: number;
    text?: string;
    chat?: { id?: number | string };
  };
}

export async function startPollingLoop(options?: {
  once?: boolean;
  pollTimeoutSec?: number;
}): Promise<void> {
  loadEnvFile();
  const botToken = (process.env.TELEGRAM_BOT_TOKEN ?? "").trim();
  const allowedChatId = (process.env.TELEGRAM_CHAT_ID ?? "").trim();
  if (!botToken || !allowedChatId) {
    throw new Error("TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID must be set in .env");
  }

  await registerBotCommands(botToken);
  const pollTimeout = options?.pollTimeoutSec ?? 25;
  let offset = 0;

  console.log(`[tg] Telegram bot polling started for chat_id=${allowedChatId}`);

  while (true) {
    try {
      const resp = await httpRequest(
        `https://api.telegram.org/bot${botToken}/getUpdates?offset=${offset}&timeout=${pollTimeout}&allowed_updates=${encodeURIComponent(
          JSON.stringify(["message"])
        )}`,
        { timeoutMs: (pollTimeout + 10) * 1000 }
      );
      if (!resp.ok) {
        console.error(`[tg] getUpdates HTTP ${resp.status}: ${resp.text}`);
        await Bun.sleep(5000);
      } else {
        const parsed = JSON.parse(resp.text) as { ok?: boolean; result?: TelegramUpdate[] };
        const updates = parsed.result ?? [];
        for (const upd of updates) {
          offset = Math.max(offset, upd.update_id + 1);
          const msg = upd.message;
          if (!msg?.text) continue;
          const chatId = String(msg.chat?.id ?? "");
          if (chatId !== allowedChatId) {
            console.warn(`[tg] Ignored message from unauthorized chat_id=${chatId}`);
            continue;
          }
          // Skip stale queued commands older than 5 minutes after a restart
          const nowSec = Math.floor(Date.now() / 1000);
          if (msg.date && nowSec - msg.date > 300) continue;

          try {
            const reply = await handleTelegramCommand(msg.text);
            await sendChunkedHtml(reply, botToken, allowedChatId);
          } catch (cmdErr) {
            await sendChunkedHtml(
              `<b>⚠️ Command Error</b>\n<code>${escHtml(cmdErr)}</code>`,
              botToken,
              allowedChatId
            );
          }
        }
      }
    } catch (err) {
      console.error(`[tg] Polling error: ${String(err)}`);
      await Bun.sleep(5000);
    }

    if (options?.once) break;
  }
}
