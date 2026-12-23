import { parseArgs } from "node:util";
import {
  evaluatePreCloseTieBreaker,
  generateAndLogTradePostMortem,
  type PreCloseTieBreakerItem,
  type callGemini,
} from "./ai_analyst.ts";
import {
  DEFAULT_ALERTS_PATH,
  DEFAULT_DB_PATH,
  DEFAULT_JOURNAL_PATH,
  DEFAULT_SANDBOX_ARENA_PATH,
  DEFAULT_WATCHLIST_PATH,
  getIstParts,
  isWithinIstWindow,
  loadEnvFile,
  normalizeNseSymbol,
} from "./common.ts";
import { DuckDBClient, loadCandlesBySymbol } from "./db.ts";
import { evaluateHoldGuard, fetchOpenTrades } from "./hold_guard.ts";
import { loadAlerts } from "./manage_alerts.ts";
import { sendTelegramOrQueue, type sendTelegramMessage } from "./notify.ts";
import { type SandboxClosedTrade, type SandboxOpenPosition } from "./sandbox.ts";
import {
  getAllArenaOpenSymbols,
  getArenaOpenPositions,
  runArenaBreakoutIntradayCycle,
  runSandboxArenaPreCloseCycle,
} from "./sandbox_arena.ts";
import { ALL_STRATEGY_IDS } from "./strategies/registry.ts";
import { fetchLtpMap, isAlertBreached } from "./watcher.ts";
import { computeMarketBreadth } from "../.agents/skills/market-breadth-analyzer/scripts/breadth.ts";

const esc = (s: unknown): string =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

