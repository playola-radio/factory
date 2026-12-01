# 001-repo-and-machine-settings — Implementation plan

The design files beside this plan are the truth; this plan only says how to build them.

Four PRs into `main`, the factory repo's only long-lived branch. `deploy/auto-update.sh` moves the running factory to
each one as it merges, and the next PR of this design is built by that updated factory, so every PR must leave every
existing repo and machine behaving exactly as before when no new setting is present (Design.md decision 1). Run
`npm test` before every commit. No changelog: the factory repo has no `CHANGELOG.md` or `changelog.d/`. PR 1 needs no
new setting; PRs 2, 3 and 4 each add one optional input and keep today's value as its fallback.

| PR | Title | Depends on | Hard |
|---|---|---|---|
| 1 | chore: tidy up Playola wording and stop guessing the base branch | — | no |
| 2 | feature: let each repo name who approves its pull requests and which review bot it uses | 1 | yes |
| 3 | feature: let the factory machine choose which account the factory acts as | 2 | no |
| 4 | feature: let each repo publish its own evidence and always say what happened to it | 3 | no |

## PR 1 — chore: tidy up Playola wording and stop guessing the base branch

Someone setting up a factory for another project can read what it reports and where without opening marge-web, and a
manual build no longer silently builds on `develop`. Nothing changes for builds started by the watcher.

**Changes**

- `bin/factory.ts:116`: replace `values.base || world.store.claimFor(world.repoId)?.base || 'develop'` with `--base`, then the claim's base, otherwise throw `Error('Name the base branch: factory build <repo> --base <branch>. (factory watch passes it from watch.json.)')`. Update the `build` line of `USAGE` to show `[--base <branch>]` as required unless a build is in progress, and remove any "default develop" wording.
- `lib/sync.ts`: read the address as `env.FACTORY_REPORT_URL ?? env.MARGE_API_URL ?? DEFAULT_URL`; keep `DEFAULT_URL` and the rule that an empty value turns reporting off. Change every log and error string in the file from "marge" to "the report server" (for example `FACTORY_REPORT_TOKEN is not set, so the factory is not reporting to a report server.`, `the report server answered ${status}`), naming whichever variable was empty in the empty-address message.
- `lib/sync.ts:12` and `lib/snapshot.ts:7`: point the comments at `docs/reporting.md` instead of marge-web.
- `lib/store.ts:142,147,165`, `lib/watch.ts:69,116`, `bin/factory.ts:39-40,156`: "marge" becomes "the report server" in comments, help text and the `Stopped reporting` log line. The `USAGE` text names `FACTORY_REPORT_URL` (with `MARGE_API_URL` still accepted).
- New `docs/reporting.md`: the factory's side of the report server contract, written from `ApiContract.md` "The report server contract" (the Sync body with its catalog, snapshot, events and artifacts parts, and `POST /v1/factory/sync` with auth, delivery and status codes), plus the Environment table. Where that copy and `lib/sync.ts` / `lib/snapshot.ts` disagree, describe what the code does. Say once that Playola's report server is marge.
- `README.md`: rename "Reporting to marge" to "Reporting to a report server", link `docs/reporting.md`, name `FACTORY_REPORT_URL`; replace the iOS-specific disk example with a repo-neutral one; add `--base <branch>` to every `factory build` example (lines 36 and 63 today). Leave the "still being made generic" note; design 002 removes it.
- `deploy/README.md:23-28` and `deploy/run-watch.sh:3,11`: say the watcher's `PATH` must hold whatever each watched repo's builds need (list today's Node, Ruby, Java, `ANDROID_HOME`, Maestro only as Playola's example), and describe the token and `FACTORY_REPORT_URL` without assuming marge.

**Tests**

- `test/sync.test.ts`: with `FACTORY_REPORT_URL` and `MARGE_API_URL` both set, the push goes to `FACTORY_REPORT_URL`.
- `test/sync.test.ts`: with only `MARGE_API_URL` set, the push goes there; with neither, to `https://api.marge.playola.fm`.
- `test/sync.test.ts`: an empty `FACTORY_REPORT_URL` turns reporting off and the log names `FACTORY_REPORT_URL`.
- A test that runs `bin/factory.ts build <repo>` with no `--base` and no claim exits 1 with the "Name the base branch" message and never fetches.
- A test that runs `bin/factory.ts build <repo>` with no `--base` while a claim with base `main` is stored in `FACTORY_HOME` resumes on `main` instead of failing.

