import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { DEFAULT_JOURNAL_PATH, getIstParts, normalizeNseSymbol } from "../../../../scripts/common.ts";

export interface JournalEntry {
  timestamp: string;
  symbol: string;
  event: string;
  decision: string;
  regime?: string;
  summary: string;
  tags: string[];
}

const ORDERED_FIELDS: Array<keyof JournalEntry> = [
  "timestamp",
  "symbol",
  "event",
  "decision",
  "regime",
  "summary",
  "tags",
];

function decodeScalar(raw: string): unknown {
  const val = raw.trim();
  if (val === "null" || val === "~" || val === "") return null;
  if (val.startsWith('"') || val.startsWith("[")) return JSON.parse(val);
  return val;
}

export function loadJournal(journalPath: string = DEFAULT_JOURNAL_PATH): JournalEntry[] {
  if (!existsSync(journalPath)) return [];
  const entries: JournalEntry[] = [];
  let current: Record<string, unknown> | null = null;

  for (const rawLine of readFileSync(journalPath, "utf-8").split(/\r?\n/)) {
    let stripped = rawLine.trim();
    if (!stripped || stripped.startsWith("#") || stripped === "entries:" || stripped === "entries: []") {
      continue;
    }
    if (stripped.startsWith("- ")) {
      if (current) entries.push(current as unknown as JournalEntry);
      current = {};
      stripped = stripped.slice(2).trim();
      if (!stripped) continue;
    }
    if (!current || !stripped.includes(":")) continue;
    const colonIdx = stripped.indexOf(":");
    const key = stripped.slice(0, colonIdx).trim();
    const val = stripped.slice(colonIdx + 1);
    current[key] = decodeScalar(val);
  }
  if (current) entries.push(current as unknown as JournalEntry);
  return entries;
}

export function saveJournal(entries: JournalEntry[], journalPath: string = DEFAULT_JOURNAL_PATH): void {
  mkdirSync(dirname(journalPath), { recursive: true });
  const lines = ["# Persistent trade decision, market observation, and post-mortem journal"];
  if (entries.length === 0) {
    lines.push("entries: []");
  } else {
    lines.push("entries:");
    for (const entry of entries) {
      let first = true;
      for (const key of ORDERED_FIELDS) {
        const val = entry[key];
        if (val === undefined) continue;
        const prefix = first ? "  - " : "    ";
        first = false;
        lines.push(`${prefix}${key}: ${JSON.stringify(val)}`);
      }
    }
  }
  const tmpPath = `${journalPath}.tmp`;
  writeFileSync(tmpPath, lines.join("\n") + "\n", "utf-8");
  renameSync(tmpPath, journalPath);
}

export function appendJournalEntry(params: {
  symbol: string;
  event: string;
  decision: string;
  summary: string;
  regime?: string;
  tags?: string[];
  journalPath?: string;
}): JournalEntry {
  const sym =
    params.symbol.trim().toUpperCase() === "MARKET"
      ? "MARKET"
      : normalizeNseSymbol(params.symbol);
  const entry: JournalEntry = {
    timestamp: getIstParts().iso,
    symbol: sym,
    event: params.event.trim().toUpperCase(),
    decision: params.decision.trim().toUpperCase(),
    ...(params.regime ? { regime: params.regime.trim().toUpperCase() } : {}),
    summary: params.summary.trim(),
    tags: (params.tags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean),
  };
  const path = params.journalPath ?? DEFAULT_JOURNAL_PATH;
  const entries = loadJournal(path);
  entries.push(entry);
  saveJournal(entries, path);
  return entry;
}

export function queryJournal(params?: {
  symbol?: string;
  tag?: string;
  event?: string;
  regime?: string;
  limit?: number;
  journalPath?: string;
}): JournalEntry[] {
  let entries = loadJournal(params?.journalPath ?? DEFAULT_JOURNAL_PATH);
  if (params?.symbol) {
    const targetSym =
      params.symbol.trim().toUpperCase() === "MARKET"
        ? "MARKET"
        : normalizeNseSymbol(params.symbol);
    entries = entries.filter((e) => e.symbol === targetSym);
  }
  if (params?.tag) {
    const tagLower = params.tag.trim().toLowerCase();
    entries = entries.filter((e) => Array.isArray(e.tags) && e.tags.includes(tagLower));
  }
  if (params?.event) {
    const evUpper = params.event.trim().toUpperCase();
    entries = entries.filter((e) => e.event === evUpper);
  }
  if (params?.regime) {
    const regUpper = params.regime.trim().toUpperCase();
    entries = entries.filter((e) => e.regime === regUpper);
  }
  return entries.slice(-(params?.limit ?? 10));
}

if (import.meta.main) {
  const [cmd, ...rest] = Bun.argv.slice(2);
  if (cmd === "add") {
    const { values } = parseArgs({
      args: rest,
      options: {
        journal: { type: "string", default: DEFAULT_JOURNAL_PATH },
        symbol: { type: "string" },
        event: { type: "string" },
        decision: { type: "string" },
        regime: { type: "string" },
        summary: { type: "string" },
        tags: { type: "string", default: "" },
      },
    });
    if (!values.symbol || !values.event || !values.decision || !values.summary) {
      console.error("Missing required flags: --symbol --event --decision --summary");
      process.exit(1);
    }
    const created = appendJournalEntry({
      symbol: values.symbol,
      event: values.event,
      decision: values.decision,
      regime: values.regime,
      summary: values.summary,
      tags: values.tags.split(","),
      journalPath: values.journal,
    });
    console.log(JSON.stringify(created, null, 2));
  } else if (cmd === "list") {
    const { values } = parseArgs({
      args: rest,
      options: {
        journal: { type: "string", default: DEFAULT_JOURNAL_PATH },
        symbol: { type: "string" },
        tag: { type: "string" },
        event: { type: "string" },
        regime: { type: "string" },
        limit: { type: "string", default: "10" },
      },
    });
    console.log(
      JSON.stringify(
        queryJournal({
          journalPath: values.journal,
          symbol: values.symbol,
          tag: values.tag,
          event: values.event,
          regime: values.regime,
          limit: Number(values.limit),
        }),
        null,
        2
      )
    );
  } else {
    console.error("Usage: bun run journal.ts <add|list> ...");
    process.exit(1);
  }
}
