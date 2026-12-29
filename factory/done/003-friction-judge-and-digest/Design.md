# 003 — Friction judge and digest

**Who uses it:** the owner, from a terminal on the factory Mac. Today that is one person, one Mac, eight watched repos.

**Intent:** every night, the outside model reads each newly finished PR's run and lists the environment friction it hit, including friction no regex knows yet. Each instance comes with verbatim evidence, the tool calls it cost and where the fix belongs.
`factory digest` ranks that friction by what it cost, next to phase 1's counts, so the owner fixes the most expensive friction first and promotes new signatures into `known-signatures.json` by PR.

This is phase 2 of [`docs/run-scoring-roadmap.md`](../../../docs/run-scoring-roadmap.md). Its decisions 1–7, its "New stored fields" and its "Owner decisions" are taken as settled here.
The architecture was driven by the outside model (`outside-voice --tier heavy`, two rounds), with Claude facilitating and challenging. Every number below was measured on 2026-12-29.

**Out of scope:**
- Anything in Marge, including showing `pr_score` (phase 3).
- A weekly post of the digest. It stays a command until phase 3 (decision 11).
- Opening PRs automatically (phase 4).
- Replaying builds (roadmap decision 7). `--replay` only re-grades retained traces.
- Grading outside-model steps (break-it and excess). They have no tool calls, only findings.
- PRs that never merged or closed (decision 1).
- Fixing the friction it finds. The owner does that by hand.
- Installing either launchd job. The owner does that by hand (decision 12).

**Sizes:**
- **History:** 64 PRs with Claude traces, growing by about 55 a month. 248 step traces, 612 MB, up to 86 MB each.
- **One compacted PR:** median 91 KB, p90 174 KB, largest 427 KB. That is about 186 KB per 250 calls, not the roadmap's estimate of 75–100 KB: the clip sizes that reached the recall bar need the room, and the 240 KB cap keeps every prompt far below agy's limit (decision 2).
- **One judge call:** median about 110 s on the heavy tier, up to 214 s.
- **A night:** at most 10 PRs, so 20–30 minutes. The backlog takes about 6 nights.
- **`scores.jsonl`:** one line per PR per scorer version, so a few hundred lines a year.
- **Signatures:** at most a few dozen known, and a few dozen candidates in a digest.

## Screens

None: `factory score` and `factory digest` are command-line tools and a launchd job, and no screen changes.

## Step 0: phase 1 on the factory Mac (checked 2026-12-29)

- **The checkout is current:** `~/factory/repo` is at `origin/main` (`79fe396`).
- **`factory metrics` works:**
  - It ran in 2 s.
  - The last 30 days have 54 PRs in 30 designs, and 52 of them merged.
  - Clean runs: 6 of 54 (11%).
- **The Monday job was never installed:** `com.playola.factory-metrics` has no plist in `~/Library/LaunchAgents` and is not loaded, so no "Weekly run metrics" issue exists.
  - That follows phase 1's decision 11, which installs the job only after a marge-web page for weekly reports ships.
  - marge-web has no such design yet: its designs stop at `007-answer-from-the-list`.
- **To install the job anyway, the owner's command is:**

  ```bash
  FACTORY_HOME="$HOME/factory" ~/factory/repo/deploy/install-launchd.sh
  ```

  - `FACTORY_HOME` is needed because `install-launchd.sh` and `run-metrics.sh` default to `~/.factory`, which is a stale November home on this Mac. Without it the watcher would be pointed at the wrong home.
  - Today's script also reloads all three jobs, so it restarts `com.playola.factory-watch` mid-build.
  - Each report would show in Marge as a finished run until the marge-web page exists.
  - PR 2 lets the script install one job at a time (decision 12).