**Screenshots it must match**

- none

**"Done when" items it delivers**

- 1. Running `factory build <repo>` by hand with no `--base` and no build in progress stops with a message asking for `--base`, instead of building on `develop`.
- 2. With `FACTORY_REPORT_URL` set, the factory reports to that address; with only `MARGE_API_URL`, or neither, it reports exactly where it does today.
- 3. `docs/reporting.md` in the factory repo describes everything the factory sends to a report server, so a new report server can be built without opening marge-web.
- 4. The factory's logs, help text and READMEs call it the report server and give setup steps that fit any repo.

## PR 2 — feature: let each repo name who approves its pull requests and which review bot it uses

A repo can name its approver and its review bot (or none) in `factory/config.json`; repos without the file, and
playola and iOS with their existing `afterPush`-only file, keep merging on briankeane's approval with Greptile.
This decides who can merge, so the reading, the defaults and every use of the approver must be covered by tests.

**Changes**

- New `lib/repoConfig.ts` exporting `interface RepoConfig { approver: string; reviewBot: ReviewBot | null }`, `interface ReviewBot { login: string; isItsCheck(name: string): boolean; score(body: string): number | null; reReviewComment: string }`, `REVIEW_BOTS: Record<'greptile', ReviewBot>` holding today's values (`login: 'greptile-apps'`, checks matching `/greptile/i`, score from `/Confidence Score: (\d)\/5/` (null when absent), comment `@greptile review this`), and `readRepoConfig(checkout: string): RepoConfig`.
- `readRepoConfig` reads `<checkout>/factory/config.json`. Absent file: `{ approver: 'briankeane', reviewBot: REVIEW_BOTS.greptile }`. Present: must parse as a JSON object; allowed keys are `approver` (non-empty string), `reviewBot` (`"greptile"` or `null`) and `afterPush` (ignored, Design.md decision 3); an absent key takes its default. Anything else throws `Error` starting `factory/config.json:` and naming the bad key or value and the allowed keys and values.
- `lib/workshop.ts`: delete `OWNER` and `GREPTILE`; `realWorkshop` takes a new `config: RepoConfig` parameter after `model`. In `pullRequestState`, compare against `config.approver` everywhere `OWNER` was used (the merge verdict, `fromOwner` on threads, owner comments and reviews); filter failed checks with `config.reviewBot?.isItsCheck` (no filtering when `null`); read the score from the latest comment by `config.reviewBot.login` with `config.reviewBot.score` (null when there is no bot or no comment). `requestReview` posts `config.reviewBot.reReviewComment`, and throws if called with no bot.
- Rename `greptileScore` to `reviewBotScore` in `PullRequestState` (`lib/workshop.ts`), `lib/review.ts:126` and the test fakes. `RE_REVIEW_BELOW = 4` stays in `lib/review.ts`.
- `bin/factory.ts` `build`: split `startOrResume(baseView(repo, worktreesDir, base), world, base)` into `const view = baseView(repo, worktreesDir, base)`, then `const config = readRepoConfig(view)`, then `startOrResume(view, world, base)`, and pass `config` to `realWorkshop`. An invalid file therefore stops the build with its message before any design is claimed.
- `bin/factory.ts` `status` command only: after `designStatuses(repo)`, call `readRepoConfig(repo)`; when it throws, add its message to every entry's `reasons` and set `buildable: false`. `designStatuses` itself is unchanged, so `factory finalize <repo>` still picks the first design without a finished plan.
- `README.md`: a new "Repo settings" section documenting `factory/config.json` inline (keys, defaults, `null` for no bot, `afterPush` ignored); no link into `factory/ready/`.

**Tests**

