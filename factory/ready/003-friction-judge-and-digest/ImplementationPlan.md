# 003-friction-judge-and-digest — Implementation plan

The design files beside this plan are the truth; this plan only says how to build them.

Two PRs into `main`, the factory repo's only long-lived branch, in the order the roadmap gives.
PR 1 adds `factory score`, which nothing runs on its own, plus one ignored event type in the snapshot, so builds behave as before.
PR 2 adds `factory digest` and the nightly job's files. The owner installs the job by hand (Design.md decision 12).
`deploy/auto-update.sh` moves the running factory to each PR once it merges.
Run `npm test` before every commit. No test may call a model or `outside-voice`: the runner is injected, as `lib/agents.ts` callers do.
No changelog: the factory repo has none.
The prompt and schema are copied word for word from the design's `calibration/` folder, because those are the texts calibration measured. Any change to them needs a new calibration and a version bump (decision 8).

| PR | Title | Depends on | Hard |
|---|---|---|---|
| 1 | feature: grade each finished PR's run for environment friction and send the score to the report server | — | yes |
| 2 | feature: rank a month of friction in one digest, and grade new PRs every night | 1 | no |

## PR 1 — feature: grade each finished PR's run for environment friction and send the score to the report server

The owner runs `factory score` on the factory Mac. The outside model grades up to 10 finished PRs not graded yet, newest first, and stops if a build starts.
Each score lands in `$FACTORY_HOME/scores.jsonl` and reaches Marge as a `pr_score` artifact.
`factory score --replay --version 2-rc1` grades under a draft rubric without sending anything.

**Changes**

- `prompts/score-env-friction.md`: a byte-for-byte copy of `factory/ready/003-friction-judge-and-digest/calibration/score-env-friction.md`.
- `schemas/score-env-friction.json`: a byte-for-byte copy of `calibration/score-env-friction.json`.
- `prompts/README.md`: one row in the table:
  - file: `score-env-friction.md`;
  - sent when: `factory score` grades a finished PR;
  - to: the outside model, always on antigravity;
  - can edit files: no.
- New `lib/compact.ts`, implementing Design.md decision 2:
  - It exports `compactPr(files: string[], home: string): Promise<string>`. `files` are the step traces in lifecycle order, and it returns the text.
    - The worktree is the `cwd` of each file's first `system`/`init` line. When there is none, no worktree is rewritten.
    - The worktree is replaced before `home`, since it sits under it, and an empty path is never replaced.
    - It reads each file with `readline` over `fs.createReadStream`. For each line it parses only `message.content`, `parent_tool_use_id`, `type`, `subtype`, `cwd`, `status`, `summary` and `structured_output`, never `tool_use_result`.
    - A line that is not JSON is skipped.
    - An attempt marker reads `structured_output?.status ?? subtype ?? 'unknown'` and `structured_output?.blockers ?? []`. The gate-fix and review answers have `blockers` but no `status`.
    - Cleaning runs in this order: strip ANSI codes, then the 2% binary check, then remove NULs and lone surrogates.
  - It exports constants named for decision 2's sizes and pattern:
    - `COMMAND_CHARS = 400`;
    - `OK_CHARS = 250`;
    - `ERROR_CHARS = 400`;
    - `MIDDLE_LINES = 8`;
    - `LINE_CHARS = 200`;
    - `TEXT_CHARS = 300`;
    - `MAX_BYTES = 240 * 1024`, with `HEAD_BYTES = 80 * 1024` and `TAIL_BYTES = 160 * 1024`;
    - `ERROR_LINE`.
  - Lines print in the formats decision 2 gives. Calibration's prototype output for one run looked like this:
    ```text
    === implement-pr-1.jsonl ===
    [12] Bash: make demo-env
      -> [12] exit 2: <first 400 chars>
    [… 1385 chars cut; error-looking lines kept: …]
    Unable to find application named 'Simulator'
    […]
    <last 400 chars>
    agent: Simulator.app is missing from this Xcode; running headless instead.
    (background task completed: xcodebuild test …)
    === attempt ended: status=blocked blockers=["needs owner: …"] ===
    ```
    Subagent calls and results are indented two spaces and tagged `(sub)` after the number.
