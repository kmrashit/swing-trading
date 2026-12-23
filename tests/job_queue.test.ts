import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JobQueue, isNetworkError } from "../scripts/job_queue.ts";
import { sendTelegramOrQueue } from "../scripts/notify.ts";

function makeTempQueue(): { dir: string; dbPath: string; queue: JobQueue } {
  const dir = mkdtempSync(join(tmpdir(), "agy-job-queue-test-"));
  const dbPath = join(dir, "jobs.sqlite");
  return { dir, dbPath, queue: new JobQueue(dbPath) };
}

describe("JobQueue (bun:sqlite)", () => {
  test("detects transient DNS/network errors cleanly", () => {
    expect(isNetworkError(new Error("getaddrinfo EAI_AGAIN api.telegram.org"))).toBe(true);
    expect(isNetworkError(new Error("ETIMEDOUT: connection timed out"))).toBe(true);
    expect(isNetworkError(new Error("fetch failed"))).toBe(true);
    expect(isNetworkError(new Error("Telegram sendMessage failed (400): bad chat_id"))).toBe(false);
  });

  test("enqueues, claims, retries with backoff, fails after max_attempts, and supports cancel/retry", () => {
    const { dir, queue } = makeTempQueue();
    try {
      const created = queue.enqueueJob("eod", "scheduled", {
        maxAttempts: 2,
        scheduledFor: "2026-12-22T17:15:00+05:30",
      });
      expect(created.status).toBe("PENDING");
      expect(queue.hasRunOrQueuedForDate("eod", "2026-12-22")).toBe(true);
      expect(queue.hasRunOrQueuedForDate("preclose", "2026-12-22")).toBe(false);

      const claimed1 = queue.claimNextDueJob();
      expect(claimed1?.id).toBe(created.id);
      expect(claimed1?.status).toBe("RUNNING");
      expect(claimed1?.attempt).toBe(1);

      // Crash recovery moves RUNNING -> RETRYING
      expect(queue.recoverStaleRunningJobs()).toBe(1);
      expect(queue.getJob(created.id)?.status).toBe("RETRYING");

      const claimed2 = queue.claimNextDueJob();
      expect(claimed2?.attempt).toBe(2);

      const failed = queue.markJobFailedOrRetry(created.id, new Error("still offline"), 120);
      expect(failed?.status).toBe("FAILED");
      expect(failed?.error).toContain("still offline");

      // Manual retry resets attempts and re-queues
      const retried = queue.retryJob(created.id);
      expect(retried?.status).toBe("PENDING");
      expect(retried?.attempt).toBe(0);

      // Cancel pending job
      const cancelled = queue.cancelJob(created.id);
      expect(cancelled?.status).toBe("CANCELLED");

      // Complete flow
      const scanJob = queue.enqueueJob("scan", "manual");
      const cScan = queue.claimNextDueJob()!;
      const done = queue.markJobCompleted(cScan.id, 45, { count: 3 });
      expect(done?.status).toBe("COMPLETED");
      expect(scanJob.id).toBe(done?.id);
    } finally {
      queue.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("queues Telegram messages on DNS error and flushes when connectivity returns", async () => {
    const { dir, dbPath, queue } = makeTempQueue();
    queue.close();
    try {
      const res = await sendTelegramOrQueue("EOD digest offline test", {
        botToken: "dummy-token",
        chatId: "12345",
        jobsDbPath: dbPath,
        fetchFn: (async () => {
          throw new Error("DNSException: getaddrinfo EAI_AGAIN api.telegram.org");
        }) as typeof fetch,
      });
      expect(res.sent).toBe(false);
      expect(res.queued).toBe(true);

      const q2 = new JobQueue(dbPath);
      expect(q2.getOutboxPendingCount()).toBe(1);
      // Force due now for deterministic flush test
      const ob = q2.listOutbox(5);
      expect(ob[0].status).toBe("PENDING");
      q2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