export async function runPreClosePipeline(options?: {
  dbPath?: string;
  alertsPath?: string;
  watchlistPath?: string;
  arenaPath?: string;
  journalPath?: string;
  pricesJsonPath?: string;
  asOfDate?: string;
  sandboxEnabled?: boolean;
  skipNotify?: boolean;
  skipAi?: boolean;
  fetchLtpFn?: (symbols: string[]) => Promise<Record<string, number>>;
  notifyFn?: typeof sendTelegramMessage;
  geminiFn?: typeof callGemini;
}): Promise<Record<string, unknown>> {
  loadEnvFile();
  const dbPath = options?.dbPath ?? DEFAULT_DB_PATH;
  const alertsPath = options?.alertsPath ?? DEFAULT_ALERTS_PATH;
  const arenaPath = options?.arenaPath ?? DEFAULT_SANDBOX_ARENA_PATH;
  const journalPath = options?.journalPath ?? DEFAULT_JOURNAL_PATH;
  const asOfDate = options?.asOfDate ?? getIstParts().date;
  const sandboxEnabled =
    options?.sandboxEnabled ??
    (process.env.SANDBOX_MODE ?? "true").trim().toLowerCase() !== "false";
  const notifyFn = options?.notifyFn ?? sendTelegramOrQueue;

  const db = new DuckDBClient(dbPath);
  db.initSchema();
  const realOpenTrades = fetchOpenTrades(db);
  const alerts = loadAlerts(alertsPath).filter((a) => a.status === "ACTIVE");
  const breadth = computeMarketBreadth(db);

  const arenaOpenSyms = sandboxEnabled ? getAllArenaOpenSymbols(arenaPath) : [];
  const symbols = Array.from(
    new Set([
      ...realOpenTrades.map((t) => t.symbol),
      ...alerts.map((a) => normalizeNseSymbol(a.symbol)),
      ...arenaOpenSyms,
    ])
  );

  const ltpMap =
    symbols.length === 0
      ? {}
      : options?.fetchLtpFn
        ? await options.fetchLtpFn(symbols)
        : await fetchLtpMap({ symbols, pricesJsonPath: options?.pricesJsonPath });

  // 1. Check real open positions for same-day pre-close exits (TARGET_HIT / TIME_STOP / STOP_LOSS)
  const realExitAlerts = [];
  for (const pos of realOpenTrades) {
    const ltp = ltpMap[pos.symbol];
    if (ltp === undefined) continue;
    const dec = evaluateHoldGuard(pos, ltp, asOfDate);
    if (dec.allow_sell_evaluation) {
      realExitAlerts.push({ ...dec, qty: pos.qty, stop_loss: pos.stop_loss, target: pos.target });
    }
  }

  // 2. Check active breakout alerts already triggered before close
  const breachedEntries = alerts.filter((a) => {
    const ltp = ltpMap[normalizeNseSymbol(a.symbol)];
    return ltp !== undefined && a.condition === "ABOVE" && isAlertBreached(a, ltp);
  });

  // 2b. AI pre-close tie-breaker for real open-position 15d time-stops only (never blocks breakout entries)
  const tieBreakerItems: PreCloseTieBreakerItem[] = [];
  for (const d of realExitAlerts) {
    if (d.action === "TIME_STOP_REVIEW") {
      tieBreakerItems.push({
        symbol: d.symbol,
        kind: "TIME_STOP_EXIT",
        ltp: d.ltp,
        notes: d.reason,
      });
    }
  }

  const breakoutOpenSyms = sandboxEnabled
    ? getArenaOpenPositions(arenaPath, "breakout").map((p) => p.symbol)
    : [];
  const openSymbols = Array.from(
    new Set([...realOpenTrades.map((t) => t.symbol), ...breakoutOpenSyms])
  );
  let tieBreaker = { used_ai: false, notes_by_symbol: {} as Record<string, { action_hint: string; rationale: string }> };
  if (!options?.skipAi && tieBreakerItems.length > 0) {
    const candlesBySymbol = loadCandlesBySymbol(
      db,
      tieBreakerItems.map((i) => i.symbol)
    );
    tieBreaker = await evaluatePreCloseTieBreaker({
      items: tieBreakerItems,
      candlesBySymbol,
      regime: breadth.regime,
      openSymbols,
      geminiFn: options?.geminiFn,
    });
  }

  // 3. Sandbox Arena pre-close execution (exits across enabled tracks, then Track 1 deterministic Breakout entries)
  const sbxClosed: SandboxClosedTrade[] = [];
  const sbxOpened: SandboxOpenPosition[] = [];
  let arenaPreRes: Awaited<ReturnType<typeof runSandboxArenaPreCloseCycle>> | null = null;
  if (sandboxEnabled) {
    const arenaCandles =
      arenaOpenSyms.length > 0 ? loadCandlesBySymbol(db, arenaOpenSyms) : new Map();
    arenaPreRes = await runSandboxArenaPreCloseCycle({
      candlesBySymbol: arenaCandles,
      ltpMap,
      breadth,
      asOfDate,
      arenaPath,
      skipAi: options?.skipAi,
      geminiFn: options?.geminiFn,
    });
    for (const id of ALL_STRATEGY_IDS) {
      sbxClosed.push(...(arenaPreRes.closed_trades_by_track[id] ?? []));
    }

    if (breadth.regime !== "DEFENSIVE") {
      const preCloseEntries = breachedEntries
        .filter((a) => a.stop_loss > 0 && a.target > 0)
        .map((a) => {
          const sym = normalizeNseSymbol(a.symbol);
          return {
            symbol: sym,
            entryPrice: ltpMap[sym],
            stopLoss: a.stop_loss,
            target: a.target,
            notes: `15:05 Pre-Close (${a.notes})`,
          };
        });

      if (preCloseEntries.length > 0) {
        const intraRes = runArenaBreakoutIntradayCycle({
          ltpMap,
          entries: preCloseEntries,
          asOfDate,
          arenaPath,
        });
        sbxOpened.push(...intraRes.opened_positions);
      }
    }

    for (const t of sbxClosed) {
      await generateAndLogTradePostMortem({
        symbol: t.symbol,
        source: "SANDBOX",
        qty: t.qty,
        entryDate: t.entry_date,
        exitDate: t.exit_date,
        entryPrice: t.entry_price,
        exitPrice: t.exit_price,
        netPnlInr: t.net_pnl_inr,
        rMultiple: t.r_multiple,
        daysHeld: t.days_held,
        exitReason: t.exit_reason,
        regime: breadth.regime,
        journalPath,
        geminiFn: options?.skipAi
          ? async () => ({ ok: false, text: "", latency_ms: 0, model: "disabled" })
          : options?.geminiFn,
      });
    }
  }

  const lines = [
    `<b>⏰ Pre-Close 15:05</b> (${esc(asOfDate)} | <b>${esc(breadth.regime)}</b>)`,
  ];

  if (realExitAlerts.length > 0) {
    lines.push(`\n<b>🚨 Exits (${realExitAlerts.length}):</b>`);
    for (const d of realExitAlerts) {
      const aiNote = tieBreaker.notes_by_symbol[d.symbol];
      lines.push(
        `• <b>SELL ${esc(d.symbol)}</b> ×${d.qty} @ ₹${d.ltp.toFixed(0)} [${esc(d.action)}]` +
          (aiNote ? ` — ${esc(aiNote.action_hint)}: ${esc(aiNote.rationale.slice(0, 60))}` : "")
      );
    }
  }

  if (breachedEntries.length > 0) {
    lines.push(`\n<b>📈 Breakouts Hit (${breachedEntries.length}):</b>`);
    for (const a of breachedEntries) {
      const sym = normalizeNseSymbol(a.symbol);
      const ltp = ltpMap[sym];
      lines.push(
        `• <b>${esc(sym)}</b> ₹${ltp.toFixed(0)} (&gt;₹${a.price.toFixed(0)}) | SL ₹${a.stop_loss ?? "-"} Tgt ₹${a.target ?? "-"}`
      );
    }
  }

  if (realExitAlerts.length === 0 && breachedEntries.length === 0) {
    lines.push(`Real: 0 exits | Watches: 0 hit`);
  }

  if (sandboxEnabled && arenaPreRes) {
    const t1 = arenaPreRes.summary.tracks.breakout;
    const c = arenaPreRes.closed_today;
    lines.push(
      `Arena T1: ₹${t1.equity_inr.toFixed(0)} (${t1.open_count}/2) | Closed ${sbxClosed.length}, Open +${sbxOpened.length}`
    );
    if (sbxClosed.length > 0) {
      lines.push(
        `Exits: B${c.breakout} P${c.pullback} G${c.gemini_research} V${c.vcp_squeeze} R${c.rsi2_reversion} F${c.flag_momentum}`
      );
      for (const t of sbxClosed) {
        lines.push(
          `• OUT ${esc(t.symbol)} @ ₹${t.exit_price.toFixed(0)} (${t.net_pnl_inr >= 0 ? "+" : "-"}₹${Math.abs(t.net_pnl_inr).toFixed(0)} ${esc(t.exit_reason)})`
        );
      }
    }
    for (const p of sbxOpened) {
      lines.push(`• IN ${esc(p.symbol)} ×${p.qty} @ ₹${p.entry_price.toFixed(0)} (SL ₹${p.stop_loss.toFixed(0)})`);
    }
  }

  if (!options?.skipNotify) {
    await notifyFn(lines.join("\n"), { parseMode: "HTML" });
  }

  return {
    as_of_date: asOfDate,
    regime: breadth.regime,
    real_exit_alerts: realExitAlerts,
    breached_entries: breachedEntries.map((b) => b.symbol),
    ai_tie_breaker: tieBreaker,
    sandbox_closed: sbxClosed,
    sandbox_opened: sbxOpened,
    arena_closed: arenaPreRes?.closed_today ?? null,
  };
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      db: { type: "string", default: DEFAULT_DB_PATH },
      alerts: { type: "string", default: DEFAULT_ALERTS_PATH },
      watchlist: { type: "string", default: DEFAULT_WATCHLIST_PATH },
      arena: { type: "string", default: DEFAULT_SANDBOX_ARENA_PATH },
      "prices-json": { type: "string" },
      "skip-notify": { type: "boolean", default: false },
      "skip-ai": { type: "boolean", default: false },
      scheduled: { type: "boolean", default: false },
    },
  });

  if (values.scheduled && !isWithinIstWindow(14, 55, 15, 25)) {
    console.log(
      JSON.stringify({
        skipped: "outside pre-close window (Mon-Fri 14:55-15:25 IST)",
        ist: getIstParts().iso,
      })
    );
    process.exit(0);
  }

  const res = await runPreClosePipeline({
    dbPath: values.db,
    alertsPath: values.alerts,
    watchlistPath: values.watchlist,
    arenaPath: values.arena,
    pricesJsonPath: values["prices-json"],
    skipNotify: values["skip-notify"],
    skipAi: values["skip-ai"],
  });
  console.log(JSON.stringify(res, null, 2));
}
