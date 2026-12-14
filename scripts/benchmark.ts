import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, statfsSync, writeFileSync } from "node:fs";
import { cpus, loadavg, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { deflateRawSync } from "node:zlib";
import {
  DEFAULT_BENCHMARK_PATH,
  DEFAULT_DB_PATH,
  DEFAULT_WATCHLIST_PATH,
  getIstParts,
} from "./common.ts";
import { DuckDBClient } from "./db.ts";
import { runEodScan } from "./eod_scan.ts";
import { extractFirstCsvFromZip, loadWatchlist, parseNseBhavcopyCsv } from "./ingest_eod.ts";
import { runBacktest } from "../.agents/skills/backtest-expert/scripts/backtest.ts";
import { computeMarketBreadth } from "../.agents/skills/market-breadth-analyzer/scripts/breadth.ts";

export interface DepartmentScore {
  department: string;
  score: number; // 0..100
  grade: "S" | "A" | "B" | "C" | "D";
  elapsed_ms: number;
  throughput: string;
  details: Record<string, number | string>;
}

export interface DeviceTelemetry {
  arch: string;
  cpu_model: string;
  cpu_cores: number;
  cpu_max_mhz: number;
  load_avg_1m: number;
  load_avg_5m: number;
  mem_total_mb: number;
  mem_available_mb: number;
  swap_total_mb: number;
  swap_used_mb: number;
  disk_total_gb: number;
  disk_free_gb: number;
  duckdb_size_mb: number;
  process_rss_mb: number;
}

export interface BenchmarkReport {
  generated_at: string;
  telemetry: DeviceTelemetry;
  overall_score: number;
  overall_grade: "S" | "A" | "B" | "C" | "D";
  departments: DepartmentScore[];
  recommendations: string[];
}

const round2 = (n: number): number => Math.round(n * 100) / 100;
const clampScore = (s: number): number => Math.max(0, Math.min(100, Math.round(s)));

function scoreToGrade(score: number): "S" | "A" | "B" | "C" | "D" {
  if (score >= 90) return "S";
  if (score >= 75) return "A";
  if (score >= 60) return "B";
  if (score >= 40) return "C";
  return "D";
}

function readMemInfoKb(): Record<string, number> {
  const out: Record<string, number> = {};
  try {
    const raw = readFileSync("/proc/meminfo", "utf-8");
    for (const line of raw.split(/\r?\n/)) {
      const m = line.match(/^([^:]+):\s+(\d+)/);
      if (m) out[m[1]] = Number(m[2]);
    }
  } catch {
    // non-Linux fallback
  }
  return out;
}

function readCpuDetails(): { model: string; maxMhz: number } {
  try {
    const proc = Bun.spawnSync(["lscpu"], { stdout: "pipe", stderr: "pipe" });
    if (proc.exitCode === 0) {
      const text = new TextDecoder().decode(proc.stdout);
      const models = Array.from(text.matchAll(/Model name:\s*(.+)/g)).map((m) => m[1].trim());
      const mhzs = Array.from(text.matchAll(/CPU max MHz:\s*([\d.]+)/g)).map((m) => Number(m[1]));
      return {
        model: models.length > 0 ? models.join(" + ") : cpus()[0]?.model ?? "ARM64",
        maxMhz: mhzs.length > 0 ? Math.max(...mhzs) : cpus()[0]?.speed ?? 0,
      };
    }
  } catch {
    // ignore
  }
  const list = cpus();
  return {
    model: list[0]?.model ?? "unknown",
    maxMhz: list[0]?.speed ?? 0,
  };
}

export function collectDeviceTelemetry(dbPath: string = DEFAULT_DB_PATH): DeviceTelemetry {
  const mem = readMemInfoKb();
  const cpuInfo = readCpuDetails();
  const loads = loadavg();

  let diskTotalGb = 0;
  let diskFreeGb = 0;
  try {
    const st = statfsSync(dirname(dbPath));
    diskTotalGb = round2((Number(st.blocks) * Number(st.bsize)) / 1024 ** 3);
    diskFreeGb = round2((Number(st.bavail) * Number(st.bsize)) / 1024 ** 3);
  } catch {
    // ignore
  }

  let dbSizeMb = 0;
  try {
    dbSizeMb = round2(statSync(dbPath).size / (1024 * 1024));
  } catch {
    // DB may not exist yet
  }

  const memTotalMb = round2((mem.MemTotal ?? 0) / 1024);
  const memAvailMb = round2((mem.MemAvailable ?? mem.MemFree ?? 0) / 1024);
  const swapTotalMb = round2((mem.SwapTotal ?? 0) / 1024);
  const swapFreeMb = round2((mem.SwapFree ?? 0) / 1024);

  return {
    arch: process.arch,
    cpu_model: cpuInfo.model,
    cpu_cores: cpus().length,
    cpu_max_mhz: round2(cpuInfo.maxMhz),
    load_avg_1m: round2(loads[0] ?? 0),
    load_avg_5m: round2(loads[1] ?? 0),
    mem_total_mb: memTotalMb,
    mem_available_mb: memAvailMb,
    swap_total_mb: swapTotalMb,
    swap_used_mb: round2(Math.max(0, swapTotalMb - swapFreeMb)),
    disk_total_gb: diskTotalGb,
    disk_free_gb: diskFreeGb,
    duckdb_size_mb: dbSizeMb,
    process_rss_mb: round2(process.memoryUsage().rss / (1024 * 1024)),
  };
}

/**
 * Dept 1: Single-core Float64 quantitative indicator engine (SMA20/50/200, EMA12/26, RSI14, ATR14).
 */
function benchIndicatorMath(symbolCount: number, barsPerSymbol: number): DepartmentScore {
  const totalBars = symbolCount * barsPerSymbol;
  const close = new Float64Array(barsPerSymbol);
  const high = new Float64Array(barsPerSymbol);
  const low = new Float64Array(barsPerSymbol);

  let price = 500;
  for (let i = 0; i < barsPerSymbol; i++) {
    price = Math.max(50, price + Math.sin(i * 0.17) * 3.2 + Math.cos(i * 0.03) * 1.4);
    close[i] = price;
    high[i] = price * 1.015;
    low[i] = price * 0.985;
  }

  let checksum = 0;
  const t0 = performance.now();
  for (let s = 0; s < symbolCount; s++) {
    let sum20 = 0;
    let sum50 = 0;
    let sum200 = 0;
    let ema12 = close[0];
    let ema26 = close[0];
    let avgGain = 0;
    let avgLoss = 0;
    let atr = high[0] - low[0];

    for (let i = 0; i < barsPerSymbol; i++) {
      const c = close[i];
      sum20 += c;
      if (i >= 20) sum20 -= close[i - 20];
      sum50 += c;
      if (i >= 50) sum50 -= close[i - 50];
      sum200 += c;
      if (i >= 200) sum200 -= close[i - 200];

      ema12 = c * (2 / 13) + ema12 * (11 / 13);
      ema26 = c * (2 / 27) + ema26 * (25 / 27);

      if (i > 0) {
        const diff = c - close[i - 1];
        const gain = diff > 0 ? diff : 0;
        const loss = diff < 0 ? -diff : 0;
        avgGain = (avgGain * 13 + gain) / 14;
        avgLoss = (avgLoss * 13 + loss) / 14;

        const tr = Math.max(
          high[i] - low[i],
          Math.abs(high[i] - close[i - 1]),
          Math.abs(low[i] - close[i - 1])
        );
        atr = (atr * 13 + tr) / 14;
      }

      if (i === barsPerSymbol - 1) {
        const rs = avgLoss > 0 ? avgGain / avgLoss : 100;
        const rsi = 100 - 100 / (1 + rs);
        checksum += sum20 / 20 + sum50 / 50 + sum200 / 200 + (ema12 - ema26) + rsi + atr;
      }
    }
  }
  const elapsed = Math.max(0.1, performance.now() - t0);
  const barsPerSec = (totalBars / elapsed) * 1000;
  // 2.5M bars/sec = 100 pts, 500k bars/sec = 60 pts
  const score = clampScore(Math.log10(Math.max(10_000, barsPerSec)) * 22 - 50);

  return {
    department: "indicator_math_cpu",
    score,
    grade: scoreToGrade(score),
    elapsed_ms: round2(elapsed),
    throughput: `${Math.round(barsPerSec).toLocaleString()} bars/s`,
    details: {
      symbols: symbolCount,
      bars_per_symbol: barsPerSymbol,
      total_bars: totalBars,
      bars_per_sec: Math.round(barsPerSec),
      checksum: round2(checksum),
    },
  };
}

/**
 * Dept 2: Strategy Monte Carlo / Parameter Grid Simulation (equity curve + drawdown + Sharpe).
 */
function benchMonteCarlo(simulations: number, tradesPerSim: number): DepartmentScore {
  const totalTrades = simulations * tradesPerSim;
  let state = 0x9e3779b9;
  const nextRand = (): number => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0xffffffff;
  };

  let bestSharpe = -999;
  const t0 = performance.now();
  for (let sim = 0; sim < simulations; sim++) {
    let equity = 5000;
    let peak = 5000;
    let maxDd = 0;
    let sumR = 0;
    let sumR2 = 0;
    const winProb = 0.38 + (sim % 15) * 0.01;
    const rrTarget = 2.4 + (sim % 7) * 0.15;

    for (let t = 0; t < tradesPerSim; t++) {
      const r = nextRand() < winProb ? rrTarget : -1.0;
      const risk = Math.min(100, equity * 0.02);
      equity += r * risk;
      if (equity > peak) peak = equity;
      const dd = (peak - equity) / peak;
      if (dd > maxDd) maxDd = dd;
      sumR += r;
      sumR2 += r * r;
    }
    const meanR = sumR / tradesPerSim;
    const variance = Math.max(1e-6, sumR2 / tradesPerSim - meanR * meanR);
    const sharpe = (meanR / Math.sqrt(variance)) * Math.sqrt(tradesPerSim);
    if (sharpe > bestSharpe && maxDd < 0.3) bestSharpe = sharpe;
  }
  const elapsed = Math.max(0.1, performance.now() - t0);
  const simsPerSec = (simulations / elapsed) * 1000;
  // 20k sims/sec -> ~95+, 5k sims/sec -> ~75
  const score = clampScore(Math.log10(Math.max(100, simsPerSec)) * 30 - 35);

  return {
    department: "strategy_monte_carlo",
    score,
    grade: scoreToGrade(score),
    elapsed_ms: round2(elapsed),
    throughput: `${Math.round(simsPerSec).toLocaleString()} sims/s`,
    details: {
      simulations,
      trades_per_sim: tradesPerSim,
      total_simulated_trades: totalTrades,
      sims_per_sec: Math.round(simsPerSec),
      best_sharpe: round2(bestSharpe),
    },
  };
}