- New `lib/score.ts`:
  - **Constants:**
    - `SCORER = 'env_friction'`;
    - `SCORER_VERSION = '1'`;
    - `SCORE_PROVIDER = 'antigravity'`;
    - `DEFAULT_TIER = 'heavy'`;
    - `DEFAULT_LIMIT = 10`;
    - `POLL_MS = 5_000`;
    - `CALL_TIMEOUT_MS = 10 * 60_000`.
  - **Types:**
    - `FrictionInstance { signature; evidence; toolCallsLost; fixLocation: 'host' | 'repo' | 'factory'; fixHint }`.
    - `PrScore { scorer; scorerVersion; score: 1 | 0.6 | 0.2; passed; grader; instances: FrictionInstance[] }`. Both are exported from `lib/store.ts`, beside `MetricsReport`.
    - `ScoreLine = PrScore & { repo; design; pr }`.
  - **`eligiblePrs(events, traceFolder)`:**
    - It works out the shared folders itself, as `gatherRecords` does: `sharedTraceDirs` over `traceFolder` of every distinct `(repo in lower case, design)` in `events`.
    - It applies decision 1 and returns each PR's `{ repo, design, pr, runId, terminalAt, files }`, newest `terminalAt` first.
    - `files` holds the existing non-empty `implement-pr-<n>.jsonl`, then `gate-pr-<n>-round-<r>-fix.jsonl` by `r`, then `review-pr-<n>-round-<r>.jsonl` by `r`. It is matched by exact name, as in `lib/metrics.ts`'s `readTraces`.
    - `runId` comes from the resolved event list (next item).
  - **`readScores(file)`:** returns the `ScoreLine`s and skips any line that is not JSON with a logged warning.
    - `scored(lines, version)` is the set of `` `${repo.toLowerCase()}\n${design}\n${pr}` `` keys for `SCORER` at that version.
  - **`checkAnswer(answer, compacted)`:** applies decision 4 in this order, and returns `{ instances, dropped: string[] }`:
    1. It collapses whitespace in and trims `evidence` and `fixHint`.
    2. It drops, with a reason, an instance whose `evidence` or `fixHint` is then empty, whose `evidence` is not in the compacted text (both collapsed), or whose `signature` or `fixLocation` is invalid.
    3. It clamps `toolCallsLost` to a whole number of at least 0.
    4. It merges the remaining instances with the same signature.
    5. It cuts `evidence` and `fixHint` to 200 characters.
    `scoreRun` writes each `dropped` reason to its injected `log` (default `console.error`).
    - `scoreOf(instances)` returns `{ score, passed }` from the table.
  - **`gradePr(pr, deps)`:**
    - It compacts the PR and renders the prompt with `{{signatures}}`: one table row per signature, `` | <id> | `<pattern source>` | <fixLocation> | <fix> | ``.
    - It runs the judge via `deps.judge(prompt, tier)`, checks the answer and builds the `PrScore`.
  - **The real `judge`:**
    - It throws `Error('grading must never run on Claude')` before spawning if `SCORE_PROVIDER` (injectable for the test) is `claude`.
    - It makes the scratch folder with `fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'factory-score-')))`, since macOS's `/var/folders` is a link to `/private/var/folders` and outside-voice logs the real path. It then spawns outside-voice as `ApiContract.md` says: `detached: true` so it can kill the group, and `env: { ...process.env, OUTSIDE_VOICE_PROVIDER: SCORE_PROVIDER }`.
    - It registers `SIGINT`, `SIGTERM` and `SIGHUP` handlers that kill the live child's group, as `lib/agents.ts` does. It attaches an `error` listener to `child.stdin`, so a child that exits early cannot raise an unhandled `EPIPE`.
    - Every `POLL_MS` (injectable for tests) it calls `deps.buildRunning()`. When that is true, it kills `-pid` with `SIGKILL` and rejects with a `Yielded` error. It does the same, rejecting with a timeout error, after `CALL_TIMEOUT_MS`.
    - It reads `answer.json`, then finds `grader` in outside-voice's log by `dir === scratch`. The scratch folder is removed in `finally`.
  - **`buildRunning(home)`:** true when `lockHeld` (from `lib/build.ts`) is true for `build.pid` in any directory entry of `worktrees/`. A missing `worktrees/` is false, and plain files such as `.DS_Store` are skipped (`readdirSync` with `withFileTypes`).
  - **`scoreRun({ limit, tier, replayVersion }, deps)`:**
    - It loops over eligible PRs not yet scored at the version. Before each PR, `buildRunning()` true means it logs `a build is running; stopping` and returns.
    - After each graded PR it appends the `ScoreLine` to `scores.jsonl`. Unless replaying, it then calls `store.record({ runId, repo, design, pr, at: now, type: 'pr scored' }, score)`, so `record` saves the artifact.
    - A `Yielded` error returns at once. Any other error logs `failed … : <message>`, and after two in a row it returns exit 1.
    - It prints the lines `ApiContract.md` gives and returns the exit code.
  - **`checkOptions({ replay, version, limit, tier })`**, called by `bin/factory.ts` before anything else. It throws:
    - `Error('--replay needs --version')`;
    - `Error('--version needs --replay')`;
    - `Error('a replay version must not be a whole number: <v>')`;
    - `Error('a replay version is 1 to 32 lower-case letters, digits, dots, underscores or hyphens: <v>')`;
    - `Error('--limit must be a whole number of at least 1')`;
    - `Error('--tier must be heavy, mid or light')`.
    `bin/factory.ts` prints the message and exits 1.