- **No seeded fix was applied after phase 1 shipped:**

  | Signature | PRs | Designs |
  |---|---|---|
  | `zsh-unquoted-glob` | 46 | 28 |
  | `playwright-cli-missing` | 13 | 11 |
  | `long-tmpdir-socket` | 8 | 7 |
  | `gnu-timeout-missing` | 5 | 4 |
  | `worktree-hooks-setup` | 3 | 3 |
  | `simulator-app-missing` | 2 | 2 |
  | `xcode-macro-validation` | 2 | 2 |
  | `owner-shell-alias-leak` | 1 | 1 |

  zsh-unquoted-glob still hits the newest runs.
- **What this changes for phase 2:**
  - Most of what the judge reports at first will be known signatures. So the digest keeps known friction and candidate signatures in separate sections (decision 11).
  - Clearing the seeded signatures by hand, as the roadmap planned, makes the candidates easier to read. It is recommended, but it blocks neither PR.

## The answer key and calibration

### The answer key

- **Where it is:** [`calibration/answer-key.json`](calibration/answer-key.json). It holds the 12 implementer runs the roadmap session hand-scored on 2026-12-24.
- **Where it came from:**
  - Three Claude subagents scored four runs each. Their reports survive in that session's transcript (`a0928f74-ead9-4666-92f8-9dc67274d80a`, subagents `a4c22f2fa63c3a54c`, `a45dbd1435cb5768b` and `a9ec6da3ef88e53fe`).
  - The key copies them as written, with nothing added.
- **What it holds:**
  - The runs scored 1 clean, 4 minor and 7 major, as the roadmap says.
  - 42 friction instances, 2 of them marked ambiguous.
  - 8 items the scorers looked at and did not count, such as the agent's own `cd` mistakes and a test that was already flaky. They are the known negatives.

### How calibration ran

- **What was graded:**
  - Each tier graded the 12 `implement-pr-N.jsonl` traces, the step the scorers read.
  - The provider was pinned to antigravity, and each call ran in an empty scratch folder.
- **How the results were matched:**
  - A Sonnet subagent matched judge instances to the key blind, with the sets lettered and the tiers hidden.
  - It opened the transcript for every judge instance that matched nothing, and classed it as one of:
    - real friction the key missed;
    - caused by the agent;
    - not friction;
    - a duplicate.
- **Where the files are:** prompts, transcripts, outputs and match files are in the design session's `.context/tmp/cal/` workspace. The numbers below are the record.

| Round | Tier | Recall of 42 | Judge instances | Real friction the key missed | Agent-caused | False positives (all kinds) |
|---|---|---|---|---|---|---|
| v1: 300/300 clip, no friction kinds | light (2 runs) | 21, 22 (50–52%) | 27, 29 | 6, 7 | 0 | 3.4–3.7% |
| v1 | mid | 26 (62%) | 36 | 8 | 0 | 2.8% |
| v1 | heavy | 31 (74%) | 51 | 15 | 0 | 5.9% |
| v2: compactor of decision 2, friction kinds | light | 26 (62%) | 34 | 7 | 0 | 2.9% |
| v2 | mid | 32 (76%) | 44 | 10 | 0 | 2.3% |
| v2 | heavy (run 1) | 36 (85.7%) | 59 | 18 | 0 | 5.1% |
| v2 | heavy (run 2) | 37 (88.1%) | 60 | 18 | 0 | 5.0% |
| v2 | heavy, no signature list | 37 (88.1%) | 62 | 18 | 0 | 8.1% |
| final: the shipped prompt (`calibration/score-env-friction.md`) | heavy | 36 (85.7%) | 59 | 18 | 0 | 5.1% |

The false-positive column counts every "not friction" instance, including one that every set produced for the same thing: the pre-existing flaky test in C4 that the key lists as not counted (`C4.n1`).
The prompt counts a test that was already flaky or hung before the agent's change as repo friction, as the key itself does for A2's hung test (`A2.5`). Read under the prompt's own rule, that instance is real friction, and every rate above drops by one instance; the shipped prompt's becomes 2 of 59 (3.4%). Recall does not change. `answer-key.json` is left as the scorers wrote it.

