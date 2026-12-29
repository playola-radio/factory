# 003 — Model changes

Every stored field below maps to a row of the roadmap's "New stored fields" table, except the three `scores.jsonl` join keys, which are the owner's call (Design.md decision 13).

## Stored

| What | Change | Where its value comes from | Serves (roadmap) | Migration |
|---|---|---|---|---|
| `FactoryEvent.type` in `lib/store.ts` (one line of `$FACTORY_HOME/events.jsonl`) | New value `pr scored`, one per PR graded at a production version. No new field. | Recorded by `factory score` (not `--replay`) after the PR's `scores.jsonl` line is written. `repo`, `design`, `pr` are the PR's; `runId` is its latest `pr merged` / `pr closed` event's; `at` is now. | Carries `pr_score` to Marge through the existing sync (decision 3). | None. The report server already accepts unknown types; `lib/snapshot.ts` ignores it. |
| Artifact kind `pr_score` (body type `PrScore` in `lib/store.ts`) | New. | `factory score`. Deleted locally once synced, like `pr_report`. | — | None. |
| `PrScore.scorer` | string, never null. Always `env_friction`. | Constant `SCORER` in `lib/score.ts`. | Which judge gave the verdict. | — |
| `PrScore.scorerVersion` | string, never null. `^\d+$` at production (`"1"` for this design); `^[a-z0-9][a-z0-9._-]{0,31}$` and not a whole number for a replay. | `SCORER_VERSION` in `lib/score.ts`, or `--version` on a replay. | Which rubric version, so a re-grade does not mix with the old one. | — |
| `PrScore.score` | number, one of `1`, `0.6`, `0.2`. | Derived in code from `instances` (Design.md decision 4). | The coarse run-level trend. | — |
| `PrScore.passed` | boolean. `score >= 0.8`. | Derived. Stored because the roadmap's table lists it, so phase 3 reads it without knowing the threshold. | Same. | — |
| `PrScore.grader` | string, never null, `<provider>/<model>`, e.g. `antigravity/gemini-4-neon-high`; `antigravity/<tier>` when outside-voice logged no row. | The outside-voice log row whose `dir` is the call's scratch folder. | Which model graded, to catch drift. | — |
| `PrScore.instances[]` | array, possibly empty, of `{ signature, evidence, toolCallsLost, fixLocation, fixHint }`. | The judge's answer after the checks in decision 4. | The friction instance, ranked by cost and routed to its fix. | — |
| `.signature` | string, `^[a-z][a-z0-9-]{1,59}$`. A `known-signatures.json` id or a candidate. | Judge. | | |
| `.evidence` | string, 1–200 characters, one line, a substring of the compacted run (whitespace collapsed). | Judge, checked in code. | | |
| `.toolCallsLost` | integer ≥ 0. Summed when the judge repeats a signature. | Judge. | | |
| `.fixLocation` | `host`, `repo` or `factory`. | Judge. | | |
| `.fixHint` | string, 1–200 characters, one line. | Judge. | | |
| `$FACTORY_HOME/scores.jsonl` | New file, appended to, never rewritten. One JSON object per line: the six `PrScore` fields plus `repo` (`owner/name`), `design` (folder name) and `pr` (plan position, integer ≥ 1). | `factory score`, with or without `--replay`. | Kept because grading costs quota to repeat and artifacts are deleted once synced (roadmap decision 3); the ledger for idempotence (decision 7). | None: a missing file is empty. A line that is not JSON is skipped and logged, never fatal. |

Example line:

```json
{"repo":"playola-radio/playola","design":"012-show-transitions","pr":1,"scorer":"env_friction","scorerVersion":"1","score":0.2,"passed":false,"grader":"antigravity/gemini-4-neon-high","instances":[{"signature":"playwright-cli-missing","evidence":"playwright-cli not found","toolCallsLost":3,"fixLocation":"host","fixHint":"Install playwright-cli on the factory Mac where the watcher's PATH can find it."}]}
```

`prompts/score-env-friction.md`, `schemas/score-env-friction.json` and `known-signatures.json` are configuration in the factory repo, changed by PR, not stored run data.

## Considered and left out

| Field | Why not |
|---|---|
| `at` (when graded) in `scores.jsonl` | Nothing reads it: the digest windows PRs by their first `pr started`, idempotence keys on version and PR, and the `pr scored` event and outside-voice's log already hold the time. |
| `runId` or an event `id` in `scores.jsonl` | A replay writes no event, and `runId` names a design attempt, not a PR. |
| The model's run `label` | Derived `score` matched the hand labels as well as the model's label did (Design.md decision 4). |
| Tier, duration, tokens per grading | outside-voice's log has them per call. |
| A "graded but not sent" flag | Writing the ledger first then the event loses at most one Marge copy on a crash (decision 7); a flag would be a new field to save it. |
| A failed-grading record | Two failures in a row stop the night; a single failure is retried the next night at no cost beyond one call. |
| `catalog.scorers` or a scorer label for Marge | Phase 3 hard-codes the label (roadmap phase 3). |
| A stored digest | It is computed when the command runs. |