- `lib/store.ts`:
  - `'pr scored'` joins the `FactoryEvent['type']` union.
  - `saveReport` and `record` accept `PrScore`.
- `lib/sync.ts`:
  - `readArtifact` maps `pr scored` to `pr_score`, and the `Artifact['kind']` union gains it.
  - It exports `resolvedEvents(text: string): LoggedEvent[]`, the parsed lines with ids and `runId`s filled the way `readLog` fills them, built on `readLog` with no log output. `lib/score.ts` uses it for `runId`.
- `lib/snapshot.ts`: in `inFlight`, `run` leaves out `pr scored` events, so `latest` and `lastEventAt` both ignore them. Add a comment saying why.
- `bin/factory.ts`:
  - `score` with `--limit`, `--tier`, `--replay` (boolean) and `--version`, plus the usage text from `ApiContract.md`.
  - It reads `known-signatures.json` beside `bin/` as `metrics` does, builds the trace-folder mapping with `traceFolderFor`, and sets `process.exitCode` from `scoreRun`.
- New `bin/calibrate-friction.ts`, run by hand only:
  - It takes an answer-key path and an output folder. Each run's `trace` is resolved under `$FACTORY_HOME/runs`.
  - For each run, it compacts that one implement trace with `compactPr`, renders the prompt with `known-signatures.json`, and grades it with the real `judge` at `--tier` (default heavy).
  - It writes `<id>.compact.txt` and `<id>.json` (the checked instances) to the folder.
  - It writes nothing else and records nothing. It is how the "Done when" calibration check is rerun, with the blind matching then done as Design.md describes.
  - It is not run by `npm test`.
- `docs/reporting.md`:
  - `pr scored` goes under "Types today", "The pull request", noting it can arrive long after the PR merged and is not a build stage.
  - The artifacts section names `pr_score` and adds a table of its body, from `ModelChanges.md`.
- `README.md`: one usage line for `factory score`.

**Tests**

- `test/compact.test.ts`, on a small fixture trace written in the test:
  - a Bash call that fails prints `-> [1] exit 1:` with the text after `Exit code 1`;
  - a successful `Read` prints `ok: (N chars)` and never its text;
  - a 5,000-character Bash result keeps its first and last 250 characters and the one `Error: listen EINVAL` line from its middle;
  - an image part prints `[image]`;
  - a result that is mostly control characters prints `[binary output, N chars]`;
  - a top-level `tool_use_result` holding `SECRET_MARKER` never appears;
  - a subagent call is tagged `(sub)` and numbered in sequence;
  - two `result` lines give two attempt markers with `status` and `blockers`;
  - the worktree path from the `init` line prints as `<wt>` even though it sits under the home folder, which prints as `~`;
  - a trace with no `init` line rewrites only the home folder;
  - a gate-fix `result` with `blockers` and no `status` prints `status=success` (its subtype), not `undefined`;
  - text with ANSI colour codes is not taken for binary;
  - a compacted text over 240 KB keeps exactly the first 80 KB and last 160 KB at line ends, with the omitted marker;
  - two files in order print their `=== <name> ===` headers in order and number calls across both.
