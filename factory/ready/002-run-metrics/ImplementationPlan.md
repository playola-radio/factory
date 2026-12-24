# 002-run-metrics — Implementation plan

The design files beside this plan are the truth; this plan only says how to build them.

One PR into `main`, the factory repo's only long-lived branch. The command is read-only, and the only change to the build loop is one extra event at a push that already fails, so builds behave as before. `deploy/auto-update.sh` moves the running factory to it once it merges. Run `npm test` before every commit. No changelog: the factory repo has none.

| PR | Title | Depends on | Hard |
|---|---|---|---|
| 1 | feature: report what went wrong across past runs and what each merged PR cost | — | no |

## PR 1 — feature: report what went wrong across past runs and what each merged PR cost

The owner runs `factory metrics` on the factory Mac and sees, for the PRs started in a window:
- operational incidents and known environment friction, each counted once per PR and design, with where the fix belongs;
- report-only efficiency;
- agent-hours and API-equivalent dollars per merged PR.

A push GitHub rejects during a build is now recorded as a `git push failed` event.

**Changes**

- New `known-signatures.json` at the repo root: the array described in ApiContract.md, seeded with these eight entries, each with a one-line `fix`:
  - `zsh-unquoted-glob`: `no matches found: --include=`, `factory`.
  - `long-tmpdir-socket`: `Error: listen EINVAL`, `factory`.
  - `playwright-cli-missing`: `playwright-cli not found`, `host`.
  - `gnu-timeout-missing`: `command not found: timeout`, `host`.
  - `simulator-app-missing`: `Unable to find application named 'Simulator'`, `host`.
  - `xcode-macro-validation`: `must be enabled before it can be used`, `repo`.
  - `worktree-hooks-setup`: `doesn't appear to be a git repository`, `repo`.
  - `owner-shell-alias-leak`: `defining function based on alias`, `factory`.
- New `lib/signatures.ts`:
  - `interface Signature { id: string; pattern: RegExp; fixLocation: 'host' | 'repo' | 'factory'; fix: string }`.
  - `readSignatures(file: string): Signature[]`, which checks every rule in ApiContract.md. On a broken rule it throws `Error('known-signatures.json entry <index> (<id>): <what is wrong>')`.
