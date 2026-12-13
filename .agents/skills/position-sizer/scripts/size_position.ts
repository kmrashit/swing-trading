import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { DEFAULT_DB_PATH, TOTAL_CAPITAL_INR } from "../../../../scripts/common.ts";
import { DuckDBClient } from "../../../../scripts/db.ts";
import {
  calculatePositionSize,
  countOpenPositions,
  formatCncTicket,
} from "../../../../scripts/sizing.ts";

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      symbol: { type: "string" },
      entry: { type: "string" },
      "stop-loss": { type: "string" },
      target: { type: "string" },
      cash: { type: "string", default: String(TOTAL_CAPITAL_INR) },
      "open-positions": { type: "string" },
      db: { type: "string", default: DEFAULT_DB_PATH },
    },
  });

  if (!values.symbol || !values.entry || !values["stop-loss"]) {
    console.error("Usage: bun run size_position.ts --symbol RELIANCE.NS --entry 1340 --stop-loss 1315 [--target 1405]");
    process.exit(1);
  }

  let openCount =
    values["open-positions"] !== undefined ? Number(values["open-positions"]) : undefined;
  if (openCount === undefined) {
    openCount = existsSync(values.db) ? countOpenPositions(new DuckDBClient(values.db)) : 0;
  }

  const result = calculatePositionSize({
    symbol: values.symbol,
    entryPrice: Number(values.entry),
    stopLoss: Number(values["stop-loss"]),
    target: values.target !== undefined ? Number(values.target) : null,
    openPositionsCount: openCount,
    availableCashInr: Number(values.cash),
  });

  console.log(
    JSON.stringify(
      {
        ...result,
        ticket: formatCncTicket(result),
      },
      null,
      2
    )
  );
  process.exit(result.approved ? 0 : 2);
}
