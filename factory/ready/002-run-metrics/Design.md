# 002 — Run metrics

**Who uses it:** the owner, from a terminal on the factory Mac. Today that is one person, one Mac, six watched repos.

**Intent:** one command shows what went wrong across every PR the factory has built. That covers operational incidents and the environment friction agents quietly work around. It also shows how much agent time each merged PR cost, so fixes are chosen and checked on evidence.
It reads only what the factory already keeps, with no model call and no new stored field except a `git push failed` event.

This is phase 1 of [`docs/run-scoring-roadmap.md`](../../../docs/run-scoring-roadmap.md), which has the measurements behind every choice here.

**Out of scope:**
- The LLM friction judge and the weekly digest (phase 2).
- Anything in Marge, including a `pr_usage` artifact (phase 3).
- Opening PRs automatically (phase 4).
- Replaying builds.
- Machine-readable output.
- GitHub data (Greptile scores, owner comments).
- Changing the trace layout or outside-voice's log.
- Fixing the friction it finds (done by hand once it ships).

**Sizes:**
- **History:** about 50 PRs and 25 designs so far, growing by about 55 PRs a month.
- **Traces:** about 400 step traces, 600 MB in all, each up to 84 MB.
- **Outside-voice log:** a few hundred rows.
- **Known signatures:** at most a few dozen.
- **Speed:** one run reads everything, so it must finish in under a minute on today's history.

## Screens

None: `factory metrics` is a command-line report, and no screen changes.

## Decisions

1. **The unit is a PR of a design** (repo, design, plan position), not a `runId`.
   - Traces are kept per design, and the 3 designs that were abandoned and claimed again mix their attempts in one folder.
   - Counting by design PR needs no layout change, and still shows retries ("started more than once").
2. **A PR belongs to a window by when it first started.** `--since` and `--until` (UTC dates, inclusive) select PRs whose first `pr started` falls inside. With neither, the window is the last 30 days. `--since` alone runs to today, and `--until` alone covers the 30 days ending that day.
   - A fix's effect is read by running the command once with `--until` the day before it merged, and once with `--since` the day it merged.
   - Each section always shows how many PRs it counted (`n`).
3. **Incidents come from events and outside-voice's log only.** Each is counted once per distinct PR, or per design for events that name no PR, however many times it repeated: a crash loop counts once.
   - **From events:** disk refusal (`build refused for space`), push rejected (`git push failed`), gate did not run / stopped at the round limit / fix failed, PR needs attention, PR started more than once, design abandoned.
   - **From outside-voice's log:** outside-model call failed, joined on the row's `dir`, which is the PR's worktree `<owner>__<name>/factory__<design>__pr-<n>`.
4. **Known friction lives in `known-signatures.json` at the factory repo's root.**
   - **Entry fields:**
     - `id` (kebab-case, unique)
     - `pattern` (a JavaScript regular expression)
     - `fixLocation` (`host`, `repo` or `factory`)
     - `fix` (one line)
   - **Where patterns apply:** tool results in Claude step traces only. Prompts, the agent's own text, and files it reads into a prompt are skipped, and the patterns quote the real error (`Error: listen EINVAL`, not just `EINVAL`), because agents often read docs that mention an error without hitting it.
   - **Who can change it:** it is part of the factory, never of a target repo, so a repo cannot soften how its own runs are read.
   - **Seeds:** the eight signatures the hand-scoring found (roadmap, "What the data says").
   - **Invalid file:** the command stops and names the bad entry.
5. **A trace folder is found from `watch.json`.** A repo's traces sit under its clone's folder name (`<basename>-<design>-build`), not its GitHub name. The repos in `watch.json` give that mapping, and a repo no longer watched falls back to its GitHub name.
6. **Efficiency is reported, never judged.**
   - **Per PR:** median and p90 of Claude minutes, Claude turns, API-equivalent dollars, outside-model minutes and calls, gate rounds, and gate findings fixed and declined (from the fixer's answers).
   - **Cost:** per merged PR, Claude agent-hours and outside agent-hours (compute), and API-equivalent dollars (inference) with merged PRs per $1,000 of it. Totals cover every PR in the window, merged or not, so failed work counts against what shipped.
   - **Who counts:** a PR counts in a figure only when it has that data (Claude traces, outside-voice rows, a gate round), so missing history adds no false zeros. A figure with nothing to count prints `—`.
   - **No thresholds:** nothing passes or fails, because a target on gate rounds or findings would reward a quieter gate.
7. **Dollars are labelled as API-equivalent everywhere.** We pay flat-rate subscriptions. `total_cost_usd` measures how much plan a run used, not money spent, and the report says so beside the figure.
8. **`git push failed` is an event type with no new fields** (owner decision, 2026-12-24).
   - Recorded whenever a push to GitHub fails during a build: opening a PR, a review fix, or moving the design to done. It names the design, the run and, when known, the PR.
   - The error text stays in `watch.log`.
   - The snapshot ignores the event when working out a build's stage, as it ignores `pr needs attention`.
   - The report server stores it unchanged.
9. **Read-only.** `factory metrics` writes nothing and needs no lock or token, so it can run while builds run.

## Done when

- [ ] On the factory Mac, `factory metrics --since 2026-11-22 --until 2026-12-23` reports 50 PRs across 23 designs, 49 of them merged, matching `events.jsonl`.
- [ ] In that report, the marge-web 005 crash loop appears once under "PR started more than once", and once under "outside-model call failed" (not 54 times).
- [ ] In that report, the known-friction section shows `zsh-unquoted-glob` in 22 or more designs, `long-tmpdir-socket` in 7 or more, and `playwright-cli-missing` in 8 or more, each with its fix location and fix.
- [ ] `factory metrics` with no dates covers the last 30 days and prints the window it used.
- [ ] Each section names how many PRs it counted, and the cost section shows Claude and outside-model agent-hours per merged PR, API-equivalent dollars per merged PR and merged PRs per $1,000, with the dollars labelled as API-equivalent.
- [ ] A `known-signatures.json` entry with a bad regular expression or an unknown `fixLocation` makes `factory metrics` exit 1 with a message naming that entry.
- [ ] When GitHub rejects a push during a build, `events.jsonl` gains a `git push failed` event for that design and PR, and the next push to the report server carries it.
