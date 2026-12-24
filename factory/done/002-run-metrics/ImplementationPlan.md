# 002-run-metrics — Implementation plan

The design files beside this plan are the truth; this plan only says how to build them.

Two PRs into `main`, the factory repo's only long-lived branch. PR 1 is the read-only command plus one extra event at a push that already fails, so builds behave as before. PR 2 publishes the report weekly; its launchd job is installed by hand, only after marge-web's page for these reports has shipped (Design.md decision 11). `deploy/auto-update.sh` moves the running factory to it once it merges. Run `npm test` before every commit. No changelog: the factory repo has none.

| PR | Title | Depends on | Hard |
|---|---|---|---|
| 1 | feature: report what went wrong across past runs and what each merged PR cost | — | no |
| 2 | feature: post last week's run report every Monday and keep each one in the report server | 1 | no |

## PR 1 — feature: report what went wrong across past runs and what each merged PR cost

The owner runs `factory metrics` on the factory Mac and sees, for the PRs started in a window:
- operational incidents and known environment friction, each counted once per PR and design, with where the fix belongs;
- the share of PRs that ran clean, and why each other one did not;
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
    - For each record, it reads that PR's Claude traces, matched by exact name so PR 1 never reads PR 10's: `implement-pr-<n>.jsonl` (the implement step and every retry append to it), `^gate-pr-<n>-round-\d+-fix\.jsonl$` and `^review-pr-<n>-round-\d+\.jsonl$`. Each file is read once and split into lines, and a line is parsed only when it contains `"type":"result"`, `"tool_use"` (the assistant lines that name each call) or `"tool_result"`.
    - It sums `duration_ms`, `num_turns` and `total_cost_usd` over every result line.
    - It counts `structured_output.dispositions[].action` from gate-fix result lines.
    - It tests each signature's `pattern` only against output the agent's own commands produced. It keeps each `tool_use` block's `id`, `name` and `input` as it reads.
      - A `tool_result` block is tested only when the `tool_use` it answers (same `tool_use_id`) is named `Bash`, and that call's `input.command` names none of `factory/ready/`, `factory/done/`, `known-signatures.json` or `docs/run-scoring-roadmap.md`.
      - Its text is the block's `content`: a string, or the joined `text` of an array.
      - Everything else is skipped: results of `Read`, `Grep`, `Glob`, `Task` and other tools; Bash output of the design, the plan and the signature list (which hold every pattern by design); the agent's own text; and prompts.
      - On today's history this rule finds the same designs for every seeded signature as matching all tool results did.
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
    - It returns a verdict per PR with `claudeResults > 0`. The PR is clean when it has no incident of its own (its event incidents, `starts > 1`, `outside.failed > 0`) and no signature. Otherwise the verdict lists those incident names and signature ids. It also returns the clean count over that `n`. Design events never mark a PR.
    - It returns cost per merged PR: the totals over every PR in the window (merged or not, so failed work counts against what shipped) divided by the merged count, for Claude agent-hours, outside agent-hours and API-equivalent dollars, plus merged PRs per $1,000. Each is `null` when nothing merged. The Claude agent-hours and the dollars are also `null` when no PR in the window has Claude results, and outside agent-hours when none has outside-voice rows. Merged PRs per $1,000 is `null` when the dollars are `null` or 0.
  - **`renderReport(summary, window): string`:**
    - It prints the window first, then six sections: totals, clean runs, cost per merged PR, per-PR efficiency, incidents and known friction.
    - Clean runs prints `Clean runs: X of N (Y%)` (`—` for the percent when N is 0), then one line per PR that is not clean, newest first by `firstStartedAt`: `repo design PR n: reason, reason`.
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
- `test/metrics.test.ts`: a pattern present only in an assistant text block and in the step's `.prompt.md` does not count. The same pattern in the result of a `Bash` call (string form, and array-of-text form) counts once for that PR.
- `test/metrics.test.ts`: the `Bash` fixture is real stream-json, with the `tool_use` on an assistant line and its result on a later user line, so the reader must join them across lines.
- `test/metrics.test.ts`: a `Read` of `factory/ready/002-run-metrics/ImplementationPlan.md` whose result holds all eight seeded patterns counts none. So does a `Bash` call `cat known-signatures.json`, and a `tool_result` whose `tool_use_id` matches no `tool_use`.
- `test/metrics.test.ts`: `--since 2026-12-02 --until 2026-12-03` keeps a PR first started at `2026-12-03T23:59:59.999Z` and drops one first started at `2026-12-01T23:59:59Z`, even if that one's later events fall inside the window.
- `test/metrics.test.ts`: `traceFolderFor` with a watched `~/factory/repo` whose `repoIdOf` answers `Playola-Radio/Factory` gives `runs/repo-<design>-build/traces` for `playola-radio/factory`. A clone whose `repoIdOf` throws, an unwatched `owner/app`, and `watchText: null` each fall back to `runs/<name>-<design>-build/traces`.
- `test/metrics.test.ts`: two merged PRs with result totals of 600,000 ms / $3 and 1,800,000 ms / $5 give 0.33 Claude agent-hours and $4.00 per merged PR, and 250 merged PRs per $1,000. A design-level `build refused for space` counts its design once under "disk refusal".
- `test/metrics.test.ts`: a known signature with no hits is still listed with 0 PRs.
- `test/metrics.test.ts`: of three PRs with traces (one with no incident or signature, one that hit `zsh-unquoted-glob`, one started twice) and one PR without traces, the report prints `Clean runs: 1 of 3 (33%)`. It lists the two not-clean PRs newest first, with `zsh-unquoted-glob` and `PR started more than once` as their reasons. A `build refused for space` in the clean PR's design leaves it clean.
- `test/metrics.test.ts`: a PR whose round 1 was clean (break-it and excess `last-message.json`, no `-fix.jsonl`) has 1 gate round. A PR stopped at the round limit (round 3 has `last-message.json` but no fix) has 3. A round whose outside pass failed (only an empty `.jsonl` and a `.prompt.md`) adds none.
- `test/metrics.test.ts`: in a design with PRs 1 and 10, PR 1's figures come only from `implement-pr-1.jsonl`, not `implement-pr-10.jsonl`.
- `test/metrics.test.ts`: gate-fix result lines with dispositions `fixed, fixed, declined` give 2 fixed and 1 declined. Values 1, 2, 3, 4, 10 give a median of 3 and a p90 of 10.
- `test/metrics.test.ts`: a PR with no trace folder is left out of the Claude figures' `n`, and a PR whose gate declined nothing still counts as 0 declined.
- `test/metrics.test.ts`: an empty window, and a window whose only PR has not merged, render `—` for every cost-per-merged-PR figure, with no `NaN` or `Infinity`. In the empty window every median is `—` too. The unmerged PR's own Claude, outside and gate figures still appear in the medians with `n` 1, since unmerged work counts. A missing outside log and a non-JSON outside-log line are skipped.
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
- A test that runs `bin/factory.ts metrics` against a temp `FACTORY_HOME` fixture prints the window and the six section headings and exits 0.

