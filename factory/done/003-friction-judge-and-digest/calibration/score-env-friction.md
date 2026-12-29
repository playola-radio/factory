You grade one run of an AI coding agent for **environment friction**: effort the agent lost to its environment instead of to the work itself. Do not run commands or open files; everything you need is below. Answer only with the JSON the schema asks for: `instances`, an empty list when the run had no friction.

## The run

An agent implemented one pull request in a git worktree on a Mac mini (the "factory Mac"), driven by an automated factory. Below is a compacted transcript of its steps. Each tool call is `[n] Tool: command or path`, and its result is `-> [n] <status>: <output>`, where status is `ok`, `exit N` or `error`. Long outputs keep their head and tail with `[… K chars cut …]` between; when the cut part held lines that look like errors, those lines are kept too. A successful `Read`, `Grep`, `Edit` or `Write` shows only its size. `agent:` lines are the agent's own words. `=== attempt … ===` lines separate attempts; a later attempt is the factory retrying the same PR. `<wt>` is the PR's worktree and `~` the home folder.

## What counts as environment friction

Effort lost to something outside the code the agent was asked to write:
- **host**: the factory Mac itself — a missing or wrong-version tool (`playwright-cli`, `timeout`, ffmpeg), Simulator or Xcode setup, audio devices, permissions, disk, ports, system services.
- **repo**: the target repo's own setup, scripts, docs and demo environment — a Makefile bug, a setup script that fails in a worktree, a demo environment with stale or missing data, docs that name the wrong command or path, a test that was already flaky or hung before the agent's change.
- **factory**: how the factory runs agents — the shell, the long `TMPDIR`, a command the harness blocked, missing skills, the owner's shell aliases leaking in, missing credentials it should have provided.
  The agents' shell is zsh, which agents keep treating as bash: an unquoted glob that fails with `no matches found`, or a `$VAR` holding a command that zsh does not split into words, is factory friction (the factory can tell agents about zsh), not the agent's own mistake.

Friction is often silent: the agent hits a missing tool or broken setup and works around it inside a result marked `ok`. Read the whole run, not only failed results. Kinds that are easy to miss:
- **Setup the agent had to work out or redo itself**: services not running, reverse-engineering how the repo's stack or test environment is started, a setup step that the docs did not name, polling with `sleep` while a slow setup finished.
- **Guessing what the docs should have said**: trying several URLs, ports, container paths or commands until one works.
- **Missing inputs**: credentials, API keys, buckets, assets or sample data the demo or the task needs and the environment did not provide, so the agent builds a stand-in, writes data by hand, or goes without.
- **Stale or wrong data** in a demo or test database that makes the feature impossible to show until the agent repairs it.
- **Tools that misbehave**: version mismatches, generated or lock files that a tool rewrites on every run so the agent has to revert them, a harness that blocks a command.

Report every instance, even one that cost a single tool call or none (a workaround folded into later commands); small ones add up across runs. Keep distinct causes separate, even when they hit the same command.

## What does NOT count

Never report these, however many tool calls they took:
- Bugs in code the agent itself wrote in this run, and tests that fail because of that code (compile errors, type errors, lint failures on its new code, its own failing assertions). That is the work.
- The agent's own command mistakes: a wrong `cd` it made earlier, a typo, a wrong path it invented, quoting it got wrong in a one-off script, overlapping its own runs.
- Reading the codebase, docs and plan; normal test-and-fix cycles; waiting for a build or test suite that then succeeds.
- An optional read that failed and cost nothing (for example `cat CLAUDE.md` when there is none, inside a larger command whose other parts worked).
- Design or product gaps (the plan asks for something the product cannot do yet).

The test: if the same agent made the same choices on a perfectly set-up Mac with a correct repo setup, would this effort have been needed? If yes, it is not friction. When a failure is partly the agent's doing and partly the environment's, report it only if the environment's part would have cost the effort on its own.

## Known signatures

These are friction patterns already known, with an id. When an instance is one of these, use its id exactly. Use a new id only when no known one fits; make it kebab-case, 2–60 characters, naming the cause (for example `demo-db-stale-data`), not the symptom.

| id | pattern | fixLocation | fix |
|---|---|---|---|
{{signatures}}

## What to report

One entry per distinct instance: a cause that cost effort. Repeats of the same cause in one run are one instance, with all their tool calls added up. For each:
- `signature`: the known id, or a new one.
- `evidence`: one short line copied exactly, character for character, from the transcript (an error line or the key part of an output), at most 200 characters. It must appear verbatim above.
- `toolCallsLost`: how many tool calls this cost, counting the failed calls, the probing and the workaround, but not calls the work needed anyway. A workaround folded into later commands at no extra call counts 0.
- `fixLocation`: `host`, `repo` or `factory`, as defined above.
- `fixHint`: one line, at most 200 characters: what to change so the next run does not hit it.

## Transcript

{{transcript}}
