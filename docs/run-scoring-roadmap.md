# Run scoring and self-improvement: roadmap

How the factory learns which of its runs went badly and why, and then gets better on evidence.
Written 2026-12-24 from the code and the data on the factory Mac.
The outside model (`outside-voice --tier heavy`) drove the architecture over three rounds, and Claude facilitated and challenged it.
Every number below was measured.

The idea comes from Warp Factories (rubric scorers, a scheduled self-improvement agent, cost metrics, a replay benchmark).
We take the ideas, not their spec format, and everything stays on flat-rate subscriptions.

## What we have today

### What a run leaves on disk

| Where | What it holds | Kept |
|---|---|---|
| `$FACTORY_HOME/events.jsonl` | One line per lifecycle event (`id`, `runId`, `at`, `repo`, `design`, `pr`, `type`). 799 events since 2026-11-22. | Forever |
| `$FACTORY_HOME/runs/<clone basename>-<design>-build/traces/<step>.jsonl` | Claude steps (`implement-pr-N`, `gate-pr-N-round-R-fix`, `review-pr-N-round-R`): the full stream-json, so every tool call and result, plus a final `result` event with `duration_ms`, `num_turns`, token usage, the model, `total_cost_usd` (an API-equivalent figure; we pay flat rate) and `structured_output` (the step's answer, including the gate fixer's fixed/declined dispositions). | Forever (about 600 MB today) |
| same folder, `<step>.last-message.json` | Outside-model steps (`…-break-it`, `…-excess`): only the final findings. Their `.jsonl` is empty. A rerun overwrites the file. | Forever |
| same folder, `<step>.prompt.md`, `<step>.2.prompt.md`, … | The exact prompt of every attempt. | Forever |
| `~/.local/state/outside-voice/runs.jsonl` | One row per outside-model call: `at`, `provider`, `model`, `tier`, `dir` (the PR's worktree, so it joins to a design and PR), `seconds`, `ok`, `error`, token usage. 225 rows since 2026-11-28. No step name. | Forever |
| `$FACTORY_HOME/builds/…/pr-N.json` and `artifacts/` | The PR report (implementation, gate rounds with every finding and disposition, review rounds). Deleted locally once the design finishes and the report server has the copy. | Until synced |
| Marge (`factory_artifacts`, events) | Every event and every `pr_report` ever synced. Stores any artifact `kind` and event `type` generically. | Forever |
| GitHub | PR comments, reviews, Greptile's "Confidence Score", who merged. | Forever |

Two gaps: the trace folder is per design, not per `runId`, so the 3 designs that were abandoned and claimed again mix their attempts in one file. And a rejected `git push` shows only in `watch.log`.

### What the data says

The "about 210 runs" estimate counted outside-model calls. There are 25 real design runs and 55 factory PRs (2026-11-22 to 2026-12-23).

- **Outcomes don't vary.** All 55 PRs merged. The owner requested changes on none and commented on 8. Greptile scored every one 4 or 5. A rubric graded on outcomes would pass almost everything.
- **Gate output barely varies either.** Break-it P0/P1 findings are rare (about 10 in all). The excess audit averages about 7 findings per PR. The fixer fixed 564 findings and declined 34.
- **Cost:** per PR, the API-equivalent cost has a median of about $8 (range $1–$46). Implementing takes a median of about 20 minutes (up to 167) and 18–534 turns.
- **The failures were loops caused by operations and the environment, not bad PRs:**
  - The marge-web 005 crash loop: 91 `pr started` events in 2 days. It caused 54 of the 56 failed outside-model calls (25% of all outside calls).
  - 41 `build refused for space` events.
  - 24 push rejections (the gh token lacked `workflow` scope).
  - Known hangs that were fixed by hand: the missing destructive-guard hook, the gate round limit, `gate fix failed`, a stuck check, and no audio input.
- **Environment friction is everywhere, and it is silent.** Only 185 of 8,453 tool results are errors. Agents work around missing tools inside results that succeed.
  We hand-scored 12 implementer transcripts against an "environment friction" rubric:
  - **Scores:** 1 clean, 4 minor, 7 major.
  - **What it cost:** stale demo data took about 40 tool calls, Playwright and ffmpeg version mismatches about 20, and Simulator microphone permission about 55 (blocking a recording twice).
  - **How far it spreads:** across all retained traces, an unquoted grep glob under zsh fails in 23 of 24 designs. The long `TMPDIR` breaks tsx sockets (`listen EINVAL`) in 7. `playwright-cli` is missing in 8 of the 13 playola designs and `timeout` is missing in 6. Simulator.app and Xcode's macro-validation errors hit both iOS designs.

This is Warp's lesson in our own data: environment problems look like agent problems, and here they are most of what goes wrong.

### What we can score now, and what needs new capture

| Signal | Source today | New capture? |
|---|---|---|
| Operational incidents (disk refusal, gate did not run / round limit / fix failed, PR retried, design abandoned, outside-model errors) | `events.jsonl`, outside-voice `runs.jsonl` | No |
| Push rejected | `watch.log` only | Yes: a `git push failed` event, with no new fields |
| Known environment friction | Regex over tool results in the retained traces | No |
| New environment friction (no regex yet) | Needs a judgment over the transcript | Yes: an LLM judge, whose verdicts are stored |
| Claude minutes, turns, notional $ | Trace `result` events | No (only Marge can't read them; see Phase 3) |
| Outside-model minutes, calls, errors | outside-voice `runs.jsonl` | No (same) |
| Gate rounds, findings, fixed/declined | Trace files; Marge's `pr_report`s | No |
| Greptile score, owner comments | GitHub | No |

## Decisions

Each question from the brief, with the recommendation we took.

1. **Where scorer definitions live: in this repo only.**
   Every failure we found spans repos, or belongs to the host or the factory.
   A target repo must not be able to soften how its own runs are graded.
   Definitions are plain files, not a rubric schema: a `known-signatures.json` and, later, one judge prompt in `prompts/`.
2. **When scoring runs, and which model grades.**
   - Phase 1 is computed at read time when `factory metrics` runs, with no model at all.
   - The Phase 2 LLM judge runs as a nightly batch on the outside model (Google AI Ultra via `outside-voice`), never on Claude Max.
   - The batch checks before every PR that no build is running, stops the moment one starts or a usage limit is hit, and grades at most 10 PRs a night.
   - The tier is whichever is cheapest while still recovering at least 85% of the hand-scored friction instances, with fewer than 10% false positives on failures the agent's own code caused.
   - The judge pins its provider, so switching `outside-voice.conf` to `claude` can never put grading on Claude Max.
3. **Where scores are stored.**
   - Phase 1 stores nothing new except one event type.
   - Phase 2 adds a `pr_score` artifact (and `$FACTORY_HOME/scores.jsonl`, because grading costs quota to repeat).
   - Phase 3 adds a `pr_usage` artifact with the six numbers only the Mac can see.
   - `/v1/factory/sync` needs no shape change: new event types and artifact kinds already pass the contract and Marge's validator.
   - Marge-side work is all in Phase 3 (see the inventory below).
4. **The first scorers.** The run-level pass rate is saturated (1 of 12 runs passed at 0.8), so the friction instance is the unit that matters, not the run's score.
   - **Operational incidents** (deterministic): grouped by signature and counted once per distinct PR, so one crash loop counts once, not 54 times.
   - **Known environment friction** (deterministic): regex signatures over tool results, seeded with what the hand-scoring found.
   - **`env_friction` discovery judge** (LLM, Phase 2): reads the whole compacted run. It is given the known list, so it uses an existing id where one fits and proposes a new one only for new friction. A person promotes a confirmed new signature into `known-signatures.json` by PR.
   - **Not built:**
     - A test-quality or PR-quality scorer: nothing could show it discriminates, since every PR merged with Greptile 4–5.
     - An efficiency scorer: its inputs are the gate's outputs, so rewarding "fewer findings" rewards a quieter gate.
     - Efficiency numbers are reported, never pass/fail, and never trigger a change.
   - The keyword pre-filter was dropped: in the hand-scoring it surfaced only about 4 of every 13–19 instances and missed every expensive one.
5. **How the self-improvement agent avoids noise** (Phase 4, gated):
   - **What counts:** distinct (repo, PR) per signature, never raw events. A signature qualifies once it shows up in at least 2 distinct designs within 30 days.
   - **Why not Warp's threshold:** their "10 failures" fits a much higher volume. Here one loop would pass 10 in hours, and real cross-PR friction would take months to reach it.
   - **Rate limits:** at most 1 open PR per repo and 2 proposals a week.
   - **De-duplication via GitHub:** PRs carry a `factory-self-improve` label and a hidden key.
     - If a PR is open for that key, it skips.
     - If one was closed without merging, the key stays quiet for 90 days.
     - After a fix merges, only runs started after the merge count.
   - **What it may change:** a hard path allowlist checked in code before any push.
     - In a target repo: `CLAUDE.md`, `AGENTS.md`, `factory/DEMO.md`.
     - In the factory: additive checks in `lib/requirements.ts`.
     - Host fixes (brew, gh auth, disk) become an issue with the exact command, never a command it runs itself.
     - It can never touch gate prompts or code, scorer files, auto-merge or risk rules, `claude/settings.json`, or itself.
   - **No gate weakening:**
     - It never triggers on efficiency numbers.
     - Its PRs are never auto-merged.
     - An outside-model check asks whether the diff weakens any review, test or evidence requirement.
     - The decline ratio and the P0/P1 rate are watched as guardrails.
6. **How we know a change helped.**
   - **Fixes for a regex signature:** compare the share of runs that hit it before and after the fix merged, with `n` shown. Done once it is 0 over the next 5–10 PRs in scope (about two weeks).
   - **Changes to efficiency or prompts:** compare the median and p90 over the 20 PRs before with the next 15–20 after (at least 10, waiting no longer than 30 days), with no guardrail regression.
   - We never claim statistical significance: a 15-point lift in a pass rate needs about 200 PRs (four months).
   - Within one repo, there is at least 10 PRs or 14 days between changes aimed at the same signal.
7. **Benchmark or replay harness: out of scope.**
   - Replaying builds costs Claude Max quota and hours of Mac time.
   - None of the failures we found needed it.
   - The cheap part is kept: re-running scorers over the retained traces (`--replay`) to check a new rubric version before it is switched on.

What we deliberately don't copy:
- **Sampling:** we score every run.
- **The 10-failure threshold:** see above.
- **Billed compute cost:** compute is the Mac, so we report agent-hours.
- **Warp's spec format.**
- **Hosted inference.**

## Phases

Each phase is useful on its own, and we can stop after any of them.

### Phase 1: `factory metrics`. Design: `factory/ready/002-run-metrics`

- **Goal:** one command shows what went wrong across every retained run, and how much each merged PR cost in agent time. It needs no model and no new stored fields, except the push event.
- **Delivers:**
  - Operational incidents and known friction signatures, each counted by distinct PR and design, with where the fix belongs and what it is.
  - A clean-run rate: each PR is clean or not clean (no incident and no known friction), computed when the command runs and never stored, with the reasons listed for each PR that is not clean.
  - Report-only efficiency: medians and p90s with `n`.
  - Cost per merged PR: Claude and outside-model agent-hours (compute), API-equivalent dollars (inference, a quota-burn proxy only), and merged PRs per $1K of it.
  - `--since` and `--until`, so before-and-after is just two runs of the command.
  - A `git push failed` event.
  - A weekly report, so nobody has to remember to run it. Every Monday a launchd job comments the past week's report on the factory repo's "Weekly run metrics" issue, and GitHub emails the owner. It also syncs the report to Marge as a `metrics_report` artifact, so every week's report is kept in one place.
- **Success:**
  - It reproduces today's numbers: 55 PRs, the marge-web 005 loop counted once, and the signature counts above.
  - The first fixes it points at (the zsh glob, `TMPDIR`, Playwright on the host) visibly drop to 0 on later runs.
- **PRs:**
  - `playola-radio/factory`, base `main`: the command and the push event (medium), then the weekly publish and its launchd job (small).
  - `playola-radio/marge-web`, its own design: a page listing the weekly reports, which also keeps `metrics report` events out of the build history (small).
- **Depends on:** nothing. Install the weekly job only after the marge-web page ships; otherwise each report would show in Marge as a finished run.
- **Fix right after it ships (by hand, not part of the plan):** the seeded signatures. Most are a host install, one factory setting or one line in a repo's `CLAUDE.md`. Clearing them also makes Phase 2's findings easier to read.

### Phase 2: the `env_friction` discovery judge and a weekly digest. Design: `factory/ready/003-friction-judge-and-digest`

- **Goal:** find friction no regex knows yet. Each instance gets verbatim evidence, the tool calls it cost and where the fix belongs, and the weekly digest ranks them.
- **Delivers:**
  - A trace compactor: every tool call's command, exit status and the head and tail of its result, about 75–100 KB for 250 calls.
  - The judge prompt in `prompts/`.
  - `factory score` with `--replay`.
  - A nightly launchd job.
  - The `pr_score` artifact and `scores.jsonl`.
  - `factory digest --days 30`, which combines Phase 1's counts with the judge's instances and lists new candidate signatures to promote.
- **Success:**
  - On the 12 hand-scored runs it recovers at least 85% of the instances, with fewer than 10% false positives.
  - It uses 0 Claude Max tokens.
  - It yields when a build starts.
- **PRs:**
  - `factory` (medium): the compactor, the judge, `factory score` and `pr_score`.
  - `factory` (small): the digest and the launchd job.
- **Depends on:** Phase 1.

### Phase 3: health in Marge

- **Goal:** see incidents, friction rankings, the coarse pass-rate trend and efficiency without logging in to the Mac.
- **Delivers:**
  - **Factory:** a `pr_usage` artifact sent at each PR's terminal event, and a one-time backfill from the traces.
  - **Marge:** an index on `factory_artifacts (kind, at)`, a health endpoint, a health page, and a small usage and friction pill on each PR.
  - `env_friction`'s label and threshold are hard-coded in Marge until there is a second judge, so there is no `catalog.scorers` yet.
- **Success:**
  - Marge shows the 30-day view with `n` and drill-down to the evidence.
  - Queries take under a second.
- **PRs:**
  - `factory` (small): `pr_usage` and the backfill.
  - `marge-web` (medium): the backend.
  - `marge-web` (medium): the frontend.
  - Each uses that repo's own base branch, checked when its design is written.
- **Depends on:** Phase 2.

### Phase 4 (gated): a digest-to-PR helper

- **Entry gate:** 60 days of digests show recurring fixes to repo docs going unfixed by hand (3 or more a month). Until then, fixing them by hand from the digest is cheaper than an agent.
- **Scope:** the noise rules and allowlist in decision 5.
  - The target signatures are environment friction and operational incidents only.
  - Verification is the deterministic before-and-after in decision 6.
- **PRs:** `factory`, two of medium size (a dry-run proposer and evaluator, then the opener with its guards). It runs in dry-run for 2–4 weeks before it opens anything.
- **Depends on:** Phase 2 and the entry gate.

## New stored fields

Each field below is tied to the requirement it serves. Anything that can be derived is not stored.

| Phase | Where | Field | Serves |
|---|---|---|---|
| 1 | `events.jsonl` | event type `git push failed` (no new fields) | Counting push rejections, which today exist only in `watch.log`. |
| 1 | `metrics report` event and `metrics_report` artifact | `since`, `until`, `text` | Every weekly report kept in Marge, in one place (owner decision). |
| 2 | `pr_score` artifact and `scores.jsonl` | `scorer`, `scorerVersion` | Which judge and rubric version gave the verdict, so a backfill under a new version does not mix with the old one. |
| 2 | | `score`, `passed` | The coarse run-level trend. |
| 2 | | `grader` | Which model graded, to catch drift. |
| 2 | | `instances[]`: `signature`, `evidence`, `toolCallsLost`, `fixLocation`, `fixHint` | The friction instance, ranked by what it cost and sent to the right place to fix it. |
| 2 | `scores.jsonl` only | `repo`, `design`, `pr` | Which PR a line scores: the ledger's key and the digest's join (owner decision, 2026-12-29). The artifact gets them from its event. |
| 3 | `pr_usage` artifact | `claudeDurationMs`, `claudeTurns`, `claudeApiEquivUsd`, `outsideDurationMs`, `outsideCalls`, `outsideErrors` | The Marge health view. Only these six live on the Mac alone; everything else Marge derives from events and `pr_report`s it already has. |

Left out on purpose:
- A per-PR metrics artifact (it would duplicate `pr_report`).
- `runId` or step fields in outside-voice's log (joining on worktree and time is enough).
- Per-`runId` trace folders (3 of 25 designs were affected; reports go by design and PR instead).
- `catalog.scorers`.
- Sampling rate.
- Billed compute cost.

## Owner decisions

Made on 2026-12-24, when asked before anything stored or any Marge work was decided:
- **Push rejections:** a `git push failed` event, type only, with no `details`.
- **Phase 2:** `pr_score` and a nightly launchd job are approved.
- **Phase 3:** the Marge work is approved, after the CLI digest proves useful.
- **Phase 1, later the same day:**
  - Each PR gets a clean-or-not verdict, computed when the command runs and never stored.
  - The report is published weekly to Marge, plus a GitHub issue comment as the reminder, since Marge cannot notify.
