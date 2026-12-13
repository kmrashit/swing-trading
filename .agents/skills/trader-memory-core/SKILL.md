---
name: trader-memory-core
description: >-
  Reads and logs structured trade theses, alert reactions, market observations,
  and post-mortem lessons in memory/journal.yaml with symbol, tag, and regime
  recall. Invoke before finalizing new trade recommendations and whenever
  watcher.ts triggers an alert.
---

# Trader Memory Core

Maintain persistent institutional memory in `memory/journal.yaml`.

## Workflow
1. **Recall past context** by ticker or setup tag/regime before recommending a trade:
   ```bash
   bun run .agents/skills/trader-memory-core/scripts/journal.ts list --symbol RELIANCE.NS --limit 5
   bun run .agents/skills/trader-memory-core/scripts/journal.ts list --tag breakout --limit 5
   ```
2. **Log new analysis or alert response** using [journal.ts](./scripts/journal.ts):
   ```bash
   bun run .agents/skills/trader-memory-core/scripts/journal.ts add \
     --symbol RELIANCE.NS \
     --event ALERT_TRIGGERED \
     --decision WATCH \
     --regime RISK_ON \
     --summary "Broke 1340 on 1.5x avg volume; awaiting confirmation." \
     --tags "breakout,volume"
   ```

## Validation
Run `bun run .agents/skills/trader-memory-core/scripts/journal.ts list --limit 3` after writing to confirm persistence in `memory/journal.yaml`.