### What the numbers show

- **Agent-caused false positives:**
  - In v1, every set's only agent-caused instance was a pre-existing flaky test that the key lists as not counted.
  - It is not the agent's code, so the v2 matching classed it as not friction. Under the prompt's own rule it is repo friction (see the note under the table).
  - No tier ever flagged a failure the agent's own code caused.
- **Heavy is the only tier that passes:** at least 85% recall, under 10% false positives. Across its four v2-or-later runs it recalled 36–37 of 42, so the shipped prompt meets the bar with no room to spare: a later rubric change must be calibrated again (decision 8).
  - Light and mid stay 9 or more points short, even with the v2 prompt.
- **Recall doesn't come from the seeded signatures:** they came from these same 12 runs, yet heavy with an empty list recalls the same 37.
- **The key is incomplete:** heavy finds about 18 real instances it lacks.
- **The biggest judgment call in the matching:**
  - zsh errors (unquoted globs, no word splitting) are counted as real friction, as the roadmap and `zsh-unquoted-glob` already treat them.
  - Counted as agent mistakes, every tier's false-positive rate would be 18–22%. The prompt therefore says so explicitly.
- **Still missed by every heavy run:**
  - B2.3: a wrong container path.
  - B2.4: guessing Swagger URLs.
  - B4.2: the test databases (ambiguous).
  - C1.2: ffmpeg for video recording.
  - C3.2: no local icon source.
- **What changed between v1 and v2:**
  - Head-and-tail clipping alone hid one error completely: the Simulator error in A2 sat in the cut middle of a 2,035-character result. Keeping the error-looking lines from the cut middle fixed it.
  - The prompt gained the list of easy-to-miss friction kinds. They are written as kinds, not as these 12 runs' specifics, to limit fitting the prompt to the key.
  - The final prompt adds only the explicit zsh rule, the signature table and dropping the run label, and scored the same as v2.
- **Calibration shared quota with a build:** a marge-bot gate started during the last run. The nightly job yields in that case (decision 10); the design work did not, for its last few calls.

## Decisions

1. **What is graded: each PR of a design that merged or closed, newest first.**
   - **Eligible:** the PR's latest `pr merged` or `pr closed` event comes after its latest `pr started`, and it has at least one non-empty Claude trace whose folder no other repo shares (phase 1's `sharedTraceDirs`).
   - **Order:** newest terminal event first, so a PR finished today is graded tonight. The backlog drains behind it.
   - **Abandoned designs are not graded.** Only 3 designs were ever abandoned, they already show in phase 1's incidents, and their traces mix with the attempt that reclaimed them.
   - **One judge call per PR.** It reads all the PR's Claude steps in lifecycle order:
     - `implement-pr-N.jsonl` (every attempt);
     - each `gate-pr-N-round-R-fix.jsonl` by round;
     - each `review-pr-N-round-R.jsonl` by round.
     Outside-model steps have no tool calls and are skipped.
