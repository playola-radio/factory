# 001 — Repo and machine settings

**Who uses it:** whoever runs a factory machine, and the owner of each repo the factory builds in. Today that is one
person, one Mac and five repos (playola, playola-radio-ios, playola-radio-android, marge-web, factory).

**Intent:** the factory stops hard-coding Playola's people, bot account, review bot and evidence tooling. Each repo
says who approves its PRs, which review bot it uses and how it publishes evidence, and the machine says which account
the factory acts as. With none of those settings present, every build behaves exactly as it does today.

**Out of scope (design 002, after the factory machine is switched over):** making the agent prompts and the design
guide repo-neutral; removing the built-in Playola fallbacks so a missing setting becomes an error. Also out of scope:
the settings files in each repo (the owner adds those in each repo's own PR), the launchd names
(`com.playola.factory-*`), the merge method, and blocking a PR over missing evidence.

**Sizes:** 5 repos, one approver and at most one review bot per repo, one bot account per machine, about 10 PRs open
at once across all repos.

## Screens

None: the factory is a command-line tool and changes no screen; marge's `/factory` page is unchanged.

## Decisions

1. **Fallbacks keep today's behaviour.** `deploy/auto-update.sh` moves the running factory to every merged PR of this
   design, before any repo has its settings. So each absent setting means today's value: approver `briankeane`,
   review bot Greptile, bot account `marge-watson`, report server `https://api.marge.playola.fm`, evidence through
   `.qa-artifacts` and `make ux-evidence-publish`.
2. **Two files, split by who owns the setting.** A repo's approver and review bot live in that repo's
   `factory/config.json`, read from the fetched base branch (the same checkout the factory picks designs from), so a
   change takes effect only once merged. The bot account lives in the machine's `~/.factory/settings.json`, because
   the account is signed in to `gh` on that machine. Formats: ApiContract.md.
3. **`afterPush` is tolerated.** playola and playola-radio-ios already have a `factory/config.json` holding only
   `afterPush`, left from an abandoned plan; the factory never read it. Rejecting it would stop both repos' builds
   the moment PR 2 merges, so it is accepted and ignored until design 002.
4. **The approver is the one owner.** Merge approval, which comments count as the owner's, the 👀 acknowledgement and
   the answers given after merging all follow `approver` together; there is no second list.
5. **Review bots are named, not configured.** `reviewBot` is `"greptile"` or `null`. Greptile's details (its login,
   its check name, how its confidence score is read, the comment that asks for another review) stay in the factory.
   The rule "ask again only below 4/5" is the factory's, not the bot's.
6. **No default model setting.** The factory's default Claude model is `opus` and its outside reviewer is the
   `heavy` tier of `outside-voice`, whose own config picks the provider; neither is Playola's choice, and `--model`
   already overrides the first. So `settings.json` has only `githubActor`.
7. **Base branch: `--base`, then the build in progress, otherwise stop.** A manual `factory build` with neither no
   longer guesses `develop` (wrong for every repo whose trunk is `main`, including this one). The watcher always
   passes `--base` from `watch.json`, so unattended builds are unaffected.
8. **Report server, not marge.** Logs, help text and READMEs say "report server". `FACTORY_REPORT_URL` names it;
   `MARGE_API_URL` and marge's address keep working until design 002. The contract moves into `docs/reporting.md`.
9. **Evidence never blocks a PR; it always says what happened** (owner decision, 2026-11-28; blocking may come
   later). Every PR the factory opens shows what happened to its evidence: the evidence itself (the
   repo's own publish comment and/or the factory's "Demo evidence" comment, as today), or else one factory comment:
   no screen changes (the PR's plan lists no screenshots), or changes a screen but no evidence was recorded. A
   publish that fails gets its own comment with the end of the error. A failed publish is reported and the build carries on. After a
   review round, a new status is posted only when the recorded evidence changed.
10. **The evidence script's presence is the switch.** An executable `factory/evidence` replaces the
    `.qa-artifacts` / Makefile probe for that repo; there is no setting naming it.

## Done when

- [ ] Running `factory build <repo>` by hand with no `--base` and no build in progress stops with a message asking for `--base`, instead of building on `develop`.
- [ ] With `FACTORY_REPORT_URL` set, the factory reports to that address; with only `MARGE_API_URL`, or neither, it reports exactly where it does today.
- [ ] `docs/reporting.md` in the factory repo describes everything the factory sends to a report server, so a new report server can be built without opening marge-web.
- [ ] The factory's logs, help text and READMEs call it the report server and give setup steps that fit any repo.
- [ ] In a repo whose `factory/config.json` names an approver, only that person's approval merges a PR and that person's comments are treated as the owner's; a repo without the file still merges on briankeane's approval.
- [ ] In a repo whose config sets `"reviewBot": null`, the factory never asks a review bot to review again and counts every failed check; with `"greptile"` or no config it behaves as today.
- [ ] `factory status <repo>` lists a mistyped key or a wrong value in `factory/config.json` as the reason the repo's designs cannot build, and a build of that repo stops with the same message.
- [ ] With `~/.factory/settings.json` naming a bot account, the factory commits, pushes, opens PRs and replies as that account; without the file, as marge-watson.
- [ ] In a repo with an executable `factory/evidence`, the factory stamps and publishes evidence through that script; a repo without it publishes exactly as today.
- [ ] Every PR the factory opens shows what happened to its evidence: the published evidence, a "no screen changes" comment, a "changes a screen but no evidence was recorded" comment, or an "evidence publishing failed" comment with the error; a failed publish never stops the build.