**Screenshots it must match**

- none

**"Done when" items it delivers**

- 1. On the factory Mac, `factory metrics --since 2026-11-22 --until 2026-12-23` reports 50 PRs across 23 designs, 49 of them merged, matching `events.jsonl`.
- 2. In that report, the marge-web 005 crash loop appears once under "PR started more than once", and once under "outside-model call failed" (not 54 times).
- 3. In that report, the known-friction section shows `zsh-unquoted-glob` in 22 or more designs, `long-tmpdir-socket` in 7 or more, and `playwright-cli-missing` in 8 or more, each with its fix location and fix.
- 4. The report prints "Clean runs: X of N (Y%)", where N counts the PRs in the window that have Claude traces. It also lists each PR that is not clean, with the incidents and signature ids that made it so.
- 5. `factory metrics` with no dates covers the last 30 days and prints the window it used.
- 6. Each section names how many PRs it counted, and the cost section shows Claude and outside-model agent-hours per merged PR, API-equivalent dollars per merged PR and merged PRs per $1,000, with the dollars labelled as API-equivalent.
- 7. A `known-signatures.json` entry with a bad regular expression or an unknown `fixLocation` makes `factory metrics` exit 1 with a message naming that entry.
- 11. When GitHub rejects a push during a build, `events.jsonl` gains a `git push failed` event for that design and PR, and the next push to the report server carries it.