2. **The compactor turns a PR's traces into one plain-text run.** It is the v3 compactor that calibration measured.
   - **Reading:** each trace is streamed line by line, never read whole, since one is 86 MB. Each user line's top-level `tool_use_result` holds a second copy, often base64 images, and is never read.
   - **Calls and results:**
     - Every tool call is numbered `[1]…[M]` across the whole PR, in order. A subagent's calls are numbered the same way and tagged `(sub)`.
     - Each call prints as `[n] Tool: <command, path or input>`. A command or input is clipped to 400 characters.
     - Each result prints as `-> [n] <status>: <body>`. Status is:
       - `exit N` when the text starts `Exit code N`;
       - `error` when `is_error` is set otherwise;
       - `ok` otherwise.
   - **Bodies:**
     - A successful result of any tool but `Bash` and `Task` shows only `(N chars)`. File contents and search hits rarely show friction, and they are most of the bulk.
     - A successful `Bash` or `Task` result keeps its first 250 and last 250 characters.
     - A failed one keeps 400 and 400.
     - When a body is cut, up to 8 lines from the cut part that look like errors are kept too, each up to 200 characters. Their pattern is `error|fail|fatal|not found|unable|denied|no such|cannot|can't|timed? ?out|refused|missing|invalid|exception|blocked|EINVAL|EADDRINUSE|ENOENT`, ignoring case.
     - This is not the keyword pre-filter the roadmap dropped: the judge still reads every call, and the pattern only picks which cut text survives.
   - **Everything else in the run:**
     - The agent's `text` blocks print as `agent: …`, clipped to 300 characters. `thinking` blocks are empty in these traces and are skipped.
     - Each background task's `task_notification` prints as a `(background task …)` line, clipped to 300 characters.
     - Each `result` line prints as an attempt marker with its `status` and `blockers`.
     - Each step starts with a `=== <step file name> ===` line.
   - **Cleaning:**
     - Image parts print as `[image]`.
     - A result where more than 2% of characters are control characters prints as `[binary output, N chars]`.
     - ANSI colour codes, NUL bytes and lone UTF-16 surrogates are removed.
     - The PR's worktree path becomes `<wt>`, and `/Users/<name>` becomes `~`.
   - **A run over 240 KB:** 3 of 64 PRs today. It keeps its first 80 KB and last 160 KB, cut at line ends, with a `[… K KB of the run omitted …]` line between them. That way the latest attempt and its blockers survive, and the prompt stays far below macOS's 1 MB argument limit, which agy is given the prompt through.
   - **Cost of being wrong:** friction that shows only inside a successful `Read`, or only in the omitted middle of one of those 3 runs, is invisible.
3. **The judge prompt is [`calibration/score-env-friction.md`](calibration/score-env-friction.md), shipped word for word as `prompts/score-env-friction.md`.**
   - **What it covers:**
     - It defines friction by where the fix belongs (`host`, `repo`, `factory`).
     - It lists the kinds that are easy to miss because the agent works around them inside a successful result.
     - It says to report every instance, even one that cost a single call.
   - **How it rules out friction the agent caused itself:**
     - A "never report" list: bugs in code the agent wrote and tests that code broke, its own command mistakes, normal reading and test-and-fix cycles, harmless optional reads, and design gaps.
     - One test: "if the same agent made the same choices on a perfectly set-up Mac with a correct repo setup, would this effort have been needed? If yes, it is not friction."
     - Mixed cases count only when the environment's part would have cost the effort on its own.
   - **zsh:** the prompt states that zsh globbing and word-splitting count as factory friction, because the factory can tell agents about zsh.
   - **Known signatures:** `known-signatures.json` is rendered into the prompt as a table (`id | pattern | fixLocation | fix`), so the judge reuses an id where one fits. It mints a new kebab-case id only for new friction, named for the cause, not the symptom.
   - **Placeholders:** `{{signatures}}` (the table rows) and `{{transcript}}` (the compacted run).
   - **Its schema:** [`calibration/score-env-friction.json`](calibration/score-env-friction.json), shipped as `schemas/score-env-friction.json`. It asks for `instances` only, each with `signature`, `evidence`, `toolCallsLost`, `fixLocation` and `fixHint`, and no run label.