- `test/score.test.ts`:
  - `eligiblePrs`:
    - leaves out a PR with no `pr merged`/`pr closed`;
    - leaves out a PR whose latest `pr started` comes after its `pr merged`;
    - leaves out a PR with no traces;
    - leaves out both PRs of two repos whose trace folders collide;
    - orders by terminal time, newest first;
    - lists `implement`, then gate fixes by round, then reviews by round;
    - gives a legacy line with no `runId` the same `runId` that `lib/sync.ts` sends for it.
  - `checkAnswer`:
    - drops an instance whose evidence is not in the text, even with spacing differences ignored, and keeps one that differs only in spacing;
    - merges two instances with the same signature, adding up `toolCallsLost`;
    - drops a bad `signature` or `fixLocation`;
    - cuts a 300-character `fixHint` to 200 characters;
    - drops an instance whose `evidence` is empty or only spaces, even though every text contains the empty string;
    - drops an invalid duplicate before merging, so it adds nothing to the merged `toolCallsLost`;
    - and `scoreRun` writes each drop's reason to the injected `log`.
  - `checkOptions`: `--replay` without `--version`, `--version` without `--replay`, `--version 2`, `--version Bad/Version`, `--limit 0` and `--tier huge` each throw their message.
  - `buildRunning` on a real folder:
    - true with `process.pid` in `worktrees/<repo>/build.pid`;
    - false with a dead pid;
    - false with no `worktrees/` folder;
    - false, not a crash, with a stray `.DS_Store` file in `worktrees/`.
  - `scoreOf`: none gives 1/true, 9 calls 0.6/false, 10 calls 0.2/false.
  - `scoreRun`, with a fake `judge`:
    - grades 2 PRs, writing 2 `scores.jsonl` lines with exactly the nine keys, and 2 `pr scored` events whose artifacts are `pr_score` bodies with exactly the six keys;
    - a second run grades neither;
    - `--limit 1` grades only the newest PR;
    - with `buildRunning` true before the first PR, the judge is never called and it exits 0;
    - a judge that rejects with `Yielded` writes nothing and exits 0;
    - one failure followed by a success grades the second PR and exits 0;
    - two failures in a row stop with exit 1 and leave the third PR alone;
    - a replay at `1-rc1` writes `scores.jsonl` lines only, and skips PRs already scored at `1-rc1` but not those scored at `1`;
  - The real `judge`:
    - with the provider set to `claude`, it throws before spawning anything;
    - with a fake `outside-voice` script on `PATH` that records its argv, `$(pwd)` and `OUTSIDE_VOICE_PROVIDER` and then sleeps, at a 50 ms poll, a `buildRunning` that turns true kills the script's process group within one poll, and the scratch folder is gone afterwards;
    - with a fake that writes an answer and a log row whose `dir` is its own `$(pwd)`, `grader` reads `antigravity/<model>`. That catches a scratch path left unresolved under macOS's linked temp folder.
  - Version pin: the SHA-256 of `prompts/score-env-friction.md` plus `schemas/score-env-friction.json` equals the value recorded in the test for `SCORER_VERSION` `1`, and the compactor constants equal decision 2's values. The failure message says to recalibrate and bump the version.
- `test/score.test.ts`, the command, spawning `node bin/factory.ts score` against a temporary `FACTORY_HOME` with no model call:
  - `--replay --version 2` exits 1 with the whole-number message;
  - `--replay` alone exits 1 with `--replay needs --version`;
  - with a live pid in `worktrees/<repo>/build.pid` and a fake `outside-voice` on `PATH` that records being run, it exits 0 and the fake was never run.
- `test/snapshot.test.ts`: a `pr scored` event for PR 1, recorded after PR 2's last event, leaves PR 2's stage and `lastEventAt` unchanged, and PR 2 still reads `no_progress` once quiet for over an hour. A finished design with a later `pr scored` stays `done` with its `design finished` time.
- `test/sync.test.ts`: a `pr scored` event with an artifact is sent with `kind: 'pr_score'` and the body unchanged.
- `test/store.test.ts`: `record` with a `PrScore` saves it as the event's artifact.

**Screenshots it must match**

- none

**"Done when" items it delivers**