## PR 2 — feature: post last week's run report every Monday and keep each one in the report server

Every Monday morning the bot comments last week's report on the factory repo's "Weekly run metrics" issue, and GitHub emails the owner. The same report goes to the report server, so Marge keeps every week's report in one place. The owner no longer has to remember to run `factory metrics`.

**Changes**

- `lib/metrics.ts`:
  - New `headline(summary, window): string`. It returns, in one line: `**<since> to <until>:** clean runs X of N (Y%) · M PRs merged · top friction: id (k PRs), id (k), id (k)`. The friction is the three signatures with the most PRs, ties broken by id, leaving out those with 0. With none, it reads `top friction: none`. When N is 0 the percent is `—`, from the same formatter `renderReport` uses.
  - New `publishWindow(today: Date)`: the 7 UTC days ending the day before `today`.
- `lib/store.ts`:
  - Add `'metrics report'` to `FactoryEvent['type']`.
  - Widen `record`'s `report` parameter to `PrReport | MetricsReport`, with `interface MetricsReport { since: string; until: string; text: string }`. `artifactBody` drops `worktree` only when the body has one.
- `lib/sync.ts` `readArtifact`: the artifact's `kind` is `metrics_report` when its event's `type` is `metrics report`, otherwise `pr_report` as today.
- New `lib/publish.ts`: `publishReport({ store, repo, window, text, headline, gh, now })`. `gh(args: string[], input?: string): string` runs `gh` and throws on failure.
  - It returns `'already published'`, without calling `gh`, when the event log already has a `metrics report` event whose `runId` is `derivedUuid(\`metrics report\n${since}\n${until}\`)`. That check is also exported as `alreadyPublished(store, window)`.
  - Otherwise it makes the calls in ApiContract.md, in order. It looks for the open labelled issue, and creates the label (ignoring "already exists") and the issue when there is none. It then comments the headline and the folded full report on that issue.
  - Only then does it record `{ runId, repo, design: 'weekly-metrics', at: now, type: 'metrics report' }` with the `MetricsReport` as its report, and return `'published'`.
- `bin/factory.ts` `metrics`:
  - Add a boolean `--publish`. With it and no dates, the window is `publishWindow(new Date())`.
  - `repo` is `repoIdOfClone(path.join(import.meta.dirname, '..'))`.
  - It checks `alreadyPublished` first: when the week is already recorded, it prints `already published` and exits 0 without asking `gh` for a token.
  - Otherwise it awaits `GH_TOKEN` from `realGithubDeps(readSettings(HOME).githubActor.login).token()`, and `gh` runs `execFileSync('gh', args, { input, encoding: 'utf8', env: { ...process.env, GH_TOKEN } })`.
  - It prints the outcome. A thrown `gh` error exits 1 with its last line (`failureDetail`).
  - Add `--publish` to `USAGE`.
- New `deploy/run-metrics.sh`: the same environment setup as `deploy/run-watch.sh` (`$FACTORY_HOME/env`, then `secrets.env`), then `exec node "$REPO_DIR/bin/factory.ts" metrics --publish`.
- New `deploy/com.playola.factory-metrics.plist.template`:
  - Label `com.playola.factory-metrics`, `FACTORY_HOME`, and `ProgramArguments` `/bin/bash __REPO_DIR__/deploy/run-metrics.sh`.
  - `StartCalendarInterval` of `Weekday` 1, `Hour` 8, `Minute` 0, and no `RunAtLoad`.
  - Logs to `__FACTORY_HOME__/metrics.log`.