- New `lib/metrics.ts`, holding the gather step, the pure `summarize` and the renderer:
  - **`PrRecord`**, one per (repo, design, plan position) seen in a `pr`-bearing event:
    - `firstStartedAt` (the `at` of its first `pr started`)
    - `starts` (count of `pr started`)
    - `merged`
    - `incidents: Set<string>` (from its events)
    - `claude: { ms, turns, usd }`
    - `outside: { ms, calls, failed }`
    - `gateRounds` (the highest `<r>` among file names matching `^gate-pr-<n>-round-(\d+)-.+\.last-message\.json$`, which an outside pass writes only when it answered; a clean round or a round-limit stop writes no `-fix` trace, and a pass that failed leaves only an empty `.jsonl`)
    - `claudeResults` (result lines read), so a PR without Claude traces stays out of the Claude figures
    - `fixed`, `declined`
    - `signatures: Set<string>`
  - **Design events:** `build refused for space`, `design abandoned`, and any `git push failed` without a `pr`, as `{ repo, design, type, at }`.
  - **`gatherRecords({ eventLog, traceFolder, outsideLog, worktreesDir, signatures })`:**
    - It parses each event line and skips any line that is not JSON. A missing `events.jsonl` or outside log counts as empty.
    - For each record, it reads that PR's Claude traces, matched by exact name so PR 1 never reads PR 10's: `implement-pr-<n>.jsonl` (the implement step and every retry append to it), `^gate-pr-<n>-round-\d+-fix\.jsonl$` and `^review-pr-<n>-round-\d+\.jsonl$`. Each file is read once and split into lines, and a line is parsed only when it contains `"type":"result"` or `"tool_result"`.
    - It sums `duration_ms`, `num_turns` and `total_cost_usd` over every result line.
    - It counts `structured_output.dispositions[].action` from gate-fix result lines.
    - It tests each signature's `pattern` against the text of each `tool_result` content block (a string, or the joined `text` of an array) and against nothing else.
    - It skips a non-JSON outside-log line. It adds outside-voice rows whose `dir` equals `path.join(worktreesDir, repo.replaceAll('/', '__'), \`factory__${design}__pr-${n}\`)` to `outside`: `seconds * 1000`, one call, and a failure when `ok` is false.
  - **`summarize(records, designEvents, signatures, window)`:**
    - It keeps records whose `firstStartedAt` falls in the window, and design events whose `at` falls in it.
    - It returns counts (PRs, designs, merged).
    - It returns incidents, each as distinct PRs and designs:
      - `disk refusal` and `design abandoned` from design events;
      - `push rejected` from the record's incidents and from PR-less design events;
      - `gate did not run`, `gate stopped at round limit`, `gate fix failed` and `PR needs attention` from the record's incidents;
      - `PR started more than once` from `starts > 1`;
      - `outside-model call failed` from `outside.failed > 0`.
    - It returns per-signature distinct PRs and designs.
    - It returns per-PR median and p90 (nearest-rank: the value at position `ceil(q × n)` of the sorted list) of Claude minutes, Claude turns, API-equivalent dollars, outside minutes, outside calls, gate rounds, fixed and declined, each with its `n`. Who counts in `n`:
      - Claude figures: PRs with `claudeResults > 0`.
      - Outside figures: PRs with `outside.calls > 0` (outside-voice's log starts 2026-11-28, so earlier PRs stay out instead of adding zeros).
      - Gate rounds, fixed and declined: PRs with `gateRounds > 0`, keeping a real 0.
      - A figure with `n` 0 has a median and p90 of `null`.
    - It returns cost per merged PR: the totals over every PR in the window (merged or not, so failed work counts against what shipped) divided by the merged count, for Claude agent-hours, outside agent-hours and API-equivalent dollars, plus merged PRs per $1,000. Each is `null` when nothing merged. The Claude agent-hours and the dollars are also `null` when no PR in the window has Claude results, and outside agent-hours when none has outside-voice rows. Merged PRs per $1,000 is `null` when the dollars are `null` or 0.
  - **`renderReport(summary, window): string`:**
    - It prints the window first, then five sections: totals, cost per merged PR, per-PR efficiency, incidents and known friction.
    - Known friction lists each signature with its PRs, designs, `fixLocation` and `fix`, including signatures with 0 hits, so a fix's effect shows as 0.
    - Every dollar figure is labelled "API-equivalent (flat-rate plans; a measure of plan use, not money spent)".
    - Every section names its `n`, and every `null` prints as `—`.
- `bin/factory.ts`:
  - Add the `metrics` command with `--since`, `--until` (`^\d{4}-\d{2}-\d{2}$`, a real date, `since <= until`, else exit 1 with a message) and the existing `--config`. Dates are UTC days.
    - Neither: the 30 days ending today.
    - `--since` alone: from that day to today.
    - `--until` alone: the 30 days ending that day.
  - Build `traceFolder(repo, design)` with a new exported `traceFolderFor({ home, watchText, homeDir, repoIdOf })` in `lib/metrics.ts`, so it can be tested without the CLI. `bin/factory.ts` passes the real `watch.json` text (or `null` when there is none), `os.homedir()` and `repoIdOfClone`. It reads `watch.json` with `loadWatchConfig(text, () => true, homeDir)` so `~/` paths expand and a missing clone does not stop the report. `repoIdOfClone(path)` (in a `try`/`catch` per repo, as `watchedRepos` does) maps each watched repo, compared in lower case, to `path.basename(path)`, using `runTracesDir` from `lib/sync.ts`. A repo not watched, unreadable, or with no `watch.json` uses the part after the `/`.
  - The outside log is `path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'outside-voice', 'runs.jsonl')`, and `worktreesDir` is `path.join(HOME, 'worktrees')`.
  - Signatures come from `path.join(import.meta.dirname, '..', 'known-signatures.json')`.
  - Add the `metrics` line to `USAGE`.
- `lib/store.ts`: add `'git push failed'` to `FactoryEvent['type']`.
- `lib/implement.ts`: new exported `recordingPushFailures(workshop: Workshop, world: World, claim: Claim): Workshop`.
  - It returns `{ ...workshop, push(worktree, branch) { … } }`. That `push` calls `workshop.push` and, when it throws, records `{ repo: claim.repo, design: claim.design, runId: claim.runId, pr, at: world.now(), type: 'git push failed' }`, with `pr` from `/\/pr-(\d+)$/` on the branch (left out when absent), and rethrows.
  - Because `realWorkshop`'s `openPullRequest` calls `this.push`, the push made while opening a PR goes through the wrapper too.
- `bin/factory.ts`: in the `build` loop, pass `recordingPushFailures(realWorkshop(…), world, report.claim)` to `buildDesign`.
- `lib/snapshot.ts` `inFlight`: the `latest` filter also skips `git push failed`, as it skips `pr needs attention`.
- `docs/reporting.md`: add `git push failed` to "Types today" under "The pull request", and in "Statuses" make the `needs_you` row read "leaving out `pr needs attention` and `git push failed`".
- `README.md`:
  - Add `factory metrics [--since <date>] [--until <date>]` to "Use".
  - Add a short "Run metrics" section. It says what the report shows, that dollars are API-equivalent, that `known-signatures.json` holds the friction patterns (add one by PR), and that it links `docs/run-scoring-roadmap.md`.

**Tests**

- `test/signatures.test.ts`: the repo's own `known-signatures.json` loads, with 8 entries.
- `test/signatures.test.ts`: an entry with an invalid regular expression throws a message naming its index and id.
- `test/signatures.test.ts`: an entry with `fixLocation: "cloud"` throws a message naming its index and id.
- `test/signatures.test.ts`: two entries with the same id throw.
- `test/signatures.test.ts`: an entry with an extra key `severity` throws.
- `test/signatures.test.ts`: an id `Bad_Id` throws, and a `fix` that holds a newline or is over 200 characters throws.
- `test/metrics.test.ts`: a PR whose events hold 3 `pr started` and whose outside log holds 2 failed rows for its worktree counts once under "PR started more than once" and once under "outside-model call failed".
- `test/metrics.test.ts`: a pattern present only in an assistant text block and in the step's `.prompt.md` does not count. The same pattern in a `tool_result` block (string form, and array-of-text form) counts once for that PR.
- `test/metrics.test.ts`: `--since 2026-12-02 --until 2026-12-03` keeps a PR first started at `2026-12-03T23:59:59.999Z` and drops one first started at `2026-12-01T23:59:59Z`, even if that one's later events fall inside the window.
- `test/metrics.test.ts`: `traceFolderFor` with a watched `~/factory/repo` whose `repoIdOf` answers `Playola-Radio/Factory` gives `runs/repo-<design>-build/traces` for `playola-radio/factory`. A clone whose `repoIdOf` throws, an unwatched `owner/app`, and `watchText: null` each fall back to `runs/<name>-<design>-build/traces`.
- `test/metrics.test.ts`: two merged PRs with result totals of 600,000 ms / $3 and 1,800,000 ms / $5 give 0.33 Claude agent-hours and $4.00 per merged PR, and 250 merged PRs per $1,000. A design-level `build refused for space` counts its design once under "disk refusal".
- `test/metrics.test.ts`: a known signature with no hits is still listed with 0 PRs.
- `test/metrics.test.ts`: a PR whose round 1 was clean (break-it and excess `last-message.json`, no `-fix.jsonl`) has 1 gate round. A PR stopped at the round limit (round 3 has `last-message.json` but no fix) has 3. A round whose outside pass failed (only an empty `.jsonl` and a `.prompt.md`) adds none.
- `test/metrics.test.ts`: in a design with PRs 1 and 10, PR 1's figures come only from `implement-pr-1.jsonl`, not `implement-pr-10.jsonl`.
- `test/metrics.test.ts`: gate-fix result lines with dispositions `fixed, fixed, declined` give 2 fixed and 1 declined. Values 1, 2, 3, 4, 10 give a median of 3 and a p90 of 10.
- `test/metrics.test.ts`: a PR with no trace folder is left out of the Claude figures' `n`, and a PR whose gate declined nothing still counts as 0 declined.
- `test/metrics.test.ts`: an empty window, and a window whose only PR has not merged, render `—` for every cost figure and median, with no `NaN` or `Infinity`. A missing outside log and a non-JSON outside-log line are skipped.
- `test/metrics.test.ts`: a `git push failed` event without a `pr` counts its design once under "push rejected".
- `test/metrics.test.ts`: a window with a merged PR but no outside-voice rows renders `—` for outside agent-hours per merged PR. A window with a merged PR but no Claude traces renders `—` for Claude agent-hours, dollars per merged PR and merged PRs per $1,000.
- `test/metrics.test.ts`: a trace line that is not JSON and a missing trace folder are skipped without error.
- `test/build.test.ts`: `recordingPushFailures` around a fake whose `push` throws records one `git push failed` event with `pr: 2` for branch `factory/007-x/pr-2`, and rethrows the same error.
- `test/build.test.ts`: `recordingPushFailures` around a fake whose `openPullRequest` calls `this.push`, which throws, records the event.
- `test/build.test.ts`: a push that succeeds records nothing.
- `test/snapshot.test.ts`: a build whose latest events are `review round` then `git push failed` stays at stage 3 (Reviewers).
- `test/sync.test.ts`: a `git push failed` event in the log is sent in the next push like any other event.
- Every test that runs `bin/factory.ts metrics` sets `FACTORY_HOME` and `XDG_STATE_HOME` to fresh temp folders, so `npm test` never reads the machine's real history.
- A test that runs `bin/factory.ts metrics --since 2026-13-01` exits 1 naming the bad date.
- A test that runs `bin/factory.ts metrics --until 2026-01-31` reports the window 2026-01-02 to 2026-01-31, and `--since 2026-12-20` alone ends today.
- A test that runs `bin/factory.ts metrics` against a temp `FACTORY_HOME` fixture prints the window and the five section headings and exits 0.

**Screenshots it must match**

- none

**"Done when" items it delivers**

- 1. On the factory Mac, `factory metrics --since 2026-11-22 --until 2026-12-23` reports 50 PRs across 23 designs, 49 of them merged, matching `events.jsonl`.
- 2. In that report, the marge-web 005 crash loop appears once under "PR started more than once", and once under "outside-model call failed" (not 54 times).
- 3. In that report, the known-friction section shows `zsh-unquoted-glob` in 22 or more designs, `long-tmpdir-socket` in 7 or more, and `playwright-cli-missing` in 8 or more, each with its fix location and fix.
- 4. `factory metrics` with no dates covers the last 30 days and prints the window it used.
- 5. Each section names how many PRs it counted, and the cost section shows Claude and outside-model agent-hours per merged PR, API-equivalent dollars per merged PR and merged PRs per $1,000, with the dollars labelled as API-equivalent.
- 6. A `known-signatures.json` entry with a bad regular expression or an unknown `fixLocation` makes `factory metrics` exit 1 with a message naming that entry.
- 7. When GitHub rejects a push during a build, `events.jsonl` gains a `git push failed` event for that design and PR, and the next push to the report server carries it.

<!-- factory: finished plan for design 799cab8453b6f80f64bd0175c0156545d5739f66aa0a6b53f51801e2161f4c1a, plan 011c00b9fdfbd607e57e57d5e5712091e244fc95da2c0c8cbbbb29f5d50a4645. Any edit to this file or the design undoes it; run "factory finalize" again. -->
