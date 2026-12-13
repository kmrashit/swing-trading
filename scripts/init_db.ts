import { parseArgs } from "node:util";
import { DEFAULT_DB_PATH } from "./common.ts";
import { DuckDBClient } from "./db.ts";

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      db: { type: "string", default: DEFAULT_DB_PATH },
    },
  });

  const client = new DuckDBClient(values.db);
  client.initSchema();
  const tables = client.query<{ table_name: string }>(
    "SELECT table_name FROM information_schema.tables " +
      "WHERE table_schema = 'main' ORDER BY table_name"
  );
  console.log(
    JSON.stringify(
      {
        db_path: client.dbPath,
        tables: tables.map((row) => row.table_name),
      },
      null,
      2
    )
  );
}
