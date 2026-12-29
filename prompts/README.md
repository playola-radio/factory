# Prompts

Every word the factory sends an agent is in this folder.
Code fills in the `{{placeholders}}` and sends the result as it is.
Each prompt a run sends is saved beside its trace, as `~/.factory/runs/<run>/traces/<step>.prompt.md`.

| File | Sent when | To | Can edit files |
|---|---|---|---|
| `implement.md` | A PR is built for the first time | Claude | yes |
| `finish.md` | A PR that stopped is tried again | Claude | yes |
| `gate-break.md` | Each gate round, to find what is wrong | the outside model | no |
| `gate-excess.md` | The first gate round, and any later round whose fix added more lines than it removed, to find what can be deleted | the outside model | no |
| `gate-fix.md` | A gate round found something | Claude | yes |
| `onboard-fix.md` | A watched repo or an add request is missing something in its own files, once per repo | Claude | yes |
| `review-fix.md` | Reviewers commented, a check failed or the base branch conflicts; also to answer the owner's questions on a PR it just merged | Claude | yes |
| `owner-brief.md` | A PR stops on a question for the owner (a stuck review gate, attempts run out, an owner blocker), once per stop | Claude | no |
| `review-plan.md` | `factory finalize` reviews a plan | the other model than the plan's author | no |
| `score-env-friction.md` | `factory score` grades a finished PR | the outside model, always on antigravity | no |

`parts/` holds the sentences code picks between:

- `merge-*.md` goes into `finish.md`, after the latest base branch is merged in.
- `situation-*.md` goes into `review-fix.md`: whether the PR is open, has conflicts or is already merged.
- `onboard-*.md` goes into `onboard-fix.md`, one per requirement the repo does not meet: agent instructions, a QA section, a demo environment and a design canvas.
- `evidence-*.md` goes into `implement.md` and `finish.md` as their evidence step: `screens` when the PR's plan section lists screenshots (a recording from the demo env), `no-screens` when it lists none (no recording; its interface changes instead).
- `gate-declined.md` goes into the gate's review prompts once a fix has declined a finding, so neither pass raises it again.
- `gate-answered.md` goes into `gate-fix.md` ahead of the findings when a gate that stopped for the owner runs again on their answer.
- `no-delegation-*.md` goes into the reviewer prompts. The Claude one forbids skills, so it is never sent to a Claude run that writes code, which may use the skills its repo lists.

The answer each prompt asks for is checked against its schema in `schemas/`.

## Editing

- One sentence per line, so a change shows as a change to that sentence.
- Indent the lines under a list item to line up with its text.
- A placeholder is `{{name}}`. A part's placeholders are filled before it goes into its prompt.
- No front matter (`---`) and no `[[wiki links]]`: the file is sent as written.

The tests fail on a placeholder without two braces on each side, such as `{like_this}`, and on front matter.

## Pruning

A rule earns its place by changing what the agent does.
For each rule, ask in order:

1. **What failure does it answer?** Name the run, trace or PR where an agent went wrong without it. No answer means it may not be needed.
2. **Does code already enforce it?** Then the prompt only needs it if the agent would otherwise waste a run finding out.
3. **Could code enforce it?** A rule with a yes/no answer belongs in code, which checks every run. The prompt then needs at most one line.
4. **Is it judgment?** Keep it, worded as plainly as possible.

Already enforced in code:

- No co-author line in commits: `claude/settings.json` turns it off, and `branchProblems` in `lib/workshop.ts` stops a branch that has one.
- Commits made, nothing left uncommitted, design folder and plan unchanged: `branchProblems` in `lib/workshop.ts`.
- Destructive shell commands: the `destructive-guard` hook in `claude/settings.json`.
- Reviewers cannot edit files: `lib/agents.ts` runs them read-only.
- A failed check or a blocker stops the PR: `lib/implement.ts`, `lib/gate.ts` and `lib/review.ts`.
- The evidence manifest's shape, file names and interface entries: `readManifest` in `lib/evidence.ts`.
- Whether a PR is told to record a video: `pr.screenshots` in `lib/implement.ts` picks the evidence part.
- The shape of every answer: `schemas/`.

## Commit messages

A commit that changes a prompt says why, in its message:

- an added or changed rule names the failure it answers (a run, trace or PR) and why code cannot enforce it;
- a removed rule says why it is no longer needed: the code check that now enforces it, or that no failure was seen without it.