4. **Code, not the model, decides what is kept and the score.**
   - **Verbatim evidence:**
     - An instance whose `evidence` is not a substring of the compacted run it was given, both with whitespace runs collapsed to one space, is dropped and logged to stderr.
     - Calibration's heavy runs had 0 or 1 such instances in 60.
   - **Repeated ids:** instances with the same `signature` are merged into one. Their `toolCallsLost` are added up, and the first one's evidence and hint are kept.
   - **Clean-up:**
     - `evidence` and `fixHint` are cut to 200 characters on one line.
     - `toolCallsLost` below 0 becomes 0.
     - An instance with an invalid `signature` (not `^[a-z][a-z0-9-]{1,59}$`) or an invalid `fixLocation` is dropped and logged.
   - **The score:**

     | Instances | `toolCallsLost` added up | `score` | `passed` |
     |---|---|---|---|
     | none | — | 1.0 | true |
     | some | 0–9 | 0.6 | false |
     | some | 10 or more | 0.2 | false |

     - It reproduces all 12 hand labels from the key's own counts.
     - On judge output it agrees with the hand label as often as the model's own label did, or more often (light 9 vs 8 of 12, mid 10 vs 10, heavy 10 vs 10).
     - The pass mark stays the rubric's 0.8.
   - **Cost of being wrong:** a hard block that costs under 10 calls scores 0.6, not 0.2. It still fails, and the roadmap makes the instance, not the run score, the unit that matters.
5. **The heavy tier, on antigravity, never on Claude.**
   - **Why heavy:** it is the cheapest `outside-voice` tier that met the bar (see the calibration table).
   - **The provider:** a constant `antigravity` in `lib/score.ts`, passed as `OUTSIDE_VOICE_PROVIDER` on every call, so editing `outside-voice.conf` cannot move grading. The runner throws before spawning anything if the provider is ever `claude`. Changing the provider is a reviewed one-line PR.
   - **The call:** `outside-voice --tier heavy --schema schemas/score-env-friction.json -o <file> -`, read-only, with the prompt on stdin.
   - **Where it runs:** in a new empty temporary folder, deleted afterwards. So the judge reads no repo files, and phase 1 does not count its row in outside-voice's log as one of the PR's outside-model calls (it counts only rows whose `dir` is a PR worktree).
   - **`grader`:** `<provider>/<model>` from the outside-voice log row whose `dir` is that folder, for example `antigravity/gemini-4-neon-high`. With no such row it is `antigravity/heavy`.
   - **Overrides:** `--tier` is for manual use only.
6. **Stored: a `pr_score` artifact and `$FACTORY_HOME/scores.jsonl`, with exactly the roadmap's fields** (ModelChanges.md).
   - **`scorer`:** always `env_friction`.
   - **`scorerVersion`:** `"1"` for this design.
   - **`score`, `passed`, `grader` and `instances`:** as decisions 4 and 5 say.
   - **`scores.jsonl` adds only `repo`, `design` and `pr`,** to say which PR a line is about (decision 13). A `pr_score` needs no join keys: its event already carries them.
7. **Idempotence: `scores.jsonl` is the ledger.**
   - **The key:** `(scorer, scorerVersion, repo in lower case, design, pr)`.
   - **Skipping:** a PR with a line for the current version is never graded again.
   - **Order of writes:** the line is written first, then the `pr scored` event. A crash between the two loses Marge's copy of one score, never pays for a second grading, and never sends a score twice.
   - **Who sends it:** the watcher's sync sends the event and its artifact as it sends any other.
8. **Versions and `--replay`.**
   - **Production versions are whole numbers** (`^\d+$`), held in `SCORER_VERSION` in `lib/score.ts`.
     - A test pins the SHA-256 of `prompts/score-env-friction.md` together with `schemas/score-env-friction.json` to that version.
     - So a rubric edit that does not bump the version fails `npm test`.
     - The compactor's clip sizes are pinned in the same test.
   - **`factory score --replay --version <v>`:**
     - It grades the same eligible PRs, newest first, under the same guards and `--limit`, with the prompt in the checkout it runs from.
     - It writes `scores.jsonl` lines only, never an event or artifact, so Marge never sees a draft rubric.
     - `<v>` must match `^[a-z0-9][a-z0-9._-]{0,31}$` and must not be a whole number (`2-rc1`), so a draft can never take a production version's id and stop that version's nightly run from sending its scores.
   - **Promoting a draft:** bump `SCORER_VERSION` to the next whole number by PR. The nightly job then grades every PR again under it, 10 a night, and its scores reach Marge.
   - **Reading a version:** `factory digest --version <v>` reads one version and never mixes two.
