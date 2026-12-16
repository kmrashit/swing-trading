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
  DEFAULT_SANDBOX_PATH,
  DEFAULT_WATCHLIST_PATH,
  getIstParts,
  loadEnvFile,
  normalizeNseSymbol,
} from "./common.ts";
import { DuckDBClient, loadCandlesBySymbol } from "./db.ts";
import { evaluateHoldGuard, fetchOpenTrades } from "./hold_guard.ts";
import { loadAlerts } from "./manage_alerts.ts";
import { sendTelegramMessage } from "./notify.ts";
import {
  computeSandboxEquity,
  evaluateSandboxExits,
  loadSandboxPortfolio,
  openSandboxPosition,
} from "./sandbox.ts";
import {
  loadSandboxArena,
  runSandboxArenaPreCloseCycle,
} from "./sandbox_arena.ts";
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
  sandboxPath?: string;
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
  const sandboxPath = options?.sandboxPath ?? DEFAULT_SANDBOX_PATH;
  const arenaPath = options?.arenaPath ?? DEFAULT_SANDBOX_ARENA_PATH;
  const journalPath = options?.journalPath ?? DEFAULT_JOURNAL_PATH;
  const asOfDate = options?.asOfDate ?? getIstParts().date;
  const sandboxEnabled =
    options?.sandboxEnabled ??
    (process.env.SANDBOX_MODE ?? "true").trim().toLowerCase() !== "false";
  const notifyFn = options?.notifyFn ?? sendTelegramMessage;

  const db = new DuckDBClient(dbPath);
  db.initSchema();
  const realOpenTrades = fetchOpenTrades(db);
  const alerts = loadAlerts(alertsPath).filter((a) => a.status === "ACTIVE");
  const breadth = computeMarketBreadth(db);

  const sbxBefore = sandboxEnabled ? loadSandboxPortfolio(sandboxPath) : null;
  const arenaBefore = sandboxEnabled ? loadSandboxArena(arenaPath) : null;
  const arenaOpenSyms = arenaBefore
    ? [
        ...arenaBefore.tracks.breakout.portfolio.open_positions.map((p) => p.symbol),
        ...arenaBefore.tracks.pullback.portfolio.open_positions.map((p) => p.symbol),
        ...arenaBefore.tracks.gemini_research.portfolio.open_positions.map((p) => p.symbol),
      ]
    : [];
  const symbols = Array.from(
    new Set([
      ...realOpenTrades.map((t) => t.symbol),
      ...alerts.map((a) => normalizeNseSymbol(a.symbol)),
      ...(sbxBefore?.open_positions.map((p) => p.symbol) ?? []),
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

  // 2b. AI pre-close tie-breaker for 15d time-stops and 15:05 provisional breakouts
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
  for (const a of breachedEntries) {
    const sym = normalizeNseSymbol(a.symbol);
    const ltp = ltpMap[sym];
    if (ltp !== undefined) {
      tieBreakerItems.push({
        symbol: sym,
        kind: "PROVISIONAL_ENTRY",
        ltp,
        notes: a.notes,
      });
    }
  }

  const openSymbols = Array.from(
    new Set([
      ...realOpenTrades.map((t) => t.symbol),
      ...(sbxBefore?.open_positions.map((p) => p.symbol) ?? []),
    ])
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

  // 3. Sandbox pre-close execution (exits first, then entries if regime allows and AI didn't veto SKIP)
  const sbxClosed = [];
  const sbxOpened = [];
  let arenaPreRes: Awaited<ReturnType<typeof runSandboxArenaPreCloseCycle>> | null = null;
  if (sandboxEnabled) {
    const exitRes = evaluateSandboxExits({ ltpMap, asOfDate, sandboxPath });
    sbxClosed.push(...exitRes.closed_trades);

    for (const t of exitRes.closed_trades) {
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

    if (breadth.regime !== "DEFENSIVE") {
      for (const a of breachedEntries) {
        const sym = normalizeNseSymbol(a.symbol);
        const ltp = ltpMap[sym];
        if (ltp === undefined || !a.stop_loss || !a.target) continue;
        const aiHint = tieBreaker.notes_by_symbol[sym]?.action_hint;
        if (aiHint === "SKIP") continue;

        const openRes = openSandboxPosition({
          symbol: sym,
          entryPrice: ltp,
          stopLoss: a.stop_loss,
          target: a.target,
          entryDate: asOfDate,
          notes: `15:05 Pre-Close (${a.notes})`,
          ltpMap,
          sandboxPath,
        });
        if (openRes.opened && openRes.position) {
          sbxOpened.push(openRes.position);
        }
      }
    }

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
  }

  const lines = [
    `<b>⏰ 15:05 IST Pre-Close Check</b> (${esc(asOfDate)})`,
    `Regime: <b>${esc(breadth.regime)}</b> | 25 mins left before NSE close`,
  ];

  if (realExitAlerts.length > 0) {
    lines.push("\n<b>🚨 Same-Day Exit Window (Real Positions):</b>");
    for (const d of realExitAlerts) {
      const aiNote = tieBreaker.notes_by_symbol[d.symbol];
      lines.push(
        `• <b>SELL ${esc(d.symbol)}</b> (${d.qty} qty) @ ₹${d.ltp.toFixed(2)} — <code>${esc(d.action)}</code>\n  ${esc(d.reason)}` +
          (aiNote ? `\n  🤖 <b>${esc(aiNote.action_hint)}:</b> ${esc(aiNote.rationale)}` : "")
      );
    }
  } else {
    lines.push("\nReal Positions: No pre-close exits triggered.");
  }

  if (breachedEntries.length > 0) {
    lines.push("\n<b>📈 Active Watches Above Trigger Before Close:</b>");
    for (const a of breachedEntries) {
      const sym = normalizeNseSymbol(a.symbol);
      const ltp = ltpMap[sym];
      const aiNote = tieBreaker.notes_by_symbol[sym];
      lines.push(
        `• <b>${esc(sym)}</b> LTP ₹${ltp.toFixed(2)} (&gt; ₹${a.price.toFixed(2)}) | SL ₹${a.stop_loss ?? "-"} | Tgt ₹${a.target ?? "-"}` +
          (aiNote ? `\n  🤖 <b>${esc(aiNote.action_hint)}:</b> ${esc(aiNote.rationale)}` : "")
      );
    }
  }

  if (sandboxEnabled) {
    const sbxNow = loadSandboxPortfolio(sandboxPath);
    const eq = computeSandboxEquity(sbxNow, ltpMap);
    lines.push(
      `\n<b>🧪 Sandbox Pre-Close:</b> Closed ${sbxClosed.length}, Opened ${sbxOpened.length} | Equity <b>₹${eq.total_equity_inr.toFixed(2)}</b> (${sbxNow.open_positions.length}/2 open)`
    );
    for (const t of sbxClosed) {
      lines.push(
        `  • [CLOSED] ${esc(t.symbol)} @ ₹${t.exit_price.toFixed(2)} | Net ${t.net_pnl_inr >= 0 ? "+" : "-"}₹${Math.abs(t.net_pnl_inr).toFixed(2)} (${esc(t.exit_reason)})`
      );
    }
    for (const p of sbxOpened) {
      lines.push(
        `  • [OPENED] ${esc(p.symbol)} ${p.qty} @ ₹${p.entry_price.toFixed(2)} (SL ₹${p.stop_loss.toFixed(2)})`
      );
    }
    if (arenaPreRes) {
      const c = arenaPreRes.closed_today;
      if (c.breakout + c.pullback + c.gemini_research > 0) {
        lines.push(
          `  • Arena Exits: Breakout ${c.breakout} | Pullback ${c.pullback} | Gemini ${c.gemini_research}`
        );
      }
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
      sandbox: { type: "string", default: DEFAULT_SANDBOX_PATH },
      "prices-json": { type: "string" },
      "skip-notify": { type: "boolean", default: false },
      "skip-ai": { type: "boolean", default: false },
    },
  });

  const res = await runPreClosePipeline({
    dbPath: values.db,
    alertsPath: values.alerts,
    watchlistPath: values.watchlist,
    sandboxPath: values.sandbox,
    pricesJsonPath: values["prices-json"],
    skipNotify: values["skip-notify"],
    skipAi: values["skip-ai"],
  });
  console.log(JSON.stringify(res, null, 2));
}
