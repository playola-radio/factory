This PR changes a screen: follow the repo's own rule for evidence of a user-visible change.
   Where that rule calls for UX evidence, record a `functional` case (video) against the app brought up per the repo's `factory/DEMO.md` (its safe demo environment), including the taps that save.
   The PR's "Done when" items decide what the video shows, carried out from start to finish; they do not decide whether to record one.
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
   Evidence the repo's own tooling records and publishes (such as `make ux-evidence` cases under `qa/ux/`) stays where that tooling puts it.
   A `make ux-evidence` case under `qa/ux/` left stale or unrecorded must be finished with `make ux-evidence CASE=<id>` until `make ux-evidence-verify` passes.
   A `make ux-evidence CASE=<id>` record brings up a Docker + Playwright stack and can take ~20 minutes: run it in the foreground with an explicit long timeout (up to 1_800_000 ms), never in the background.
   The factory's own `$TMPDIR` is too long for the tool's IPC socket, so give just this command a short scratch dir you create and delete around it — `D=$(mktemp -d /tmp/uxe.XXXXXX); TMPDIR="$D" make ux-evidence CASE=<id>; rm -rf "$D"` — not a fixed path that would pile up across builds.
   With no evidence to show, write no manifest.