- 1. `npm test` passes with no model call, covering the compactor on a fixture trace, the dropped non-verbatim instance, the score table, the refused `claude` provider, the yield on a live `build.pid`, the two-failure stop, the snapshot ignoring `pr scored`, and the prompt-and-schema hash pinned to `SCORER_VERSION`.
- 2. On the factory Mac, `factory score --limit 1` grades the newest finished PR not yet scored. It appends one line to `$FACTORY_HOME/scores.jsonl` with `scorer`, `scorerVersion` `"1"`, `score`, `passed`, `grader`, `instances`, `repo`, `design` and `pr`, and nothing else. It also appends one `pr scored` event carrying that PR's existing `runId` to `events.jsonl`.
- 3. That call's line in `~/.local/state/outside-voice/runs.jsonl` has `provider` `antigravity`, and its `dir` is a temporary folder, not a worktree.
- 4. Running `factory score --limit 1` again grades the next PR, not the same one.
- 5. `factory score --replay --version 1-rc1 --limit 1` appends one `scores.jsonl` line at version `1-rc1`, and adds nothing to `events.jsonl` or `artifacts/`. `--replay --version 2` exits 1 with a message that a replay version must not be a whole number.
- 6. With a live process's pid written to a repo's `worktrees/*/build.pid`, `factory score` exits 0 without calling outside-voice, and writing the pid during a call kills the call within about 5 seconds, writes nothing and exits 0.
- 7. After the watcher's next sync, the `pr_score` artifact has left `$FACTORY_HOME/artifacts/`, `watch.log` shows no sync error, and Marge lists no new build.
- 9. Running the shipped prompt on the 12 answer-key traces, as in "How calibration ran", recalls at least 36 of the 42 key instances, with fewer than 10% of its instances caused by the agent's own code.

## PR 2 — feature: rank a month of friction in one digest, and grade new PRs every night

The owner runs `factory digest` and sees a month of friction ranked by the tool calls it cost: known signatures and new candidates, each candidate with its verbatim evidence.
Once the owner installs `com.playola.factory-score`, new PRs are graded every night at 02:00 with no one remembering to.

**Changes**

- New `lib/digest.ts`:
  - `digest({ records, designEvents, signatures, lines, window, version, eligible })` is pure and returns a summary.
    - `records` and `designEvents` come from phase 1's `gatherRecords`, and `summarize` gives the incidents.
    - `lines` come from `readScores`, filtered to `SCORER` and `version`, and joined to the window's PRs by `(repo lower case, design, pr)`.
  - Score lines are de-duplicated by `(repo in lower case, design, pr)`, keeping the first, so a repeated line never counts twice.
  - **Summary:**
    - the window and the PRs in it (`n`, from `summarize().counts.prs`);
    - `scored` / `eligible`, where `eligible` counts the window's PRs that `eligiblePrs` returns;
    - `passed` of `scored`;
    - how many scored `1`, `0.6` and `0.2`.
  - **Known rows:** one per `known-signatures.json` id, including those with no hits. Each row has:
    - the sum of the judge's `toolCallsLost`;
    - the judge's PRs and designs;
    - phase 1's regex PRs and designs from `summarize().signatures`;
    - `fixLocation` and `fix`.
  - **Candidate rows:** one per other `signature`. Each row has:
    - the summed `toolCallsLost`;
    - its PRs and designs;
    - the most common `fixLocation` (ties go to `factory`, then `host`, then `repo`);
    - the `fixHint` of its costliest instance;
    - up to 2 evidence lines, from its costliest instances, each with `repo design PR n`;
    - `twoPlus` when it has 2 or more designs.
  - Both lists are sorted by `toolCallsLost` descending, then PRs descending, then id.
  - `renderDigest(summary, window, version)` prints:
    - first line: `factory digest: PRs first started <since> to <until> (UTC), scorer env_friction version <v>`;
    - then the sections `Summary`, `Incidents`, `Known friction` and `Candidate signatures to promote by PR`.
    - Columns are laid out with the `table` helper from `lib/metrics.ts`, exported for this.
    - An empty candidate list prints `  none`. Evidence lines are indented under their candidate as `    "<evidence>" (<repo> <design> PR <n>)`.
