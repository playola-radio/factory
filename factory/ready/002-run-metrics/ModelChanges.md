# 002 — Model changes

## Stored

| What | Change | Where its value comes from | Migration |
|---|---|---|---|
| `FactoryEvent.type` in `lib/store.ts` (one line of `$FACTORY_HOME/events.jsonl`) | New value `git push failed`. No new field. | Recorded when a `git push` to GitHub throws during a build. | None. Old lines are unchanged, and the report server already accepts unknown types. |
| `FactoryEvent.type` (PR 2) | New value `metrics report`, one per published week. | Recorded by `factory metrics --publish`. | None. |
| Artifact kind `metrics_report` (PR 2): body `since`, `until`, `text` | New. Its only use is the weekly report history in Marge (owner decision, 2026-12-24). The `text` is the report exactly as printed, so Marge keeps no copy of the numbers. | The report rendered for the window. | None. Locally it is deleted after sync, like `pr_report`. |

`known-signatures.json` is configuration in the factory repo, changed by PR, not stored run data.

## Considered and left out

| Field | Why not |
|---|---|
| `details` on the push event (the stderr tail) | Counting needs only the type, and the text is already in `watch.log`. It would have been the factory's first use of `details` and a contract change (owner decision, 2026-12-24). |
| A stored per-PR metrics record (`metrics.jsonl` or a `pr_metrics` artifact) | Everything is derivable at read time from events, traces and outside-voice's log, which are kept forever. Marge's copy waits for phase 3, and then only for the six numbers it cannot derive. |
| `runId` and `step` in outside-voice's `runs.jsonl` | The row's `dir` already names the design and PR. It would also mean a change in ai-skills. |
| Trace folders per `runId` | Only 3 of 25 designs were claimed twice, and reports go by design PR instead. Changing the layout would also touch `traceProgressAt` in `lib/sync.ts` and `earlierReviews` in `lib/finalize.ts`. |
| Gate finding counts by severity | The only local copy (`last-message.json`) is overwritten on every rerun, so counts would be wrong. The fixer's dispositions (fixed and declined) are complete, so those are reported instead. |
| Greptile score and owner comments | They need GitHub calls, and only phase 4 uses them, as guardrails. |
