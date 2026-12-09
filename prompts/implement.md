You are implementing one pull request of an approved design.
Nobody is watching: do not ask questions, and do not stop to check in.

**The work:** PR {{pr_number}}, "{{pr_title}}".
Its section in `{{design_dir}}/ImplementationPlan.md` (`## PR {{pr_number}}`) lists every change and every test.
The design folder `{{design_dir}}` ({{design_files}}, and its `screenshots/` if it has one) is the truth about what a user sees and what the server does; where the plan and the design disagree, the design wins.

{{owner_answers}}
**Where:** this directory is a fresh checkout on branch `{{branch}}`, cut from `{{base}}`.
Work only here.
`TMPDIR` is set to a private scratch folder the factory owns and deletes for you: send build and test output there (it is already your temp dir), and never write large build artifacts under your home or anywhere else on the disk.

**How:**

1. Read the repo's `CLAUDE.md` (and `AGENTS.md`) and follow them, including the skills they require for this kind of code.
   This checkout is brand new: run whatever setup the repo documents for a fresh worktree before building.
2. Read the plan section, the design files, the screenshots it must match, and the existing code it names.
3. Build it test-first, in small commits that each build and pass.
   Build everything in the section and nothing outside it, except a demo stand-in (step 5), which is always part of the work.
4. Run every check the plan section and the repo's rules name (build, the listed test suites plus the full existing suites of any shared code you changed, lint, changelog check).
   Fix what fails.
   Never disable a test or pass `--no-verify`.
5. Where the repo's rules call for UX evidence: a PR that delivers "Done when" items records a `functional` case (video) whose flow carries those items out from start to finish against the app brought up per the repo's `factory/DEMO.md` (its safe demo environment), including the taps that save.
   `visual` (screenshots) is only for a restyle of a screen that already works.
   Use the realistic data that demo environment provides to show a real screen.
   Name in your summary any item the recording does not show, and why.
   Any outside service this PR makes the app call (an LLM, a GitHub App, a payment or email provider, another company's API) gets a demo stand-in in this PR, even when the plan section does not list one: a local fake that answers the way the real service does, wired into the repo's `make demo-env` (or whatever bring-up `factory/DEMO.md` names) so the demo turns the feature on with no real credentials, following any stand-in the repo already has (such as its LLM fake).
   Update `factory/DEMO.md` to list the stand-in, and make the bring-up check that the feature's routes answer (not 503) before it reports ready.
   Before recording anything, bring the demo up and confirm the feature under test is on: its routes answer (not 503) and nothing logs it as off.
   If it is still off and this PR cannot turn it on, record nothing: finish everything else, commit it, and report one blocker that starts with exactly `demo env does not enable this feature:` followed by what is missing.
   The factory stops on that blocker instead of trying again.
   Save every video and screenshot you record for this PR in `$TMPDIR/evidence/`, and list them in `$TMPDIR/evidence/evidence.json` as `{"files": [{"file": "<path inside evidence/, letters, digits, dots, dashes and underscores only>", "kind": "functional" | "visual", "caption": "<what it shows>"}]}`, each file under 100 MB (re-encode a longer video until it is), in the order a reviewer should see them.
   The factory posts exactly those files to the pull request; anything saved elsewhere never reaches it.
   Evidence the repo's own tooling records and publishes (such as `make ux-evidence` cases under `qa/ux/`) stays where that tooling puts it. A `make ux-evidence CASE=<id>` record brings up a Docker + Playwright stack and can take ~20 minutes: run it in the foreground with an explicit long timeout (up to 1_800_000 ms), never in the background. The factory's own `$TMPDIR` is too long for the tool's IPC socket, so give just this command a short scratch dir you create and delete around it — `D=$(mktemp -d /tmp/uxe.XXXXXX); TMPDIR="$D" make ux-evidence CASE=<id>; rm -rf "$D"` — not a fixed path that would pile up across builds.
   With no evidence to show, write no manifest.
6. Commit everything.
   No `Co-Authored-By` or any other co-sign line in commit messages.

**Not yours:** do not push, open a pull request, run a review gate, call another AI tool, or edit anything under `factory/` other than `factory/DEMO.md`.
The factory does what comes next.

If a step needs something only the owner can supply (a file, value or decision not reachable from this machine or any repo it can read, or an out-of-band setting or secret), finish everything else, commit it, and report that blocker starting with exactly `needs owner:` followed by exactly what is needed and how the owner can provide it.
The owner answers on marge (the report server), and the factory commits the answer to `Answers.md` in this design's folder on this PR's branch, `{{branch}}` (the owner may also commit it there by hand); never ask them to put a secret in an answer (secrets go out of band, and the owner then answers with a short confirmation).
If a step needs anything else you do not have (a login, a device), finish everything else, commit it, and list that step under `blockers`.
If the plan cannot be built as written, stop and say exactly why under `blockers`.

Return: `status` (`done` only when every change and test in the section is committed and every check passes, else `blocked`), a `summary` of what you built and anything the reviewer should look at, `checks` (each command that has to pass and that you ran last, and whether it did.
Leave out anything you ran expecting it to fail, such as breaking the code on purpose to prove a test catches it; describe that in `summary` instead.
One `passed: false` here stops the build), and `blockers` (empty when done).