9. **A score reaches Marge as a `pr scored` event carrying a `pr_score` artifact.** The sync contract's shape is unchanged (ApiContract.md).
   - **The event's fields:**
     - `repo`, `design` and `pr` are the PR's.
     - `runId` is that of the PR's latest `pr merged` or `pr closed` event. It is resolved the way `lib/sync.ts` resolves lines written before runs had ids, so it matches what Marge already holds.
     - `at` is when the score was recorded.
   - **The artifact's kind:** `readArtifact` in `lib/sync.ts` maps `pr scored` to `pr_score`.
   - **The snapshot ignores it:** `lib/snapshot.ts` leaves `pr scored` out of a run's events before working out its stage and its `lastEventAt`. A PR 1 scored while PR 2 is still building would otherwise reset PR 2's quiet timer and hide `no_progress`. A finished design's entry reads only its `design finished` event, so it is unaffected.
   - **What Marge shows until phase 3:** one more line in that run's event history. No new build.
10. **The nightly job is `com.playola.factory-score`: `factory score` at 02:00 local time, every day.**
    - **Before each PR:** if any `$FACTORY_HOME/worktrees/*/build.pid` is held by a live process (`lockHeld`), it logs `a build is running; stopping` and exits 0.
    - **During each call:**
      - It checks the same locks every 5 seconds.
      - When a build starts, it kills the outside-voice process group, deletes the scratch folder, writes nothing for that PR, and exits 0.
      - A call has 10 minutes before it is killed and counted as failed.
    - **Usage limits:** no agy usage-limit error has ever been seen, so none is matched by text.
      - Any failed call skips that PR and logs why.
      - Two failures in a row stop the night with exit 1.
      - An unrecognised limit therefore costs at most 2 calls, and one PR that always fails cannot block the PRs behind it, which newest-first order would otherwise do every night.
      - This is as close to "stops at once" (roadmap decision 2) as an error that cannot be told apart allows.
    - **Limit:** at most `--limit` PRs per run, 10 by default.
    - **What it logs and exits with:** one line per PR to stdout: graded, skipped and why, or failed and why. The plist sends it to `$FACTORY_HOME/score.log`. The command exits 0 when it finishes or yields.
    - **What it loads:** `deploy/run-score.sh` sources only `$FACTORY_HOME/env`, for `PATH`. It needs no token and never reads `secrets.env`.
11. **`factory digest [--days N] [--version V] [--config PATH]` prints a plain-text digest. It stays a command until phase 3.**
    - **Window:** PRs whose first `pr started` falls in the last `N` UTC days, 30 by default, the same rule as phase 1's window.
    - **Version:** `scores.jsonl` lines of scorer `env_friction` at `--version`, which defaults to `SCORER_VERSION`.
    - **Sections:**
      1. **Summary:**
         - The window, and the PRs in it (`n`).
         - Scored coverage: "Scored X of Y finished PRs", where Y is the PRs eligible under decision 1.
         - Judge results: passed X of N scored, with how many scored 1.0, 0.6 and 0.2.
         - Phase 1's incidents table, unchanged.
      2. **Known friction:** every id in `known-signatures.json`, ranked by `toolCallsLost` added up over the window, then by PRs, then by id. Each row shows the tool calls lost, the judge's PRs and designs, phase 1's regex PRs and designs, `fixLocation` and `fix`.
      3. **Candidate signatures to promote:** every judge `signature` not in `known-signatures.json`, ranked the same way.
         - Each shows the tool calls lost, PRs, designs and the most common `fixLocation` (ties go to `factory`, then `host`, then `repo`).
         - It shows the `fixHint` of its costliest instance, and up to 2 verbatim evidence lines, each with `(repo design PR n)`, so a person can write the pattern from the digest alone.
         - A candidate seen in 2 or more designs is marked `[2+ designs]`, the roadmap's qualifying bar (decision 5).
    - **Why ranking by tool calls lost is safe:** PRs and designs are printed beside the cost, so one 50-call fluke is visibly one PR.
    - **Why it is not posted weekly:**
      - Phase 1's weekly post is not installed, and Marge cannot show it until phase 3.
      - The owner decided Marge work follows once the command proves useful.
      - A second weekly comment stream would duplicate what phase 3 replaces.
    - **Promoting a candidate:** a person adds an entry with a `pattern` to `known-signatures.json` by PR. From the next run of `factory metrics` it counts by regex, and the judge is told about it.
