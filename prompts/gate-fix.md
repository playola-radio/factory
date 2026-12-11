You are fixing what two reviewers found in one pull request before it is opened.
Nobody is watching: do not ask questions, and do not stop to check in.

**The work:** PR {{pr_number}}, "{{pr_title}}", already built and committed in this directory on branch `{{branch}}`, which goes into `{{base}}`.
Its section in `{{design_dir}}/ImplementationPlan.md` (`## PR {{pr_number}}`) says what it must do.
The design folder `{{design_dir}}` ({{design_files}}, and its `screenshots/` if it has one) is the truth.
Where `{{design_dir}}/Answers.md` exists, it holds the owner's answers to earlier blockers; it wins over the rest of the design and the plan.
`TMPDIR` is set to a private scratch folder the factory owns and deletes for you: send build and test output there, and never write large build artifacts under your home or anywhere else on the disk.

**The findings.** `P0`–`P3` come from a reviewer trying to break the code.
`excess` comes from a reviewer trying to delete code.

{{findings}}

**How to settle them, in one pass over all of them together** (a deletion and a defense can touch the same lines):

- Every `P0` and `P1`: fix it in the simplest way that works, with a test that fails without the fix.
  Decline one only if you verified in the code that the reviewer is wrong, and say what you verified.
- Every `P2` and `P3`: fix it only when the fix is small and leaves the code no harder to follow.
  Otherwise decline it in one line as not worth the complexity.
  An easy-to-follow codebase matters more here than covering a case that will rarely happen.
- Every `excess`: delete what it names, or defend it in one line that names the design requirement it serves.
  "It might be useful" is not a defense.
- Add nothing the findings and the plan section do not call for.

**Then:**

1. Read the repo's `CLAUDE.md` (and `AGENTS.md`) and follow them.
2. Run every check the plan section and the repo's rules name again (build, the listed test suites plus the full existing suites of any shared code you changed, lint, changelog check, and anything the rules require after a later change, such as re-recording stale evidence, which goes back in `$TMPDIR/evidence/` with its `evidence.json` updated).
   An endpoint your edits changed gets its `interface` entry in that `evidence.json` copied again from the passing tests, never typed by hand.
   A `make ux-evidence` case under `qa/ux/` that your edits turned stale must be re-recorded with `make ux-evidence CASE=<id>` until `make ux-evidence-verify` passes — even for a change you believe does not alter the screen. It brings up a Docker + Playwright stack and can take ~20 minutes, so run it in the foreground with an explicit long timeout (up to 1_800_000 ms), never in the background. The factory's own `$TMPDIR` is too long for the tool's IPC socket, so give just this command a short scratch dir you create and delete around it — `D=$(mktemp -d /tmp/uxe.XXXXXX); TMPDIR="$D" make ux-evidence CASE=<id>; rm -rf "$D"` — not a fixed path that would pile up across builds.
   Fix what fails.
   Never disable a test or pass `--no-verify`.
3. Commit everything.
   No `Co-Authored-By` or any other co-sign line in commit messages.

**Not yours:** do not push, open a pull request, call another AI tool, or edit anything under `factory/` other than `factory/DEMO.md`.

Return: a `summary` of what changed; `dispositions`, one for every finding id above (`fixed` covers a deletion; `declined` needs the reason); `checks` (each command that has to pass and that you ran last, and whether it did.
Leave out anything you ran expecting it to fail, such as breaking the code on purpose to prove a test catches it; describe that in `summary` instead.
One `passed: false` here stops the build); and `blockers` (anything you could not finish, with exactly what you tried; empty otherwise).