- `test/repoConfig.test.ts`: no file gives approver `briankeane` and the Greptile bot.
- `test/repoConfig.test.ts`: `{ "afterPush": { … } }` alone gives the same defaults.
- `test/repoConfig.test.ts`: `{ "approver": "someone", "reviewBot": null }` gives approver `someone` and no bot.
- `test/repoConfig.test.ts`: an unknown key, `"reviewBot": "coderabbit"`, `"approver": ""`, and a JSON array each throw a message naming the key or value.
- `test/repoConfig.test.ts`: the Greptile score reads `Confidence Score: 3/5` as 3 and a body without it as null.
- `test/build.test.ts` (the fake `gh` harness): with approver `someone`, an APPROVED review by `someone` on the head approves and one by `briankeane` does not; `someone`'s thread and comment are `fromOwner`.
- `test/build.test.ts`: with `reviewBot: null`, a failed check named `Greptile Review` is counted as failed and `reviewBotScore` is null.
- `test/build.test.ts`: with the default config, a `greptile-apps` comment scoring 2/5 gives `reviewBotScore` 2 and a failed Greptile check is not counted.
- `test/build.test.ts`: a review round that pushes with `reviewBotScore` 2 requests a review; with 4, or with no bot (null), it does not.
- A CLI test (like the existing ones in `test/build.test.ts` that run `bin/factory.ts`) runs `build <repo> --base <branch>` on a repo whose fetched base has a `factory/config.json` with an unknown key: it exits 1 with that message and leaves no claim in the store.
- A test that runs `bin/factory.ts status <repo>` on a repo whose `factory/config.json` has an unknown key prints that message as a reason on every design, each `buildable: false`.
- `test/readiness.test.ts`: `designStatuses` on that same repo still reports a design with a finished plan as buildable (finalize's choice of design is unaffected).

**Screenshots it must match**

- none

**"Done when" items it delivers**

- 5. In a repo whose `factory/config.json` names an approver, only that person's approval merges a PR and that person's comments are treated as the owner's; a repo without the file still merges on briankeane's approval.
- 6. In a repo whose config sets `"reviewBot": null`, the factory never asks a review bot to review again and counts every failed check; with `"greptile"` or no config it behaves as today.
- 7. `factory status <repo>` lists a mistyped key or a wrong value in `factory/config.json` as the reason the repo's designs cannot build, and a build of that repo stops with the same message.

## PR 3 — feature: let the factory machine choose which account the factory acts as

The person running a factory machine can name the bot account in `~/.factory/settings.json`; without the file the
factory keeps acting as marge-watson.

**Changes**

- New `lib/settings.ts` exporting `interface GithubActor { login: string; name: string; email: string }`, `DEFAULT_ACTOR` (today's `marge-watson` / `Marge` / `263082108+marge-watson@users.noreply.github.com`), and `readSettings(home: string): { githubActor: GithubActor }` reading `<home>/settings.json`. An absent file returns `DEFAULT_ACTOR` at once. A present file must parse as a JSON object, and any top-level key other than `githubActor` is rejected first; only then does an absent `githubActor` (`{}`) give `DEFAULT_ACTOR`. A present `githubActor` must be an object with exactly `login`, `name` and `email`, each a non-empty string. Every problem throws `Error` starting `settings.json:` and naming it.
- `lib/workshop.ts`: delete the `AUTHOR` constant; `realWorkshop` takes `actor: GithubActor` after `config`. Build the git author/committer environment, the `gh auth token --user` call and its "not signed in" message, the thread filter that skips threads whose last comment is the factory's own, and `markDesignBuilt`'s commit from `actor`. `mergeBase`'s `git merge --no-edit` also runs with that author/committer environment, so a clean merge commit is the actor's (today it falls back to the machine's own git user). `authorToken`, `asAuthor` and the module-level `gh` helper become functions of the actor.
- `bin/factory.ts`: read `readSettings(HOME)` once in `build` and pass `githubActor` to `realWorkshop`; replace "as marge-watson" in `USAGE` with "as the factory's bot account (settings.json, default marge-watson)".
- `deploy/README.md`: document `~/.factory/settings.json` beside `secrets.env`, with the example from `ApiContract.md`.

**Tests**

- `test/settings.test.ts`: no file gives `DEFAULT_ACTOR`.
- `test/settings.test.ts`: a full `githubActor` is returned as written.
- `test/settings.test.ts`: a missing `email`, an empty `login`, and an extra top-level key each throw naming the field.
- `test/settings.test.ts`: `{ "github_actor": { … } }` throws naming `github_actor` (not the default), and `[]` throws.
- `test/build.test.ts` (fake `gh` harness): with actor `other-bot`, a thread whose last comment is by `other-bot` is not an item, and one whose last comment is by `marge-watson` is.
- `test/build.test.ts`: the fake `gh` records the `--user` it was asked for; it is the actor's login.
- `test/build.test.ts`: in a real temporary git repo, `mergeBase` merging a diverged `origin/<base>` cleanly creates a merge commit whose author and committer are the actor's name and email.

**Screenshots it must match**

- none

**"Done when" items it delivers**

- 8. With `~/.factory/settings.json` naming a bot account, the factory commits, pushes, opens PRs and replies as that account; without the file, as marge-watson.

## PR 4 — feature: let each repo publish its own evidence and always say what happened to it

A repo with an executable `factory/evidence` script stamps and publishes its own evidence, and every PR the factory
opens shows what happened to its evidence instead of silently having none. A failed publish is reported on the PR and
the build carries on.

**Changes**

- `lib/evidence.ts`: add `evidenceNote(outcome: { posted: boolean; repoRecorded: boolean; changesScreens: boolean; failure: string | null }): string | null`, returning the factory comment to post, or null: a failure gives `## Evidence publishing failed` followed by the failure text in a fenced block; otherwise when nothing was posted and the repo recorded nothing, `## Evidence\n\nNo screen changes in this PR, so no evidence.` when `changesScreens` is false and `## Evidence\n\nThis PR changes a screen, but no evidence was recorded.` when true; otherwise null.
- `lib/workshop.ts`: add `repoEvidence(worktree): { publisher: 'script' | 'make' | null; stamp: string; recorded: boolean }`. With `<worktree>/factory/evidence` present: publisher `script`; run it with `stamp` (cwd the worktree), catching every error (non-zero exit, `EACCES`, `ENOEXEC`); `stamp` is its trimmed stdout, or `stamp failed: <message>` on error; `recorded` is true only when it succeeded with non-empty trimmed output. Without it, when the Makefile has a `ux-evidence-publish:` target: publisher `make`, `stamp` is today's `.qa-artifacts/*/result.json` text, `recorded` is true when that text is non-empty. With neither: `{ publisher: null, stamp: '', recorded: false }`, and `.qa-artifacts` is not read.
- `lib/workshop.ts` `evidenceStamp`: `repoEvidence(worktree).stamp` joined with `evidenceStampOf(...)` as today, so a failed stamp still changes the stamp and never throws.
- `lib/workshop.ts` `publishEvidence(worktree, number, changesScreens: boolean)`: first read `repoEvidence(worktree)` (before publishing, since a publisher may clean up what it uploaded). Publisher `script`: a file without an execute bit is the failure `factory/evidence is not executable`; a stamp that failed is the failure `factory/evidence stamp failed: <message>`; otherwise, only when `recorded` is true, run it with `publish <number>` (`asAuthor(worktree)`, as the `make` call is run today); with nothing recorded the script is not asked to publish. Publisher `make`: run `make ux-evidence-publish PR=<number>` as today. Catch a failing publish and keep its last 20 lines of stderr and stdout as the failure instead of throwing; when both are empty or missing (a silent `exit 1`, a spawn error, the bot token lookup failing), the failure is the error's `message`, so it is never empty. Then post the manifest as today, also inside a try/catch: any error from `publishEvidenceFiles` or its `gh pr comment --attach` callback is added to the failure and the manifest result is null. Then post `evidenceNote(...)` when it is not null, with `repoRecorded` from the earlier `repoEvidence(...).recorded` and the publisher not having failed; if posting that comment fails too (GitHub down, the bot token lookup failing), write the error and the note to stderr with `console.error` and carry on. `publishEvidence` never throws for an evidence problem; its return value stays the manifest's `PublishedEvidence | null`.
- `lib/implement.ts:57`: pass `pr.screenshots.length > 0` as `changesScreens`. `lib/review.ts:110`: the same, keeping the call only when the stamp changed (Design.md decision 9).
- Update the `Workshop` interface comment for both methods, and add an "Evidence" paragraph to `README.md` (under "Repo settings"): the script's two commands, the fallback, and the four outcomes.

**Tests**

- `test/evidence.test.ts`: `evidenceNote` with a failure returns the failure comment containing the text, whatever else is true.
- `test/evidence.test.ts`: nothing posted, nothing recorded, no screens gives the "No screen changes" comment.
- `test/evidence.test.ts`: nothing posted, nothing recorded, screens gives the "no evidence was recorded" comment.
- `test/evidence.test.ts`: posted, or repo-recorded, with no failure gives null.
- `test/build.test.ts`: a fake repo with an executable `factory/evidence` printing `v1` has that text in its evidence stamp and no `.qa-artifacts` is read.
- `test/build.test.ts` (fake `gh`): a `factory/evidence` whose `stamp` prints `v1` and whose `publish` prints an error and exits 1 posts one "Evidence publishing failed" comment holding that output and `publishEvidence` returns instead of throwing.
- `test/build.test.ts`: a non-executable `factory/evidence` posts the "is not executable" failure.
- `test/build.test.ts`: a PR with no screenshots in a repo with no evidence tooling posts the "No screen changes" comment once when opened.
- `test/build.test.ts`: opening a PR whose plan lists screenshots, in a repo with no evidence recorded, posts "This PR changes a screen, but no evidence was recorded." (checks the `changesScreens` wiring in `lib/implement.ts`).
- `test/build.test.ts` (fake `gh`): an executable `factory/evidence` with a non-empty `stamp` and a `publish` that exits 0 is called with `publish <number>` and `GH_TOKEN` set, is used instead of a Makefile `ux-evidence-publish:` target in the same repo, and no extra evidence comment is posted.
- `test/build.test.ts` (fake `gh`): an `evidence.json` naming a file that was never recorded posts "Evidence publishing failed" with that message, and `publishEvidence` returns null instead of throwing.
- `test/build.test.ts`: the fake `publishEvidence` in `buildPr` records its `changesScreens` argument; a review round that re-records evidence passes `true` for a PR with screenshots and `false` for one without (checks `lib/review.ts`).
- `test/build.test.ts`: a `factory/evidence` whose `publish` exits 1 silently posts a failure comment holding the error message, not an empty block.
- `test/build.test.ts`: a `factory/evidence` whose `stamp` prints nothing is never asked to publish.
- `test/build.test.ts`: a `factory/evidence` whose `stamp` exits 1 gives a `stamp failed:` stamp without throwing, and publishing posts "Evidence publishing failed" naming the stamp failure.
- `test/build.test.ts`: a repo with stray `.qa-artifacts/*/result.json` but no Makefile target and no script counts as nothing recorded, and its evidence stamp does not change when that file changes.
- `test/build.test.ts` (fake `gh` and fake `make` on `PATH`): a repo with no `factory/evidence`, a Makefile with `ux-evidence-publish:` and a `.qa-artifacts/c1/result.json` has that file's text in its stamp; publishing runs `make ux-evidence-publish PR=<number>` with `GH_TOKEN` set and posts no extra evidence comment; when that `make` exits 1, "Evidence publishing failed" is posted and `publishEvidence` returns.
- `test/build.test.ts` (fake `gh` that fails every `pr comment`): a publish failure whose note cannot be posted makes `publishEvidence` return null without throwing.

**Screenshots it must match**

- none

**"Done when" items it delivers**

- 9. In a repo with an executable `factory/evidence`, the factory stamps and publishes evidence through that script; a repo without it publishes exactly as today.
- 10. Every PR the factory opens shows what happened to its evidence: the published evidence, a "no screen changes" comment, a "changes a screen but no evidence was recorded" comment, or an "evidence publishing failed" comment with the error; a failed publish never stops the build.

<!-- factory: finished plan for design 7be3f9f387cd6cc371c3e8578de994b4147c5173fd67991d626a5d222d4c7c1c, plan 3ec4b7a0607e6a5ade219a3a863a2c99549a960936c56133fdb5cfc20fd2f19b. Any edit to this file or the design undoes it; run "factory finalize" again. -->