/**
 * Dept 3: DuckDB Vectorized Multi-Core Analytical SQL (window functions on large OHLCV set).
 */
function benchDuckDbSql(liveDbPath: string, syntheticRows: number): DepartmentScore {
  const tmpDir = mkdtempSync(join(tmpdir(), "agy-bench-duck-"));
  try {
    const tmpDbPath = join(tmpDir, "bench.duckdb");
    const tmpDb = new DuckDBClient(tmpDbPath);

    const tWrite0 = performance.now();
    tmpDb.execute(
      `CREATE TABLE ohlcv AS
       SELECT
         DATE '2020-01-01' + CAST(i % 1000 AS INT) AS date,
         'SYM' || CAST(i / 1000 AS VARCHAR) || '.NS' AS symbol,
         100.0 + (i % 50) AS open,
         103.0 + (i % 50) AS high,
         98.0 + (i % 50) AS low,
         101.0 + ((i * 7) % 50) * 0.5 AS close,
         100000 + (i % 50000) AS volume
       FROM range(${syntheticRows}) t(i);`
    );
    const writeMs = Math.max(0.1, performance.now() - tWrite0);

    const tQuery0 = performance.now();
    const res = tmpDb.query<{ cnt: number }>(
      `WITH w AS (
         SELECT
           symbol,
           date,
           close,
           AVG(close) OVER (PARTITION BY symbol ORDER BY date ROWS BETWEEN 19 PRECEDING AND CURRENT ROW) AS sma20,
           AVG(close) OVER (PARTITION BY symbol ORDER BY date ROWS BETWEEN 49 PRECEDING AND CURRENT ROW) AS sma50,
           MAX(high) OVER (PARTITION BY symbol ORDER BY date ROWS BETWEEN 15 PRECEDING AND 1 PRECEDING) AS prev15h,
           AVG(volume) OVER (PARTITION BY symbol ORDER BY date ROWS BETWEEN 20 PRECEDING AND 1 PRECEDING) AS avgvol20
         FROM ohlcv
       )
       SELECT COUNT(*) AS cnt FROM w WHERE close > sma20 AND sma20 > sma50 AND close > prev15h AND avgvol20 > 0;`
    );
    const queryMs = Math.max(0.1, performance.now() - tQuery0);

    // Also measure live DB analytical query if it exists
    let liveMs = 0;
    let liveRows = 0;
    try {
      const liveDb = new DuckDBClient(liveDbPath);
      const tLive0 = performance.now();
      const liveRes = liveDb.query<{ cnt: number }>(
        `WITH w AS (
           SELECT symbol, close,
             AVG(close) OVER (PARTITION BY symbol ORDER BY date ROWS BETWEEN 19 PRECEDING AND CURRENT ROW) AS sma20,
             AVG(close) OVER (PARTITION BY symbol ORDER BY date ROWS BETWEEN 49 PRECEDING AND CURRENT ROW) AS sma50
           FROM daily_ohlcv
         ) SELECT COUNT(*) AS cnt FROM w WHERE close > sma20 AND sma20 > sma50;`
      );
      liveMs = performance.now() - tLive0;
      liveRows = Number(liveRes[0]?.cnt ?? 0);
    } catch {
      // ignore if live DB absent
    }

    const totalMs = writeMs + queryMs;
    const rowsPerSec = (syntheticRows / queryMs) * 1000;
    // Note: includes DuckDB CLI process startup (~40-80ms); >400k rows/sec query -> 85+
    const score = clampScore(Math.log10(Math.max(10_000, rowsPerSec)) * 28 - 70);

    return {
      department: "duckdb_vector_sql",
      score,
      grade: scoreToGrade(score),
      elapsed_ms: round2(totalMs),
      throughput: `${Math.round(rowsPerSec).toLocaleString()} rows/s (query)`,
      details: {
        synthetic_rows: syntheticRows,
        write_ms: round2(writeMs),
        window_query_ms: round2(queryMs),
        matched_signals: Number(res[0]?.cnt ?? 0),
        live_db_query_ms: round2(liveMs),
        live_db_aligned_rows: liveRows,
      },
    };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Dept 4: Live agy-swing Pipeline (Market Breadth + EOD Scanner + Full Backtest).
 */
function benchLivePipeline(dbPath: string, watchlistPath: string): DepartmentScore {
  const db = new DuckDBClient(dbPath);
  db.initSchema();
  const symbols = loadWatchlist(watchlistPath);

  const tBreadth0 = performance.now();
  const breadth = computeMarketBreadth(db);
  const breadthMs = performance.now() - tBreadth0;

  const tScan0 = performance.now();
  const scan = runEodScan({ db, symbols, topN: 5, minVolRatio: 1.05 });
  const scanMs = performance.now() - tScan0;

  const tBt0 = performance.now();
  const bt = runBacktest({ db });
  const btMs = performance.now() - tBt0;

  const totalMs = Math.max(1, breadthMs + scanMs + btMs);
  // Under 1500ms for full breadth+scan+backtest -> 90+, under 3000ms -> 75+
  const score = clampScore(108 - totalMs / 85);

  return {
    department: "live_scan_and_backtest",
    score,
    grade: scoreToGrade(score),
    elapsed_ms: round2(totalMs),
    throughput: `${symbols.length} symbols in ${round2(totalMs)} ms`,
    details: {
      watchlist_symbols: symbols.length,
      breadth_ms: round2(breadthMs),
      scan_ms: round2(scanMs),
      backtest_ms: round2(btMs),
      scan_candidates: scan.length,
      backtest_trades: bt.total_trades,
      breadth_evaluated: breadth.symbols_evaluated,
    },
  };
}

/**
 * Dept 5: Exchange Bhavcopy ZIP Inflate + CSV Parsing + System Memory/Disk Headroom.
 */
function benchBhavcopyAndHeadroom(rowCount: number, telemetry: DeviceTelemetry): DepartmentScore {
  const header =
    "TradDt,BizDt,Sgmt,Src,FinInstrmTp,FinInstrmId,ISIN,TckrSymb,SctySrs,XpryDt,FininstrmActlXpryDt,StrkPric,OptnTp,FinInstrmNm,OpnPric,HghPric,LwPric,ClsPric,LastPric,PrvsClsgPric,UndrlygPric,SttlmPric,OpnIntrst,ChngInOpnIntrst,TtlTradgVol,TtlTrfVal,TtlNbOfTxsExctd,SsnId,NewBrdLotQty,Rmks";
  const rows: string[] = [header];
  for (let i = 0; i < rowCount; i++) {
    rows.push(
      `2026-12-11,2026-12-11,CM,NSE,STK,${1000 + i},INE000A01001,SYM${i},EQ,,,,,TEST STOCK ${i},100.00,105.00,99.00,104.50,104.50,100.00,,104.50,,,125000,13000000,500,F1,1,`
    );
  }
  const csvStr = rows.join("\n");
  const rawBuf = Buffer.from(csvStr, "utf-8");
  const nameBuf = Buffer.from("bhav.csv", "utf-8");
  const compBuf = deflateRawSync(rawBuf);

  const localHdr = Buffer.alloc(30 + nameBuf.length);
  localHdr.writeUInt32LE(0x04034b50, 0);
  localHdr.writeUInt16LE(20, 4);
  localHdr.writeUInt16LE(8, 8);
  localHdr.writeUInt32LE(compBuf.length, 18);
  localHdr.writeUInt32LE(rawBuf.length, 22);
  localHdr.writeUInt16LE(nameBuf.length, 26);
  nameBuf.copy(localHdr, 30);

  const cdHdr = Buffer.alloc(46 + nameBuf.length);
  cdHdr.writeUInt32LE(0x02014b50, 0);
  cdHdr.writeUInt16LE(20, 4);
  cdHdr.writeUInt16LE(20, 6);
  cdHdr.writeUInt16LE(8, 10);
  cdHdr.writeUInt32LE(compBuf.length, 20);
  cdHdr.writeUInt32LE(rawBuf.length, 24);
  cdHdr.writeUInt16LE(nameBuf.length, 28);
  cdHdr.writeUInt32LE(0, 42);
  nameBuf.copy(cdHdr, 46);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdHdr.length, 12);
  eocd.writeUInt32LE(localHdr.length + compBuf.length, 16);
  const zipBuf = Buffer.concat([localHdr, compBuf, cdHdr, eocd]);

  const t0 = performance.now();
  const extracted = extractFirstCsvFromZip(zipBuf);
  const parsed = parseNseBhavcopyCsv(extracted);
  const elapsed = Math.max(0.1, performance.now() - t0);

  // Score combines I/O parse speed (50%) + RAM availability (35%) + Disk free (15%)
  const ioScore = clampScore(105 - elapsed / 3);
  const ramScore = clampScore((telemetry.mem_available_mb / 2500) * 100);
  const diskScore = clampScore((telemetry.disk_free_gb / 20) * 100);
  const score = clampScore(ioScore * 0.5 + ramScore * 0.35 + diskScore * 0.15);

  return {
    department: "bhavcopy_io_and_headroom",
    score,
    grade: scoreToGrade(score),
    elapsed_ms: round2(elapsed),
    throughput: `${Math.round((parsed.length / elapsed) * 1000).toLocaleString()} rows/s`,
    details: {
      bhavcopy_rows_parsed: parsed.length,
      zip_kb: round2(zipBuf.length / 1024),
      io_score: ioScore,
      ram_headroom_score: ramScore,
      disk_headroom_score: diskScore,
    },
  };
}

function buildRecommendations(
  telemetry: DeviceTelemetry,
  departments: DepartmentScore[]
): string[] {
  const recs: string[] = [];
  if (telemetry.disk_free_gb >= 15) {
    recs.push(
      `Storage is ample (${telemetry.disk_free_gb} GB free; current DuckDB is ${telemetry.duckdb_size_mb} MB). No need to uninstall apps for disk space.`
    );
  } else {
    recs.push(
      `Disk free is ${telemetry.disk_free_gb} GB — consider freeing space if archiving tick data.`
    );
  }

  if (telemetry.mem_available_mb < 1600 || telemetry.swap_used_mb > 1400) {
    recs.push(
      `Background Android apps are using memory (${telemetry.mem_available_mb} MB available, ${telemetry.swap_used_mb} MB in swap). Removing/freezing heavy background Android apps will noticeably reduce swap thrashing when running agy CLI + large DuckDB backtests, though Bun daemons (agy-watcher + agy-tg) only need ~40 MB total.`
    );
  } else {
    recs.push(
      `RAM headroom is healthy (${telemetry.mem_available_mb} MB available, ${telemetry.swap_used_mb} MB swap used).`
    );
  }

  const btDept = departments.find((d) => d.department === "live_scan_and_backtest");
  if (btDept && btDept.elapsed_ms < 5000) {
    recs.push(
      `Full 151-stock breadth + EOD scan + backtest completed in ${btDept.elapsed_ms} ms — this Snapdragon 732G ARM64 phone handles multi-year daily/swing quant workloads easily.`
    );
  }
  return recs;
}

export function runDeviceBenchmark(options?: {
  dbPath?: string;
  watchlistPath?: string;
  outputPath?: string;
  quick?: boolean;
  save?: boolean;
}): BenchmarkReport {
  const dbPath = options?.dbPath ?? DEFAULT_DB_PATH;
  const watchlistPath = options?.watchlistPath ?? DEFAULT_WATCHLIST_PATH;
  const outputPath = options?.outputPath ?? DEFAULT_BENCHMARK_PATH;
  const quick = options?.quick ?? false;

  const telemetry = collectDeviceTelemetry(dbPath);
  const departments: DepartmentScore[] = [
    benchIndicatorMath(quick ? 40 : 200, quick ? 300 : 1250),
    benchMonteCarlo(quick ? 300 : 2000, quick ? 100 : 250),
    benchDuckDbSql(dbPath, quick ? 20_000 : 100_000),
    benchLivePipeline(dbPath, watchlistPath),
    benchBhavcopyAndHeadroom(quick ? 500 : 3000, telemetry),
  ];

  const overallScore = clampScore(
    departments.reduce((acc, d) => acc + d.score, 0) / departments.length
  );
  const report: BenchmarkReport = {
    generated_at: getIstParts().iso,
    telemetry,
    overall_score: overallScore,
    overall_grade: scoreToGrade(overallScore),
    departments,
    recommendations: buildRecommendations(telemetry, departments),
  };

  if (options?.save !== false) {
    mkdirSync(dirname(outputPath), { recursive: true });
    writeFileSync(outputPath, JSON.stringify(report, null, 2) + "\n", "utf-8");
  }
  return report;
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      db: { type: "string", default: DEFAULT_DB_PATH },
      watchlist: { type: "string", default: DEFAULT_WATCHLIST_PATH },
      out: { type: "string", default: DEFAULT_BENCHMARK_PATH },
      quick: { type: "boolean", default: false },
      "no-save": { type: "boolean", default: false },
    },
  });

  const report = runDeviceBenchmark({
    dbPath: values.db,
    watchlistPath: values.watchlist,
    outputPath: values.out,
    quick: values.quick,
    save: !values["no-save"],
  });
  console.log(JSON.stringify(report, null, 2));
}
