import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DEFAULT_JOBS_DB_PATH, getIstParts } from "./common.ts";

export type JobName = "preclose" | "eod" | "ingest" | "scan" | "backfill-2y" | "backfill-symbol";
export type JobTrigger = "scheduled" | "manual" | "catchup" | "retry";
export type JobStatus = "PENDING" | "RUNNING" | "RETRYING" | "COMPLETED" | "FAILED" | "CANCELLED";

export interface JobRunRow {
  id: number;
  job_name: JobName;
  trigger: JobTrigger;
  status: JobStatus;
  attempt: number;
  max_attempts: number;
  scheduled_for: string;
  next_retry_at: string | null;
  started_at: string | null;
  finished_at: string | null;
  duration_ms: number | null;
  payload_json: string | null;
  summary_json: string | null;
  error: string | null;
  created_at: string;
}

export interface OutboxRow {
  id: number;
  message: string;
  parse_mode: string | null;
  status: "PENDING" | "SENT" | "FAILED";
  attempts: number;
  max_attempts: number;
  next_retry_at: string;
  last_error: string | null;
  created_at: string;
  sent_at: string | null;
}

export const JOB_NAMES: readonly JobName[] = [
  "preclose",
  "eod",
  "ingest",
  "scan",
  "backfill-2y",
  "backfill-symbol",
];

const BACKOFF_MINUTES = [2, 5, 10, 20, 30];

export function isNetworkError(err: unknown): boolean {
  const msg = err instanceof Error ? `${err.name} ${err.message}` : String(err);
  return /EAI_AGAIN|ENOTFOUND|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ECONNABORTED|EHOSTUNREACH|ENETUNREACH|fetch failed|TimeoutError|AbortError|timed out|network/i.test(
    msg
  );
}

export class JobQueue {
  public readonly dbPath: string;
  private readonly db: Database;

