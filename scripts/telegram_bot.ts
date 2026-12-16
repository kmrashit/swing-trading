import { parseArgs } from "node:util";
import { handleTelegramCommand } from "./telegram/commands.ts";
import { startPollingLoop } from "./telegram/polling.ts";

/**
 * Facade re-exporting all Telegram bot modules from `scripts/telegram/`.
 * Keeps PM2 (`agy-tg`), `package.json`, and tests working without import changes.
 */
export {
  BOT_COMMANDS,
  type BatteryStatus,
  type BotCommandDeps,
  type KiteHoldingSnapshot,
  type KiteSnapshot,
} from "./telegram/types.ts";

export { readBatteryStatus } from "./telegram/system.ts";
export { handleTelegramCommand } from "./telegram/commands.ts";
export { startPollingLoop } from "./telegram/polling.ts";

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      once: { type: "boolean", default: false },
      cmd: { type: "string" },
    },
  });

  if (values.cmd) {
    const out = await handleTelegramCommand(values.cmd);
    console.log(out);
  } else {
    await startPollingLoop({ once: values.once });
  }
}