- `deploy/install-launchd.sh` and `deploy/uninstall-launchd.sh`: add `com.playola.factory-metrics` to `LABELS`.
- `deploy/README.md`: describe the job. Say to run `deploy/install-launchd.sh` for it only once marge-web shows `metrics report` events on their own page and keeps them out of its build history. A missed Monday (the Mac asleep) runs when it wakes, since launchd catches up calendar jobs.
- `docs/reporting.md`:
  - Add `metrics report` to "Types today" as "the factory's weekly report".
  - In "Artifacts", add the `metrics_report` kind and its body (`since`, `until`, `text`).
  - Say that its `design` is `weekly-metrics`, that its `runId` is shared by every report of a window, and that a server should not show it as a build.
- `README.md`: in "Run metrics", say the report is posted every Monday to the "Weekly run metrics" issue and to the report server, and how to install the job.

**Tests**

- `test/publish.test.ts`: with no open issue, `publishReport` calls `issue list`, `label create`, `issue create` and `issue comment` in that order. The comment body starts with the headline and holds the full text inside `<details>`. One `metrics report` event is recorded with `design: 'weekly-metrics'`, the derived `runId`, and an artifact of `{ since, until, text }`.
- `test/publish.test.ts`: with an open issue, it only comments.
- `test/publish.test.ts`: a `label create` that fails with "already exists" carries on.
- `test/publish.test.ts`: a second publish of the same window calls no `gh` and records nothing.
- `test/publish.test.ts`: an `issue comment` that throws records no event, and the error reaches the caller.
- `test/metrics.test.ts`: `publishWindow` on 2026-12-28 gives 2026-12-21 to 2026-12-27, and on 2027-01-01 gives 2026-12-25 to 2026-12-31.
- `test/metrics.test.ts`: `headline` lists the top three signatures by PRs, breaking ties by id, leaves out zero-hit ones, reads `top friction: none` with no hits, and reads `clean runs 0 of 0 (—)` for a week with no PRs.
- `test/sync.test.ts`: a push carrying a `metrics report` event sends its artifact with `kind: 'metrics_report'` and the body unchanged. A `pr opened` event's artifact is still `pr_report`.
- `test/store.test.ts`: a `MetricsReport` artifact is saved whole, and a `PrReport` still loses `worktree`.
- `test/deploy.test.ts`:
  - Install renders `com.playola.factory-metrics.plist` with this machine's paths, no leftover tokens, `Weekday` 1, `Hour` 8 and no `RunAtLoad`.
  - Uninstall removes it.
- A test that runs `bin/factory.ts metrics --publish` with a temp `FACTORY_HOME`, a fake `gh` first on `PATH`, and a stub token:
  - it posts once and records one event;
  - a second run prints `already published` without running `gh` at all (the fake `gh` records every call, including `auth token`).

**Screenshots it must match**

- none

**"Done when" items it delivers**

- 8. After `deploy/install-launchd.sh` installs the metrics job, the factory repo's "Weekly run metrics" issue gains a comment as the bot each Monday morning. It opens with the window, clean-run rate, PRs merged and top three signatures, with the full report folded below, and GitHub emails the owner about it.
- 9. The same report reaches the report server as a `metrics report` event with a `metrics_report` artifact holding `since`, `until` and the report's text.
- 10. Running `factory metrics --publish` twice for the same week posts one comment and records one event.

<!-- factory: finished plan for design a81d1f0ba803ba211bd8436956ef49323a56fa6286dbdbbac7b854156a55406d, plan 84901e1f48d7db7af932b0836d5c4cb0aa5156b71a0e2fff4d7fefb710a350a5. Any edit to this file or the design undoes it; run "factory finalize" again. -->