12. **Installing either job is the owner's call.** PR 2 lets `deploy/install-launchd.sh` and `uninstall-launchd.sh` take job labels as arguments, so one job can be installed or removed without touching the others. With no arguments they behave as today.
    - **The owner's command to install the judge:**

      ```bash
      FACTORY_HOME="$HOME/factory" ~/factory/repo/deploy/install-launchd.sh com.playola.factory-score
      ```

    - **What it leaves alone:** the watcher, and the metrics job, which stays uninstalled until marge-web's page ships.
13. **`scores.jsonl`'s `repo`, `design` and `pr`.** The roadmap's table names only the score's fields, and a flat file needs a key to say which PR a line is about. They are the same three values every event already carries, and no other key (`at`, `runId`, an id) is stored. Owner decision, 2026-12-29: store them.

## Done when

- [ ] `npm test` passes with no model call, covering the compactor on a fixture trace, the dropped non-verbatim instance, the score table, the refused `claude` provider, the yield on a live `build.pid`, the two-failure stop, the snapshot ignoring `pr scored`, and the prompt-and-schema hash pinned to `SCORER_VERSION`.
- [ ] On the factory Mac, `factory score --limit 1` grades the newest finished PR not yet scored. It appends one line to `$FACTORY_HOME/scores.jsonl` with `scorer`, `scorerVersion` `"1"`, `score`, `passed`, `grader`, `instances`, `repo`, `design` and `pr`, and nothing else. It also appends one `pr scored` event carrying that PR's existing `runId` to `events.jsonl`.
- [ ] That call's line in `~/.local/state/outside-voice/runs.jsonl` has `provider` `antigravity`, and its `dir` is a temporary folder, not a worktree.
- [ ] Running `factory score --limit 1` again grades the next PR, not the same one.
- [ ] `factory score --replay --version 1-rc1 --limit 1` appends one `scores.jsonl` line at version `1-rc1`, and adds nothing to `events.jsonl` or `artifacts/`. `--replay --version 2` exits 1 with a message that a replay version must not be a whole number.
- [ ] With a live process's pid written to a repo's `worktrees/*/build.pid`, `factory score` exits 0 without calling outside-voice, and writing the pid during a call kills the call within about 5 seconds, writes nothing and exits 0.
- [ ] After the watcher's next sync, the `pr_score` artifact has left `$FACTORY_HOME/artifacts/`, `watch.log` shows no sync error, and Marge lists no new build.
- [ ] `factory digest --days 30` prints the scored coverage, the judge's pass counts, phase 1's incidents, the known-friction ranking and the candidate signatures, each candidate with verbatim evidence and its PR. `--version 1-rc1` reads only that version's lines.
- [ ] Running the shipped prompt on the 12 answer-key traces, as in "How calibration ran", recalls at least 36 of the 42 key instances, with fewer than 10% of its instances caused by the agent's own code.
- [ ] `FACTORY_HOME="$HOME/factory" deploy/install-launchd.sh com.playola.factory-score` loads only that job: `launchctl list` shows `com.playola.factory-watch` with its pid unchanged and no `com.playola.factory-metrics`, and after its first night `score.log` lists at most 10 PRs.
