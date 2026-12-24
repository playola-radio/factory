# 002 — Run metrics

**Who uses it:** the owner, from a terminal on the factory Mac. Today that is one person, one Mac, six watched repos.

**Intent:** one command shows what went wrong across every PR the factory has built. That covers operational incidents and the environment friction agents quietly work around. It also shows how much agent time each merged PR cost, so fixes are chosen and checked on evidence.
It reads only what the factory already keeps, with no model call. The only new stored data is a `git push failed` event and the weekly report.
Every Monday the factory posts last week's report, so the owner doesn't have to remember to run it.

This is phase 1 of [`docs/run-scoring-roadmap.md`](../../../docs/run-scoring-roadmap.md), which has the measurements behind every choice here.

**Out of scope:**
- The LLM friction judge and the weekly digest (phase 2).
- Marge's page for the weekly reports: its own design in marge-web (decision 11).
- Anything else in Marge, including a `pr_usage` artifact (phase 3).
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
   - **Where patterns apply:** only the output of the agent's own shell commands (`Bash` results) in Claude step traces. Agents read documents that quote errors they never hit, and the design folder and the signature list quote every pattern, so these are skipped:
     - results of `Read`, `Grep` and the other tools;
     - Bash commands that name `factory/ready/`, `factory/done/`, `known-signatures.json` or `docs/run-scoring-roadmap.md`;
     - prompts, and the agent's own text.
   - **How patterns are written:** each quotes the real error line (`Error: listen EINVAL`, not just `EINVAL`), so a doc describing the problem in other words doesn't match.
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
9. **Each PR gets a verdict: clean or not clean.** It is computed when the command runs and never stored.
   - **Clean:** the PR had no incident of its own and hit no known signature.
   - **Not clean:** anything else, with the incidents and signature ids that made it so.
   - **Who counts:** only PRs with Claude traces, since friction cannot be checked without them.
   - **Design-level events:** a disk refusal or an abandoned design names no PR, so it stays in the incidents list and does not mark a PR.
   - **Output:** the report prints the clean rate ("Clean runs: X of N (Y%)"), which should rise as fixes land, and lists every PR that is not clean with its reasons, newest first.
   - **Why it is not an efficiency score:** efficiency stays out of the verdict (decision 6).
10. **Read-only, except when publishing.** `factory metrics` writes nothing and needs no lock or token, so it can run while builds run. Only `--publish` writes, and only as decision 11 says.
11. **A weekly report reaches the owner, and Marge keeps every one** (owner decision, 2026-12-24: a Marge page plus a GitHub ping).
    - **When:** a launchd job (`com.playola.factory-metrics`) runs `factory metrics --publish` every Monday at 08:00 local time.
    - **Window:** the 7 UTC days ending yesterday.
    - **GitHub ping:** the bot comments on the factory repo's open issue labelled `factory-weekly-metrics`, titled "Weekly run metrics". It creates the issue and the label the first time.
      - The comment opens with one line: the window, the clean-run rate, PRs merged, and the three signatures with the most PRs.
      - The full report follows, folded.
      - GitHub emails the owner about each comment, which is the reminder. Marge cannot notify anyone today.
    - **Marge:** the same report is recorded as a `metrics report` event carrying a `metrics_report` artifact (`since`, `until`, `text`), which the watcher syncs like any other event. Marge stores it today with no change.
    - **The event's fields:** it names the factory repo as `repo`, `weekly-metrics` as `design`, and a `runId` derived from the window, since every event needs all three.
    - **Each week only once:** publishing a window already recorded does nothing. The comment is posted before the event is recorded, so a failed comment is retried on the next run instead of being skipped.
    - **Order:** a separate marge-web design adds the page for these reports and keeps `metrics report` events out of its build history. Otherwise each report would show as a finished run. The launchd job is installed by hand (`deploy/install-launchd.sh`) only after that page has shipped.

## Done when

- [ ] On the factory Mac, `factory metrics --since 2026-11-22 --until 2026-12-23` reports 50 PRs across 23 designs, 49 of them merged, matching `events.jsonl`.
- [ ] In that report, the marge-web 005 crash loop appears once under "PR started more than once", and once under "outside-model call failed" (not 54 times).
- [ ] In that report, the known-friction section shows `zsh-unquoted-glob` in 22 or more designs, `long-tmpdir-socket` in 7 or more, and `playwright-cli-missing` in 8 or more, each with its fix location and fix.
- [ ] The report prints "Clean runs: X of N (Y%)", where N counts the PRs in the window that have Claude traces. It also lists each PR that is not clean, with the incidents and signature ids that made it so.
- [ ] `factory metrics` with no dates covers the last 30 days and prints the window it used.
- [ ] Each section names how many PRs it counted, and the cost section shows Claude and outside-model agent-hours per merged PR, API-equivalent dollars per merged PR and merged PRs per $1,000, with the dollars labelled as API-equivalent.
- [ ] A `known-signatures.json` entry with a bad regular expression or an unknown `fixLocation` makes `factory metrics` exit 1 with a message naming that entry.
- [ ] After `deploy/install-launchd.sh` installs the metrics job, the factory repo's "Weekly run metrics" issue gains a comment as the bot each Monday morning. It opens with the window, clean-run rate, PRs merged and top three signatures, with the full report folded below, and GitHub emails the owner about it.
- [ ] The same report reaches the report server as a `metrics report` event with a `metrics_report` artifact holding `since`, `until` and the report's text.
- [ ] Running `factory metrics --publish` twice for the same week posts one comment and records one event.
- [ ] When GitHub rejects a push during a build, `events.jsonl` gains a `git push failed` event for that design and PR, and the next push to the report server carries it.