- `bin/factory.ts`: `digest` with `--days` (positive whole number, default 30) and `--version` (when given, it must match `^[a-z0-9][a-z0-9._-]{0,31}$`, else exit 1 naming `--version`), plus `--config`.
  - The window is `reportWindow({ since: <today − (days − 1)> }, now)`, reusing phase 1's code.
  - It builds the sources as `metrics()` does and prints the rendering. A bad `--days` exits 1 naming it. Add the usage line.
- New `deploy/com.playola.factory-score.plist.template` and `deploy/run-score.sh`, as `ApiContract.md` says. `run-score.sh` follows `run-metrics.sh`, but sources only `$FACTORY_HOME/env`.
- `deploy/install-launchd.sh` and `deploy/uninstall-launchd.sh`:
  - `LABELS` gains `com.playola.factory-score`.
  - Given arguments, each must be in `LABELS`; otherwise they print `unknown job: <arg>` and exit 1 before touching anything. Only the jobs given are handled.
  - With no arguments they handle all of them, as today.
  - The closing message names `score.log` too.
- `deploy/README.md`:
  - the nightly job, and what `score.log` shows;
  - the one-job install command from Design.md decision 12;
  - that on the factory Mac `FACTORY_HOME="$HOME/factory"` must be set, because the scripts default to `~/.factory`;
  - that the metrics job stays uninstalled until marge-web's weekly-reports page ships.
- `README.md`: one usage line for `factory digest`.

**Tests**

- `test/digest.test.ts`, on a fixture:
  - Records come from 3 PRs in 2 designs, and score lines cover 2 of them at version `1` and 1 at `1-rc1`. One `known-signatures.json` id has regex hits but no judge instances.
  - Coverage prints `Scored 2 of 3`, and the version `1` digest never counts the `1-rc1` line.
  - The known row with regex hits only shows 0 tool calls and its phase 1 counts.
  - A candidate seen in 2 designs is marked `[2+ designs]` and listed above a candidate with fewer tool calls lost.
  - On a second fixture, a candidate hit in 3 scored PRs at version `1`, with 3 different `toolCallsLost`, shows only the 2 costliest evidence lines, costliest first, each with its PR.
  - A tie on `fixLocation` resolves to `factory`.
  - With no candidates, the section prints `none`.
  - A PR first started outside `--days` is counted nowhere.
  - A score line repeated for the same PR and version counts once.
  - The command, run as `test/metrics.test.ts` runs `factory metrics`:
    - `factory digest --days 30` prints the first line and the four section headings;
    - `--version 1-rc1` prints that version in the first line;
    - `--days 0` exits 1 naming `--days`, and `--version Bad/Version` exits 1 naming `--version`.
- `test/deploy.test.ts`:
  - `com.playola.factory-score` joins the test's `LABELS`, so the existing plist checks cover it;
  - the score plist renders with the paths substituted, `Hour` 2 and `Minute` 0, no `Weekday`, `RunAtLoad`, `KeepAlive` or `StartInterval`, `run-score.sh` as its program and `score.log` as both logs;
  - `install-launchd.sh com.playola.factory-score` bootstraps only that label and never boots out the watcher;
  - `install-launchd.sh nope` exits 1 and runs no `launchctl` command;
  - with no arguments it still loads all four;
  - `uninstall-launchd.sh com.playola.factory-score` removes only that plist;
  - `run-score.sh` sources `env` and not `secrets.env`: a `secrets.env` that would fail the run is never read.

**Screenshots it must match**

- none

**"Done when" items it delivers**

- 8. `factory digest --days 30` prints the scored coverage, the judge's pass counts, phase 1's incidents, the known-friction ranking and the candidate signatures, each candidate with verbatim evidence and its PR. `--version 1-rc1` reads only that version's lines.
- 10. `FACTORY_HOME="$HOME/factory" deploy/install-launchd.sh com.playola.factory-score` loads only that job: `launchctl list` shows `com.playola.factory-watch` with its pid unchanged and no `com.playola.factory-metrics`, and after its first night `score.log` lists at most 10 PRs.

<!-- factory: finished plan for design 02a564f1fd75b3a7ad234a274bff7f12b2972c4a41b35bc02e17904bc6cc772a, plan b63cb93cab4ddc0f58a4927a6133983f5b7d8d8a7ea7b31161bdc50c4fe24f80. Any edit to this file or the design undoes it; run "factory finalize" again. -->
