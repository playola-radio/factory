# factory

Turns finished feature designs into reviewed pull requests.

You design a feature with the `design-feature` skill, which writes a folder under `factory/ready/` in the target
repo ending in an `ImplementationPlan.md`. The factory then builds that plan one PR at a time. Each PR is
implemented by one AI agent in a fresh worktree. The other vendor's agent tries to break it and audits it for
excess. The factory then opens the PR, answers the reviewers and merges once the owner approves.

Each PR is opened under its title from the plan. When the plan has more than one PR, the title ends with the PR's
place in the plan, e.g. `chore: fetch the changes (PR 2/5)`; a single-PR plan's title has no suffix.

> Still being made generic: the owner, bot account, review bot and default base branch are currently built in.
> They are moving into a settings file.

## Install

Needs Node 24+, `git`, the GitHub CLI (`gh`), the `claude` CLI, and `outside-voice` and the
`~/.claude/hooks/destructive-guard` hook (both installed from [ai-skills](https://github.com/playola-radio/ai-skills)). The reviewing agent runs on whichever provider
`~/.config/outside-voice.conf` names.

```bash
git clone https://github.com/playola-radio/factory.git
cd factory
./install.sh
```

This links `factory` into `~/.local/bin` and the skills under `skills/` into `~/.claude/skills` and
`~/.codex/skills`. `./uninstall.sh` removes those links.

## Use

```bash
factory status <repo-path>                     # which designs are ready to build
factory finalize <repo-path>                   # check and finish a design's implementation plan
factory build <repo-path> --base <branch>      # build the next design into PRs
factory abandon <repo-path>                    # give up the design in progress
factory metrics [--since <date>] [--until <date>]  # what went wrong across past runs, and what each merged PR cost
factory score [--limit <n>]                    # grade finished PRs for the friction their environment caused
factory digest [--days <n>]                    # rank that friction by the tool calls it cost, with new signatures to add
```

`factory build` needs `--base` unless a build is already in progress, which carries on with its own base. Run
`factory` with no arguments for the full usage. Tests: `npm test`.

## Repo settings

A repo can say who approves its pull requests, which review bot it uses, which skills its Claude runs may use and
when a low-risk PR may merge on its own in an optional `factory/config.json`:

```json
{
  "approver": "briankeane",
  "reviewBot": "greptile",
  "autoMerge": true,
  "riskFactors": [
    { "name": "billing", "paths": ["server/billing/**"], "note": "Changes how customers are charged." }
  ]
}
```

| Key | Value | When left out | Meaning |
|---|---|---|---|
| `approver` | a GitHub login, with no spaces | `"briankeane"` | The only account whose approval merges a PR. Its comments and review threads are the owner's: marked with 👀, always answered, and answered even after the merge. |
| `reviewBot` | `"greptile"` or `null` | `"greptile"` | The review bot: its failed checks are not counted, and it is asked to review again when a fix is pushed and either its score was below 4 out of 5 or auto-merge is on (so the new head gets a fresh verdict the auto-merge gate can trust). `null` means the repo has no review bot: every failed check counts and no bot is asked to review again. |
| `skills` | a list of skill names | `[]` | The skills in `~/.claude/skills` that the factory's Claude runs may use, such as the ones the repo's `CLAUDE.md` asks for. A build stops if one is not installed. |
| `autoMerge` | `true` or `false` | `true` | Whether a low-risk PR merges without the approver's approval (see below). |
| `riskFactors` | a list of `{ "name", "paths", "note" }`; `note` is optional | `[]` | Kinds of change never auto-merged (they still merge with the approver's approval). `paths` are globs (`**`, `*`, `?` only — braces, character classes, and leading/trailing slashes are rejected) matched against the PR's changed files; `note` explains the risk in plain language. Built-in universal factors apply to every repo on top of these: database migrations, CI/deploy configuration (`.github`, `.circleci`, Dockerfiles, `render.yaml`, `fly.toml`, `*.plist`, …), and the factory's own `factory/config.json`. |
| `afterPush` | anything | | Ignored. |

A PR is low-risk when its diff against the base branch touches none of the risk globs (migrations included by default). With `autoMerge` on, a low-risk PR merges without the approver's approval once the review bot scores it 4 or 5, its checks pass, it has no conflicts, and the approver has not engaged with it (approved, requested changes, or left any comment). A repo with `reviewBot: null` never auto-merges, since there is no score.

`factory build` reads the file from the base branch as GitHub has it, so a change takes effect once it is merged,
from the next time a build starts or resumes. A repo without the file gets all the defaults. Any other key or value is
an error: `factory status` lists it as a reason every design cannot be built, and `factory build` stops with the
same message before it claims a design.

### What a Claude run reads

Factory Claude runs read none of the owner's personal Claude setup: no `~/.claude/CLAUDE.md`, auto memory, plugins, MCP servers,
hooks or skills. They read the factory's prompt, the repo's own `CLAUDE.md` and project settings,
[`claude/settings.json`](claude/settings.json) (the `destructive-guard` hook, no co-author lines) and the repo's
`skills`. Each prompt sent is saved beside its trace as `~/.factory/runs/<run>/traces/<step>.prompt.md`.

### Evidence

A repo that records and publishes its own evidence (screenshots, videos) can hold an executable `factory/evidence`,
which the factory runs from the root of the PR's worktree:

- `factory/evidence stamp` prints text that changes whenever evidence is recorded again, or nothing when none is
  recorded, and exits 0.
- `factory/evidence publish <pr-number>` posts the recorded evidence to that PR and exits 0, or exits non-zero when it
  fails. It runs with `GH_TOKEN` set to the factory's bot account, and only when `stamp` printed something.

Without the script, a repo whose Makefile has a `ux-evidence-publish` target is stamped by `.qa-artifacts/*/result.json`
and published with `make ux-evidence-publish PR=<n>`. Either way the factory also posts what the implementer listed in
its scratch folder's `evidence.json`: the recordings of a PR that changes a screen, or, for a PR whose plan lists no
screenshots, its interface changes. A PR that changes no screen records no video; instead the implementer lists each
new, changed or removed endpoint with an example request, status and response copied from the PR's passing API tests,
and the factory posts them as "Interface changes", shortening long arrays and strings. Every PR the factory opens then
shows one of four outcomes:

- the published evidence;
- a comment that the PR changes no screen (its plan lists no screenshots) and no interface, so it has no evidence;
- a comment that the PR changes a screen but no evidence was recorded;
- an "Evidence publishing failed" comment with the end of the error. The build carries on. A command still running
  after 10 minutes is stopped and counts as failed.

A review round posts an outcome again only when the recorded evidence changed.

## When a build needs you

When the implementer needs something only you can supply (a file that exists only on your laptop, a value, a decision, an out-of-band setting), it finishes the rest and reports a blocker starting with `needs owner:`.
A demo env that cannot turn the feature on is handled the same way (see "Demo environment").
The factory also stops and asks you when another run on its own cannot get further:

- the review gate is stuck after its rounds with a `P0`/`P1` finding still open, or its fix pass stopped (a failing check, a finding left unsettled). Answer with how to go on: ship it as is (the open findings are accepted), a different approach to take, or what to focus on. The gate then runs again: the stopped round's findings are fixed or declined with your answer in hand, then the gate gets its full rounds again.
- implementing the PR failed three times. Answer with what to change.
- the design folder or finished plan on the PR's branch no longer matches the plan the build started from (for example, an implementer edited `Design.md` because an answer asked it to). Every run checks the plan first, so none can get past it. Undo the change on that branch, or abandon the build and start again from a finished new plan, then answer saying what was done.

The factory stops retrying that PR, `factory build` exits 3, and the report server shows the build as `needs_you` with what is needed.
At each such stop a read-only Claude run writes you a briefing: what the PR does, why it stopped, each open problem with an example, what was tried, the options with an answer to send for each, and a recommendation. Marge shows it beside the answer box, followed by every detail the factory recorded (`ownerBlocker.question` in the snapshot). If the briefing cannot be written, you get the raw details alone, and it is tried again at the next check.
The watcher holds a repo in that state until you answer, rather than retrying it every 30 minutes; it still checks it every 6 hours, for an answer committed by hand.

To answer, type it into the answer box on the build's page on marge.
The factory picks it up on its next sync (within about a minute while `factory watch` runs), adds it as a dated section to `factory/ready/<design>/Answers.md` on that PR's own branch, commits only that file (authored by you), pushes the branch and retries the build at once.
Marge then shows the commit, or that the build was no longer waiting; an answer the factory has not picked up within 15 minutes can be sent again.
You can also commit `Answers.md` on the PR's branch (`factory/<design>/pr-<n>`) yourself, in that PR's worktree on the factory's machine (`factory build` prints where): any change counts as a new answer. The factory does not fetch the PR's branch, so a commit made anywhere else is not seen.
Never answer on the base branch: the factory never pushes there, and once a PR's branch has an answer, `Answers.md` on the base is not read for that PR. The answer reaches the base when the PR merges.
The implementer, the review gate and the review fixer all read it, and it wins over the design and the plan.
A new answer is shown to the implementer and grants a fresh run of attempts.
Never put a secret in an answer: set secrets out of band, then answer with a short confirmation.

## Demo environment

Where a repo calls for UX evidence, a PR that changes a screen records its "Done when" items against the safe demo
environment the repo documents in `factory/DEMO.md`: one command (`make demo-env`) that brings the app up, the address to
record at, where its data comes from and how to tear it down.

The demo must be able to turn on every feature it records. When a PR makes the app call an outside service (an
LLM, a GitHub App, another company's API), that PR also ships a local stand-in for it, wires it into
`make demo-env`, lists it in `factory/DEMO.md`, and makes the bring-up check that the feature's routes answer (not
503). Before recording, the implementer confirms the feature is on; if the demo cannot turn it on, it reports
`demo env does not enable this feature: <what is missing>`, and the build waits for you like any other owner blocker (see
"When a build needs you"): fix the demo env on the base branch, then say so in an answer.

## Repo requirements

For each repo it watches, the factory checks what it needs to build there: the checks run against the base branch on
GitHub as the bot account, when the watcher starts, when the base moves and every 15 minutes. A failing check never
stops a build; it is reported to the report server, which shows what to fix.

| Requirement | Met when |
|---|---|
| Push access | the bot can push branches and open pull requests |
| Greptile | Greptile has reviewed a pull request in the repo, or the owner said it is installed |
| Agent instructions | `CLAUDE.md` or `AGENTS.md` is at the root of the base branch |
| QA section | one of those has a `## QA` section: how to run tests and the linter, and how to record proof |
| Demo environment | `factory/DEMO.md` is there |
| Design canvas | `design/` holds a `.pen` file |

The report server can also ask the factory to add a repo. If it passes every check, the factory clones it, adds it to
`watch.json` and starts building there without a restart.

Files in `$FACTORY_HOME`: `repo-checks.json` (the latest result per repo), `onboard.json` (answers to add requests,
kept 7 days) and `repos/<owner>/<name>` (the clones it made). `factory sync-preview` prints the body the next push would
carry, checking the repos in `watch.json` live and leaving out only the events and reports, without sending, writing or cloning anything.
[docs/reporting.md](docs/reporting.md) has the contract.

## Disk space

`factory build` needs room to work — in a repo with large builds, one design can use tens of GB of worktrees and
build output.
Before it claims a design or starts any agent step (implement, a gate round, a review round), it checks the
free space on the volume holding the factory home (`$FACTORY_HOME`, default `~/.factory`). If less than the
floor is free, it refuses with a plain message saying how much is free and how much is needed, and exits 1
(a build that has nothing to build still exits 0, even on a full disk).

The floor is 20 GB by default. Override it with `FACTORY_MIN_FREE_GB`, a number of binary gigabytes (1024³
bytes), e.g. `FACTORY_MIN_FREE_GB=40 factory build <repo-path> --base <branch>`.

Under `factory watch`, a non-zero exit pauses that repo for 30 minutes before it is built again (exit 3, waiting on
your answer, holds it until you answer; see "When a build needs you"), so a low-disk refusal pauses the repo: free up
space, and the next try after the pause goes on.

## Run metrics

`factory metrics` reports on the PRs first started in a window: `--since` and `--until` are UTC days, both included,
and the default is the last 30 days. It reads only what the factory already keeps, calls no model and, without
`--publish` (below), writes nothing, so it can run while builds do. It shows:

- how many PRs ran clean, and why each other one did not;
- agent-hours and dollars per merged PR, and the median and p90 of each PR's time, turns and gate rounds;
- incidents (a rejected push, a failed gate, a PR started more than once), each counted once per PR and design;
- known environment friction, with where the fix belongs and what it is.

Dollars are API-equivalent: the factory runs on flat-rate plans, so they measure how much of a plan was used, not money
spent. To see whether a fix helped, run it once with `--until` the day before the fix merged and once with `--since` the
day it merged.

The friction patterns are in [`known-signatures.json`](known-signatures.json); add one by pull request, quoting the real
error line. They are matched only against the output of the agents' own shell commands.
[docs/run-scoring-roadmap.md](docs/run-scoring-roadmap.md) has the measurements behind the report and what comes next.

Every Monday at 08:00 the last 7 days' report is posted as a comment on the factory repo's "Weekly run metrics" issue, so
GitHub emails whoever watches it, and sent to the report server. That is `factory metrics --publish`, which posts each
window only once; `deploy/install-launchd.sh` installs the job that runs it (see
[deploy/README.md](deploy/README.md) for when to).

## Reporting to a report server

`factory watch` also pushes what it is doing to a report server: the status list, every build in flight (and those
finished in the last day), the design counts from each repo's base view, and the events and PR reports the server has
not accepted yet. [docs/reporting.md](docs/reporting.md) is the whole contract, enough to build a report server from.

It pushes to `POST $FACTORY_REPORT_URL/v1/factory/sync` within five seconds of any new event or a repo pausing, and
every minute otherwise as a heartbeat. `MARGE_API_URL` is still read when `FACTORY_REPORT_URL` is unset, and with
neither the address is `https://api.marge.playola.fm`. `$FACTORY_HOME/sync.json` marks how far through
`events.jsonl` the server has accepted; PR reports wait in `$FACTORY_HOME/artifacts/` until a push carrying them is
accepted.

It needs `FACTORY_REPORT_TOKEN` (from `$FACTORY_HOME/secrets.env`, see `deploy/README.md`). Without it, or with the
address set empty, the watcher logs once and builds without reporting. A push that fails is logged and tried again a
minute later; it never stops the watcher or a build.