  constructor(dbPath: string = DEFAULT_JOBS_DB_PATH) {
    this.dbPath = dbPath;
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS job_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_name TEXT NOT NULL,
        trigger TEXT NOT NULL,
        status TEXT NOT NULL,
        attempt INTEGER NOT NULL DEFAULT 1,
        max_attempts INTEGER NOT NULL DEFAULT 5,
        scheduled_for TEXT NOT NULL,
        next_retry_at TEXT,
        started_at TEXT,
        finished_at TEXT,
        duration_ms INTEGER,
        payload_json TEXT,
        summary_json TEXT,
        error TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_job_runs_status_retry ON job_runs(status, next_retry_at);
      CREATE INDEX IF NOT EXISTS idx_job_runs_name_sched ON job_runs(job_name, scheduled_for);

      CREATE TABLE IF NOT EXISTS telegram_outbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        message TEXT NOT NULL,
        parse_mode TEXT,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 10,
        next_retry_at TEXT NOT NULL,
        last_error TEXT,
        created_at TEXT NOT NULL,
        sent_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_outbox_status_retry ON telegram_outbox(status, next_retry_at);
    `);
    // Safe migration for existing data/jobs.sqlite created before payload_json existed.
    const cols = this.db.prepare(`PRAGMA table_info(job_runs)`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === "payload_json")) {
      this.db.exec(`ALTER TABLE job_runs ADD COLUMN payload_json TEXT;`);
    }
  }

  close(): void {
    this.db.close();
  }

  recoverStaleRunningJobs(): number {
    const nowIso = new Date().toISOString();
    const res = this.db
      .prepare(
        `UPDATE job_runs
         SET status = 'RETRYING', next_retry_at = ?, error = COALESCE(error, 'Recovered after process restart')
         WHERE status = 'RUNNING'`
      )
      .run(nowIso);
    return res.changes;
  }

  enqueueJob(
    jobName: JobName,
    trigger: JobTrigger = "manual",
    options?: { maxAttempts?: number; scheduledFor?: string; payload?: Record<string, unknown> }
  ): JobRunRow {
    const now = new Date();
    const scheduledFor = options?.scheduledFor ?? getIstParts(now).iso;
    const maxAttempts = options?.maxAttempts ?? 5;
    const nowIso = now.toISOString();
    const createdAt = getIstParts(now).iso;
    const payloadJson = options?.payload ? JSON.stringify(options.payload).slice(0, 1000) : null;
    const res = this.db
      .prepare(
        `INSERT INTO job_runs (job_name, trigger, status, attempt, max_attempts, scheduled_for, next_retry_at, payload_json, created_at)
         VALUES (?, ?, 'PENDING', 0, ?, ?, ?, ?, ?)`
      )
      .run(jobName, trigger, maxAttempts, scheduledFor, nowIso, payloadJson, createdAt);
    return this.getJob(Number(res.lastInsertRowid))!;
  }

  getJob(id: number): JobRunRow | null {
    return (this.db.prepare(`SELECT * FROM job_runs WHERE id = ?`).get(id) as JobRunRow | null) ?? null;
  }

  hasRunOrQueuedForDate(jobName: JobName, istDate: string): boolean {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM job_runs
         WHERE job_name = ?
           AND scheduled_for LIKE ?
           AND status IN ('PENDING', 'RUNNING', 'RETRYING', 'COMPLETED')`
      )
      .get(jobName, `${istDate}%`) as { cnt: number };
    return row.cnt > 0;
  }

  claimNextDueJob(now: Date = new Date()): JobRunRow | null {
    const nowIso = now.toISOString();
    const tx = this.db.transaction(() => {
      const candidate = this.db
        .prepare(
          `SELECT * FROM job_runs
           WHERE status IN ('PENDING', 'RETRYING')
             AND (next_retry_at IS NULL OR next_retry_at <= ?)
           ORDER BY id ASC
           LIMIT 1`
        )
        .get(nowIso) as JobRunRow | null;
      if (!candidate) return null;
      const startedAt = getIstParts(now).iso;
      const res = this.db
        .prepare(
          `UPDATE job_runs
           SET status = 'RUNNING', attempt = attempt + 1, started_at = ?
           WHERE id = ? AND status IN ('PENDING', 'RETRYING')`
        )
        .run(startedAt, candidate.id);
      if (res.changes === 0) return null;
      return this.getJob(candidate.id);
    });
    return tx();
  }

  markJobCompleted(id: number, durationMs: number, summary?: unknown): JobRunRow | null {
    const finishedAt = getIstParts().iso;
    this.db
      .prepare(
        `UPDATE job_runs
         SET status = 'COMPLETED', finished_at = ?, duration_ms = ?, summary_json = ?, error = NULL, next_retry_at = NULL
         WHERE id = ?`
      )
      .run(finishedAt, Math.round(durationMs), summary ? JSON.stringify(summary).slice(0, 4000) : null, id);
    return this.getJob(id);
  }

  markJobFailedOrRetry(id: number, error: unknown, durationMs: number): JobRunRow | null {
    const job = this.getJob(id);
    if (!job) return null;
    const errText = error instanceof Error ? error.message : String(error);
    const finishedAt = getIstParts().iso;
    const shouldRetry = job.attempt < job.max_attempts;
    if (shouldRetry) {
      const delayMins = BACKOFF_MINUTES[Math.min(Math.max(0, job.attempt - 1), BACKOFF_MINUTES.length - 1)];
      const nextRetryAt = new Date(Date.now() + delayMins * 60_000).toISOString();
      this.db
        .prepare(
          `UPDATE job_runs
           SET status = 'RETRYING', finished_at = ?, duration_ms = ?, error = ?, next_retry_at = ?
           WHERE id = ?`
        )
        .run(finishedAt, Math.round(durationMs), errText.slice(0, 1500), nextRetryAt, id);
    } else {
      this.db
        .prepare(
          `UPDATE job_runs
           SET status = 'FAILED', finished_at = ?, duration_ms = ?, error = ?, next_retry_at = NULL
           WHERE id = ?`
        )
        .run(finishedAt, Math.round(durationMs), errText.slice(0, 1500), id);
    }
    return this.getJob(id);
  }

  retryJob(id: number): JobRunRow | null {
    const job = this.getJob(id);
    if (!job || job.status === "RUNNING") return null;
    this.db
      .prepare(
        `UPDATE job_runs
         SET status = 'PENDING', attempt = 0, next_retry_at = ?, error = NULL
         WHERE id = ?`
      )
      .run(new Date().toISOString(), id);
    return this.getJob(id);
  }

  cancelJob(id: number): JobRunRow | null {
    const res = this.db
      .prepare(
        `UPDATE job_runs
         SET status = 'CANCELLED', finished_at = ?, next_retry_at = NULL
         WHERE id = ? AND status IN ('PENDING', 'RETRYING')`
      )
      .run(getIstParts().iso, id);
    if (res.changes === 0) return null;
    return this.getJob(id);
  }

  listJobs(limit = 40): JobRunRow[] {
    return this.db
      .prepare(`SELECT * FROM job_runs ORDER BY id DESC LIMIT ?`)
      .all(Math.max(1, Math.min(200, limit))) as JobRunRow[];
  }

  getJobStats(): {
    pending: number;
    running: number;
    retrying: number;
    completed: number;
    failed: number;
    lastByJob: Record<string, JobRunRow>;
  } {
    const counts = this.db
      .prepare(`SELECT status, COUNT(*) AS cnt FROM job_runs GROUP BY status`)
      .all() as Array<{ status: string; cnt: number }>;
    const map: Record<string, number> = {};
    for (const c of counts) map[c.status] = c.cnt;

    const lastByJob: Record<string, JobRunRow> = {};
    for (const name of JOB_NAMES) {
      const row = this.db
        .prepare(`SELECT * FROM job_runs WHERE job_name = ? ORDER BY id DESC LIMIT 1`)
        .get(name) as JobRunRow | null;
      if (row) lastByJob[name] = row;
    }

    return {
      pending: map.PENDING ?? 0,
      running: map.RUNNING ?? 0,
      retrying: map.RETRYING ?? 0,
      completed: map.COMPLETED ?? 0,
      failed: map.FAILED ?? 0,
      lastByJob,
    };
  }

  /* ---------- OFFLINE TELEGRAM OUTBOX ---------- */
  enqueueTelegram(message: string, parseMode?: "Markdown" | "HTML", lastError?: string): OutboxRow {
    const now = new Date();
    const res = this.db
      .prepare(
        `INSERT INTO telegram_outbox (message, parse_mode, status, attempts, max_attempts, next_retry_at, last_error, created_at)
         VALUES (?, ?, 'PENDING', 0, 10, ?, ?, ?)`
      )
      .run(
        message.slice(0, 4000),
        parseMode ?? null,
        new Date(now.getTime() + 60_000).toISOString(),
        lastError?.slice(0, 500) ?? null,
        getIstParts(now).iso
      );
    return this.db
      .prepare(`SELECT * FROM telegram_outbox WHERE id = ?`)
      .get(Number(res.lastInsertRowid)) as OutboxRow;
  }

  async flushTelegramOutbox(
    sendFn: (text: string, opts?: { parseMode?: "Markdown" | "HTML" }) => Promise<{ sent: boolean; skipped?: boolean }>
  ): Promise<{ sent: number; failed: number; remaining: number }> {
    const nowIso = new Date().toISOString();
    const due = this.db
      .prepare(
        `SELECT * FROM telegram_outbox
         WHERE status = 'PENDING' AND next_retry_at <= ?
         ORDER BY id ASC
         LIMIT 10`
      )
      .all(nowIso) as OutboxRow[];

    let sent = 0;
    let failed = 0;
    for (const row of due) {
      const nextAttempts = row.attempts + 1;
      try {
        const res = await sendFn(row.message, {
          parseMode: (row.parse_mode as "Markdown" | "HTML" | null) ?? undefined,
        });
        if (res.sent || res.skipped) {
          this.db
            .prepare(
              `UPDATE telegram_outbox SET status = 'SENT', attempts = ?, sent_at = ?, last_error = NULL WHERE id = ?`
            )
            .run(nextAttempts, getIstParts().iso, row.id);
          sent++;
        }
      } catch (err) {
        const errText = err instanceof Error ? err.message : String(err);
        if (nextAttempts >= row.max_attempts) {
          this.db
            .prepare(`UPDATE telegram_outbox SET status = 'FAILED', attempts = ?, last_error = ? WHERE id = ?`)
            .run(nextAttempts, errText.slice(0, 500), row.id);
          failed++;
        } else {
          const delayMins = BACKOFF_MINUTES[Math.min(nextAttempts - 1, BACKOFF_MINUTES.length - 1)];
          this.db
            .prepare(
              `UPDATE telegram_outbox SET attempts = ?, next_retry_at = ?, last_error = ? WHERE id = ?`
            )
            .run(nextAttempts, new Date(Date.now() + delayMins * 60_000).toISOString(), errText.slice(0, 500), row.id);
        }
      }
    }

    const rem = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM telegram_outbox WHERE status = 'PENDING'`)
      .get() as { cnt: number };
    return { sent, failed, remaining: rem.cnt };
  }

  listOutbox(limit = 30): OutboxRow[] {
    return this.db
      .prepare(`SELECT * FROM telegram_outbox ORDER BY id DESC LIMIT ?`)
      .all(Math.max(1, Math.min(100, limit))) as OutboxRow[];
  }

  getOutboxPendingCount(): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM telegram_outbox WHERE status = 'PENDING'`)
      .get() as { cnt: number };
    return row.cnt;
  }
}
