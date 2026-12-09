# Auto-merge low-risk pull requests — design

Date: 2026-12-01 (amended 2026-12-06)
Status: implemented on PR #36, pending Greptile re-review. Amended 2026-12-06 after Greptile's review of
PR #36, an owner decision on the central-vs-repo risk boundary, and an adversarial
`outside-voice --tier heavy` consult; the rollout-window decision was settled by the owner on 2026-12-07
(options 1 + 3, see "Per-repo rollout and risk paths"). All 11 "Correctness constraints" + the glob
hardening and the universal built-in set are implemented with a regression test each (full suite green);
the structural side of constraints 5/9 is the owner-approved required-status-checks rollout (step 3).
Remaining: Greptile re-review, then the follow-up `riskFactors` PRs (step 5, to land with #36).

## Amendment log

**2026-12-06.** PR #36 was rebased onto `origin/main` (it was 38 commits behind and conflicting) and
Greptile's first-round review scored it 0/5 with five P1 findings. This amendment folds those five
findings in as hard constraints (see "Correctness constraints"), settles where universal vs
repo-specific risk lives (see "The risk boundary: central vs per-repo"), adds the per-repo starting
risk-path table, and records the owner's decisions: **`autoMerge` stays `true` by default for every
repo**, and a risk-rating *skill* is explicitly **out of scope** here (noted as a possible future
extension under Non-goals).

**2026-12-06 (outside consult).** An adversarial `outside-voice --tier heavy` review of the amended
design against the current code found several wrong-merge paths the first review missed. They are
folded into "Correctness constraints" (now constraints 1–11) and "Glob matcher hardening". The
headline ones: the auto-merge gate keys off `items.length === 0`, which drops bot comments after
`MAX_BOT_ROUNDS` (so it could merge with unaddressed bot threads — gate on `unanswered.length === 0`
instead); `ownerEngaged`/checks pagination needs `hasNextPage` on the `first:` connections, not
`hasPreviousPage`; `reviewBotScore` and the bot's check are not tied to the head being merged (stale
score); a base-branch change on GitHub bypasses risk detection entirely; the glob matcher silently
matches nothing for `{a,b}`/`[a-z]`/sub-path basenames; and `factory/config.json` itself is not a risk
factor, so a PR weakening the gate's own config could auto-merge unseen. The consult also sharpened the
rollout risk (see "Per-repo rollout and risk paths") — **this needs an owner decision before code.**
The full consult is saved at `.context/consult-result.md`.

## Intent and why

Today the factory takes every PR all the way through the review loop and then **stops and waits
for the owner's approval** before merging (`lib/review.ts`, the `github.approved` gate). The owner
reviews and clicks merge on every PR, including small, safe ones.

Marge should merge **low-risk** PRs herself, without waiting for that review, so the owner's
attention is spent only on changes that actually warrant it. "Low-risk" means, above all, a PR that
touches none of a set of risk areas — universally, database migrations and CI/deploy config; and
whatever additional areas each repo names (for Playola, the scheduler). A PR that touches a risk area,
or that never earns the review bot's confidence, keeps today's behavior: it waits for the owner.

The review-bot loop the owner relies on already exists and does not change: Marge answers the bot's
comments, re-requests a review while the score is below 4, and stops re-requesting once it reaches
4. What changes is only the final gate — for a low-risk PR, a review-bot score of 4 or 5 stands in
for the owner's approval.

## Goals

- A low-risk PR in an auto-merge repo merges once the review bot scores it 4 or 5, its checks pass,
  it has no conflicts, and Marge has addressed every comment she can — with no owner action.
- "Risk" is declared as **file-path globs**. A built-in set of **universal** factors (database
  migrations, CI/deploy configuration, and the factory's own `factory/config.json`) applies to every
  repo; each repo adds its own **repo-specific** factors in `factory/config.json`. See "The risk
  boundary: central vs per-repo".
- Auto-merge is **on by default**; a repo opts out with one config key.
- The owner is never surprised: if the owner has engaged with a PR (approved, requested changes, or
  left any comment), Marge does not auto-merge it — she waits, as today.
- Everything else about the review loop (the ≤3 → fix → re-review cycle, the ≥4 → fix-remaining
  behavior, `MAX_BOT_ROUNDS`, waiting on checks, conflict resolution, owner-question answering)
  is unchanged.

## Non-goals

- No change to how PRs are implemented, gated, or opened.
- No semantic/LLM judgment of risk — risk is purely path-glob matching against the PR diff.
- No new "risk score"; the review bot's existing 1–5 confidence score is the only quality signal.
- No re-review is requested at score 4 or 5 (already true today, and preserved).
- **No risk-rating skill (future, deliberately deferred).** A pluggable skill that bundles its own
  `.md` instructions and scripts to judge a diff's risk (e.g. "this migration only adds a nullable
  column → safe") was considered and left out. It is the most expressive option but it reintroduces
  the non-determinism this design rejects, and adds a trust surface (the factory executing
  risk-scoring code to decide an unseen merge). If it is ever built, two rules hold: it is an
  *additive, optional* layer on top of the path-glob factors, never a replacement; and it is
  **fail-safe** — any error, timeout, or uncertainty resolves to high-risk and waits for the owner.

## Anti-goals (what would make this a failure even if it "works")

- Merging a PR that carried a migration, or touched a repo's declared risk area, without the owner.
  A false "low-risk" verdict is the one outcome this feature must not produce; when in doubt it must
  fall back to waiting for the owner.
- Yanking a PR out from under the owner after they've started looking at it.
- A malformed or unreadable config silently enabling auto-merge. As with the existing loader, a
  config error must stop the build, never hand merge authority to a default.

## Constraints

- Config lives in `factory/config.json`, read from the **base branch as GitHub has it**
  (`lib/repoConfig.ts`), so a change takes effect once merged, from the next build/resume. The
  loader already rejects unknown keys and bad values by throwing; new keys follow that rule.
- Risk is judged from the **PR's own diff against base** (per-PR precision), not from the design's
  `ModelChanges.md` (which is per-design and would wrongly flag every PR in a multi-PR design).
- A repo with `reviewBot: null` has no score, so it can never auto-merge regardless of risk or the
  `autoMerge` flag.

### Correctness constraints

Two reviews surfaced eleven ways the gate could wrongly merge a PR: Greptile's first-round review
(PR #36, scored 0/5 — constraints 1–5) and the 2026-12-06 outside consult (constraints 6–11). Each is
a hard constraint; the builder must satisfy all eleven, with a regression test per constraint, before
re-requesting review. They all serve the one anti-goal: never produce a false "low-risk" verdict, and
never merge a PR the owner is engaged with.

1. **Match paths from NUL-delimited diff output, not quoted names.** Git quotes non-ASCII filenames
   (e.g. `"migrations/\303\251.sql"`), and a quoted name never matches `**/migrations/**`, so a risky
   file could slip through as low-risk. `changedPaths` must use `git diff --name-only -z` and split on
   NUL — never parse git's default (quoted) output. Build it with `execFileSync` directly, **not** the
   existing `git()` helper (`lib/workshop.ts:179`), which `.trim()`s its output and would corrupt a
   leading path; drop the single trailing empty string after the final NUL.
2. **Disable rename detection so a move out of a risk area is still seen.** With rename detection,
   `--name-only` lists only a rename's destination, so moving a file *out* of a risk directory is
   invisible to the globs. `changedPaths` must pass `--no-renames` (or list both sides of every
   rename) so the source path is matched too.
3. **Judge risk, score, and checks on the exact commit that will merge.** Changed paths come from the
   local worktree HEAD, but `workshop.merge(number, github.head)` merges the *remote* head. Before
   auto-merging, require `workshop.head(worktree) === github.head`; if they differ, do not auto-merge —
   wait. This also covers the **stale-score** hole (constraint 8): `reviewBotScore` and the bot's check
   are read from the latest bot comment regardless of which commit it reviewed (`lib/workshop.ts:356`),
   so a 4/5 from commit C1 must not authorize merging C2. Tie the score that authorizes the merge to
   the head being merged (e.g. only trust it when the worktree head the bot last reviewed equals
   `github.head`).
4. **Owner engagement must be durable, and truncation detected on the right page edge.** `ownerEngaged`
   must not depend on a bounded window that could drop an early owner action. In `STATE_QUERY`
   (`lib/workshop.ts:162-168`), `reviews`/`comments` use `last:100` (truncation = `hasPreviousPage`),
   while `reviewThreads(first:100)` and each thread's `comments(first:50)` use forward pagination
   (truncation = **`hasNextPage`**, which the current query does not even fetch). The fix must check the
   correct edge on *each* connection — `hasPreviousPage` on the `last:` ones and `hasNextPage` on the
   `first:` ones — and, fail-safe, refuse to auto-merge whenever any of them is truncated (treat an
   un-paged history as possible owner engagement) — or page them fully. Note this also affects
   `items`: `thread.comments.nodes.at(-1)` (`lib/workshop.ts:358,362`) reads comment #50, not the true
   last comment, when a thread is long.
5. **"No checks yet" is not "checks passed."** `github.checks === 'passed'` is also the state right
   after a push, before CI has reported (the loop pushes a fix at score 4–5 and polls immediately, and
   does **not** `await workshop.wait()` after the review-round push at `lib/review.ts:133-134`). The
   gate must not read that transient state as a pass. The recommended, less fragile implementation
   (preferred over "diff the previous head's check names", which fails on the first head, on
   crash/resume where the expected set is empty, and on dependent CI jobs that never ran on the prior
   head): **(a)** always `await workshop.wait()` after a push so CI has a tick to register; **(b)** if
   the repo's base checkout contains CI config (`.github/workflows/*`, `.circleci/*`), treat
   *zero non-bot checks reported* as `pending`, not `passed`; and **(c)** strongly prefer turning on
   required status checks + requiring `mergeStateStatus === 'CLEAN'` at merge (see constraint 9), which
   closes this structurally. A repo with CI config but no checks yet never auto-merges; a genuinely
   no-CI repo (the factory itself, today) gets no check-based safety at all and leans entirely on the
   score, risk, and owner-engagement gates — which is the real reason the factory is the riskiest repo
   to enable, not constraint 5 "biting hardest" there.
6. **Gate on `unanswered.length === 0`, not `items.length === 0`.** At `lib/review.ts:85-88`, `items`
   is `unanswered.filter(i => i.fromOwner || botsToo)`; once `botsToo` is false (after `MAX_BOT_ROUNDS`)
   it drops all bot comments. The auto-merge gate currently sits inside `items.length === 0`, so a PR
   with unresolved bot review threads still open can auto-merge once the rounds are spent. Gate
   auto-merge on there being no unanswered comments from anyone (`unanswered.length === 0`), so leftover
   bot threads hold the PR for the owner rather than merging unseen.
7. **Protect the factory's own control plane.** A PR that edits `factory/config.json` (the approver,
   `autoMerge`, `riskFactors` themselves) or `factory/evidence` (an executable the build runs,
   `lib/workshop.ts:312`) must never auto-merge — otherwise a PR can weaken the gate that is judging it.
   Add a risk factor matching `factory/config.json` and `factory/evidence` (do **not** glob
   `factory/**` wholesale: `markDesignBuilt` moves `factory/ready/<d>` → `factory/done/<d>` on the final
   PR of every design, so a blanket `factory/**` would flag every PR). This belongs in the factory
   repo's own config and should also be considered as a universal built-in keyed on `**/factory/config.json`.
8. **Don't trust a stale bot score or a masked bot check.** Covered by constraint 3 for the score. For
   the bot's *check*: `failedChecks` strips the bot's own check (`lib/workshop.ts:350`) and `checks` is
   derived from `failedChecks` (`:376`), so a *failing* Greptile check reports `passed`. That is
   intended for the loop generally, but the auto-merge decision must rely on the score of the reviewed
   head (constraint 3), not on the masked check. Also switch the check-conclusion test from a denylist
   to an allowlist (only `SUCCESS`/`NEUTRAL`/`SKIPPED` pass) so an unhandled/`null` conclusion on a
   `COMPLETED` check is treated as not-passed, fail-safe.
9. **A base-branch change on GitHub must block auto-merge.** `STATE_QUERY` fetches no `baseRefName`/
   `baseRefOid`, and `gh pr merge --match-head-commit` guards only the head. If the PR is retargeted on
   GitHub (e.g. `develop` → `main`), `changedPaths(worktree, claim.base)` still diffs the old base — a
   tiny safe diff — while GitHub merges the whole new-base delta unseen, and this does not set
   `ownerEngaged` or change the head. Fetch `baseRefName`/`baseRefOid`, require
   `github.baseRefName === claim.base` before auto-merging, and diff against the exact base commit
   (fetching `origin/<base>` if needed; fail-safe if missing). The residual TOCTOU gap between reading
   state and `merge` (an owner comment, a check flip, a lower score, a base change landing in the
   window) is only fully closable at the GitHub boundary: require status checks + require
   `mergeStateStatus === 'CLEAN'` (or at least `MERGEABLE`/`CLEAN`) at merge, which also addresses
   constraint 5.
10. **Handle drafts and `mergeable: 'UNKNOWN'`.** `STATE_QUERY` does not fetch `isDraft`; auto-merging a
    PR the owner converted to Draft to pause it crashes the build (GitHub rejects it) and parks the repo
    for the cooldown. And `conflicts: pr.mergeable === 'CONFLICTING'` (`lib/workshop.ts:375`) treats
    GitHub's transient `UNKNOWN` (common right after a push) as not-conflicting, risking a premature
    merge attempt. Query `isDraft` and never auto-merge a draft; treat `mergeable: 'UNKNOWN'` like
    `pending` and wait.
11. **Non-owner human reviewers are currently invisible.** `ownerEngaged`, `verdict`, and `comments`
    filter strictly to `config.approver` (`lib/workshop.ts:353-370`), so a `CHANGES_REQUESTED` review or
    a "do not merge" comment from any other human (or the owner on a second account) neither appears in
    `items` nor sets `ownerEngaged`, and the PR auto-merges anyway. For a solo-owner repo this is
    tolerable, but the gate should at minimum **not auto-merge when any human has requested changes**
    (any `CHANGES_REQUESTED` review, not just the approver's). Decide with the owner whether to widen
    engagement to all human reviewers; default to the safe reading.

### The risk boundary: central vs per-repo

Risk factors come from two places, and the split is deliberate:

- **Universal factors live centrally, in factory code** — a `BUILTIN_RISK_FACTORS` array in
  `lib/risk.ts` (generalizing today's single `BUILTIN_MIGRATION_FACTOR`). These are changes that are
  high-risk *in any repo*, applied to every repo on top of its own config and not removable by config:
  - **database migrations** — `**/migrations/**` (the consult notes this misses `**/alembic/versions/**`,
    `**/prisma/schema.prisma`, and case variants like `Migrations/`; the builder confirms which the five
    repos actually use and widens the glob set accordingly — fail-safe toward over-matching).
  - **CI/deploy configuration** — the files that decide how code is built, tested, and shipped. Prefer
    broad globs: `**/.github/**` (not just `workflows/**` — composite actions under `.github/actions/**`
    and `CODEOWNERS` matter too), `**/.circleci/**`, and the deploy manifests each repo actually uses.
    The consult flagged that narrow globs silently miss real files: `**/Dockerfile` misses
    `Dockerfile.prod`/`docker-compose.yml`, `**/render.yaml` misses `render.yml`, `**/fly.toml` misses
    `fly.*.toml`. The builder confirms the exact list against all five repos (CircleCI in Playola,
    GitHub Actions elsewhere, launchd `**/*.plist` + `**/auto-update.sh` in marge-bot, `**/render.yaml`,
    Dockerfiles) — fail-safe: prefer a glob that over-matches a config file to one that misses a deploy
    path.
  - **factory control plane** — `**/factory/config.json` (constraint 7), so no PR weakens the gate's own
    approver/`autoMerge`/`riskFactors` unseen.
  Dependency manifests/lockfiles were considered for this set and **left per-repo** — a repo that
  wants them adds them to its own `riskFactors`.

**Glob matcher hardening (required before any of the above is trustworthy).** The consult found
`globToRegExp` (`lib/risk.ts:5-23`) silently matches *nothing* for several common patterns, and
`readRepoConfig` accepts them without error — so a repo author (or the built-in list) can write a glob
that looks right and guards nothing:
  - `{a,b}` brace alternation and `[a-z]` char classes are escaped to literals (`:20`) → zero matches.
    Either support them, or have `readRepoConfig` **reject** unsupported glob syntax so a bad glob fails
    loudly instead of silently passing risky files.
  - Patterns are anchored `^…$` with no implicit `**/`, so a basename like `*.plist`, `auto-update.sh`,
    or `requirements*` matches only at the repo root and misses `scripts/auto-update.sh`,
    `launchd/x.plist`, `backend/requirements.txt`. Every basename factor (built-in and per-repo, and the
    table below) must be written `**/<name>`.
  - `**` compiles to `.*` without the `/s` (dotAll) flag, so a path containing a newline (which `-z`
    preserves) escapes `**/migrations/**`. Add the `s` flag.
  - Matching is case-sensitive; decide whether that's intended for the universal set (e.g. `Dockerfile`
    vs `dockerfile`).
  The matcher and the loader's validation are a correctness prerequisite for this feature, not polish:
  a silent zero-match glob is exactly the "false low-risk" anti-goal.
- **Repo-specific factors live in each repo's `factory/config.json` `riskFactors`** — the domain risk
  that varies by repo (Playola's scheduler/payments/auth, marge-bot's state-db/identity/money, etc.).
  These are the starting points in the per-repo table below and ship as follow-up PRs, one per repo.

Why code, not a central data file or an `.md`: the universal set changes rarely, the factory ships on
the next install, and a typed constant cannot be half-broken the way a parsed data/markdown file can —
the same reasoning that kept repo-specific risk in validated JSON rather than an `.md`.

## Approaches

**Chosen — uniform path-glob risk check, gating at the "nothing left to fix" point.**
Risk factors (universal built-ins — migrations, CI/deploy, `factory/config.json` — plus per-repo
factors) are path globs. A PR is low-risk when its
diff against base matches **none** of them. In `watchPr`, at the point where Marge has run out of
addressable comments and would otherwise sit waiting for the owner, she instead auto-merges when the
repo allows it, the PR is low-risk, the bot score is ≥ 4, and the owner has not engaged. This
insertion point is what makes the behavior fall out cleanly: it guarantees remaining comments are
fixed first (gating on `unanswered.length === 0`, constraint 6), respects `MAX_BOT_ROUNDS`, uses the
score of the reviewed head (constraints 3, 8), and leaves the owner-approval path untouched.

Alternatives considered and dropped:

- **Semantic/LLM risk judgment** against the diff — more flexible, but unpredictable, and a wrong
  call is costly precisely because the PR merges unseen. Determinism matters more than nuance here.
- **A separate `RISK.md`** file — risk paths are structured data; JSON is validated by the existing
  loader, whereas markdown would need fragile parsing.
- **`ModelChanges.md` as the migration signal** — per-design, not per-PR; the diff is both more
  precise and already available in the worktree.
- **Opt-in auto-merge** — the owner wants it on by default.
- **Replacing the `github.approved` gate directly** — would let a PR merge with unanswered bot
  comments still outstanding; gating at the "nothing left to fix" point avoids that.

## The design

### Config (`lib/repoConfig.ts`, `RepoConfig`)

Two new keys in `factory/config.json`, both optional:

```json
{
  "approver": "briankeane",
  "reviewBot": "greptile",
  "autoMerge": true,
  "riskFactors": [
    { "name": "scheduler", "paths": ["app/scheduler/**", "lib/cron/**"], "note": "Changes to how or when shows are scheduled." }
  ]
}
```

- `autoMerge`: boolean, **default `true`**. `false` opts the repo out of auto-merge entirely.
- `riskFactors`: array of `{ name: string, paths: string[], note?: string }`, default `[]`.
  `name` is a short label; `paths` are globs matched against PR-diff paths; `note` is the
  plain-language reason Marge cites when she holds a PR for the owner.
- The **universal built-in factors** (`BUILTIN_RISK_FACTORS` in `lib/risk.ts`: database migrations
  and CI/deploy configuration) are added to every repo's effective factor list in code, not written
  in any config file and not removable by config. `effectiveRiskFactors(config)` returns
  `[...BUILTIN_RISK_FACTORS, ...config.riskFactors]`. See "The risk boundary: central vs per-repo"
  for the set and "Left to the builder" for confirming the exact globs against the five repos.
- Validation extends the existing style: `autoMerge` must be a boolean; `riskFactors` must be an
  array of objects with a non-empty string `name`, a non-empty array of non-empty string `paths`,
  and an optional string `note`. Each entry must **reject unknown keys** (e.g. a `path`/`notes` typo)
  the same way the top level does, and reject whitespace-only `name`/`paths` strings — otherwise a
  typo'd factor silently guards nothing (consult #12). Per "Glob matcher hardening", the loader should
  also reject glob syntax the matcher does not support, so a bad glob fails loudly. Any violation
  throws the same kind of `factory/config.json: …` error the loader already produces, so
  `factory status` lists it and `factory build` stops before claiming a design. Update `KEYS` and the
  `ALLOWED` message.

### Risk detection

Add a workshop method to list the PR's changed paths against base, e.g.
`changedPaths(worktree: string, base: string): string[]` built on
`git diff --name-only -z --no-renames origin/<base>...HEAD` and split on NUL — the `-z --no-renames`
are required by constraints 1 and 2 above, not optional polish, and `origin/<base>` (fetched/refreshed,
not a stale local ref) is the base GitHub will actually merge against (constraint 9). A PR is
**low-risk** when no changed path matches any glob of any effective risk factor; otherwise it is
**high-risk**, and Marge records which factor(s) it tripped (by `name`/`note`) for the owner-waiting
event. Per constraints 3 and 9, the gate must only trust this result when the worktree HEAD equals the
remote head being merged **and** the PR's GitHub base still equals `claim.base`.

Glob matching uses the existing in-repo `globToRegExp`/`globMatches` (`lib/risk.ts`) — the repo has
zero runtime dependencies, so there is no library to reuse. That matcher must first get the hardening
fixes above (brace/char-class handling or loud rejection, implicit `**/` or required `**/` prefixes,
the `/s` flag, case decision); it supports `**`, `*`, and `?` against POSIX-style repo-relative paths.

### Merge gate (`lib/review.ts`, `watchPr`)

- The existing owner-approval branch (`github.approved && checks passed && !conflicts → merge`) is
  **unchanged**: if the owner approves at any point, the PR merges immediately as it does today.
- At the point where there is **nothing left to address** and no failed checks and no conflicts —
  today's "wait for the owner" branch — insert an auto-merge check. "Nothing left to address" must
  mean `unanswered.length === 0` (no unanswered comment from anyone), **not** `items.length === 0`,
  which drops bot comments after `MAX_BOT_ROUNDS` (constraint 6). Marge auto-merges (same
  `workshop.merge(number, head)` path) only when **all** hold:
  1. the repo's `autoMerge` is true,
  2. the repo has a review bot and `reviewBotScore` is `>= 4` (`RE_REVIEW_BELOW` reused as the bar),
     where that score was the bot's verdict on the exact head being merged (constraints 3, 8),
  3. checks genuinely pass — the expected checks have appeared and finished and `github.checks ===
     'passed'`, read **directly from `PullRequestState`** (not the round-local `failedChecks`, forced
     empty after `MAX_BOT_ROUNDS`). A bare `passed` before CI has reported must not count (constraint 5);
     a repo with CI config but zero checks reported is `pending`; prefer `mergeStateStatus === 'CLEAN'`
     with required status checks (constraint 9),
  4. the PR is low-risk (diff matches no risk factor), **and** the worktree HEAD equals the remote head
     being merged, **and** the PR's GitHub base still equals `claim.base` (constraints 3, 9 — otherwise
     the risk verdict is about a different commit or a different base),
  5. no owner or other human is engaged: `!github.ownerEngaged` (durable, per constraint 4) **and** no
     human has a `CHANGES_REQUESTED` review (constraint 11),
  6. the PR is not a draft and `mergeable` is not `UNKNOWN` (constraint 10 — treat both like `pending`
     and wait).
  Otherwise she waits for the owner exactly as today.
- After an auto-merge, discard the worktree as the approved path does. There are no owner questions
  to answer in this case (condition 5 guarantees the owner left none).

This placement guarantees "fix the remaining changes without asking for a re-review, then merge":
Marge only reaches the gate once there are no unanswered comments, and no re-review is requested at
score ≥ 4 (existing behavior at `review.ts` where re-review fires only below 4).

### Owner-engagement signal

Condition 5 needs "has the owner *ever* engaged with this PR — approved, requested changes, or left
any comment?" This must be a **durable** signal, and it **cannot be derived from `github.items`**:
`pullRequestState` filters review threads to unresolved ones whose last comment is not Marge's, so
the moment Marge replies to an owner's line comment that thread drops out of `items`, and owner
review-thread comments are never recorded in `review.answered` either. Reading engagement from
`items` would therefore auto-merge a PR the owner is actively reviewing the instant Marge answers
them — exactly the anti-goal.

Instead, extend `pullRequestState` to compute an `ownerEngaged: boolean` from the raw GitHub data,
true if **any** of these exist from the approver, regardless of thread resolution or who replied
last: an approval review, a changes-requested review, a top-level PR comment, or a review-thread
comment. (`approved` already covers the approval case and routes to the owner-approval merge branch;
`ownerEngaged` is what blocks *auto*-merge for the other cases.) Condition 5 is simply
`!github.ownerEngaged`.

Per constraint 4, this signal must be **durable across a long comment history**: it cannot be rebuilt
from a `last: 100` window, because an early owner comment would fall off after 100 later comments and
the PR could then auto-merge. Either page the full history for each source, or — fail-safe — treat any
`hasPreviousPage: true` on any of these connections as possible owner engagement and refuse to
auto-merge (wait for the owner). An un-paged history is never read as "owner absent."

## Left to the builder

- **Exact universal glob set (`BUILTIN_RISK_FACTORS`).** Confirm the globs against all five repos,
  not just Playola: the migrations glob must match Playola's Sequelize directory; the CI/deploy globs
  must match each repo's real CI and deploy files (CircleCI in Playola, GitHub Actions in marge-web /
  marge-bot / playola-radio-ios, launchd `*.plist` + `auto-update.sh` in marge-bot, `render.yaml`,
  Dockerfiles). Keep each broad enough to be safe, specific enough not to flag unrelated files; treat
  a miss as fail-safe (flag as risky rather than let a CI/deploy or migration change through). Note
  the factory repo has **no** CI workflows today, so its CI/deploy glob matches nothing there yet, and
  it has no CI checks at all — so it gets no check-based safety and leans entirely on the score, risk
  (including constraint 7's `factory/config.json` guard), and owner-engagement gates. That, not
  constraint 5, is why the factory is the riskiest repo to turn on.
- **Glob matcher hardening** (constraints in "Glob matcher hardening" above). The matcher is the
  in-repo `globToRegExp` — the repo has zero runtime deps, so there is nothing to reuse. Fix the
  brace/char-class, basename-anchoring, `/s`, and case issues, or reject unsupported syntax loudly in
  `readRepoConfig`.
- **Threading config into the gate — already done.** `watchPr` reaches the two decisions through
  workshop methods (`workshop.autoMergeEnabled()`, `workshop.riskFactors()`, plus `workshop.head`,
  `workshop.changedPaths`); no `RepoConfig` parameter is needed. New state the constraints require
  (`baseRefName`, `baseRefOid`, `isDraft`, per-connection page info) is added to `STATE_QUERY` and the
  `PullRequestState` shape.
- **Hold-reason visibility (nice-to-have, do not expand the contract).** It's useful for the
  owner-waiting event to name why a PR was held (tripped risk factor, score < 4, auto-merge off,
  owner engaged). Carry the reason only if the existing event/store shape already allows a detail
  payload; **do not** change `docs/reporting.md` or the report-server contract for this. If it
  doesn't fit cheaply, put the reason in the log and leave the event as today's bare type.
- Follow the repo's existing test conventions: unit-test config validation (new keys, each error),
  risk matching (match/no-match, each built-in universal factor — migration *and* CI/deploy — and a
  per-repo factor), and the `watchPr` gate (auto-merge fires; held when high-risk / score < 4 /
  autoMerge off / owner engaged; owner-approval path still merges). Add a regression test per
  correctness constraint: a quoted non-ASCII migration path is still caught (1); a rename *out* of a
  risk area is still caught (2); a worktree-head≠remote-head holds the merge, and a 4/5 on an earlier
  commit does not authorize merging a later one (3, 8); an owner comment behind a truncated page still
  blocks auto-merge, checking the right page edge per connection (4); `checks === 'passed'` before the
  expected checks have reported does not merge (5); a PR with unresolved bot threads after
  `MAX_BOT_ROUNDS` does not auto-merge (6); a PR touching `factory/config.json` does not auto-merge (7);
  a retargeted base blocks auto-merge (9); a draft and `mergeable: 'UNKNOWN'` both wait (10); a
  non-approver `CHANGES_REQUESTED` blocks auto-merge (11). Match the style already in `test/`.

## Per-repo rollout and risk paths

`autoMerge` defaults to `true` for every repo (owner's decision, 2026-12-06), so the moment this ships
every repo is eligible to auto-merge low-risk PRs, running on the universal built-ins alone
(migrations + CI/deploy + `factory/config.json`) until its own `riskFactors` land.

**The rollout window the consult sharpened — owner decision made 2026-12-07.** Because `readRepoConfig`
rejects unknown keys, a repo **cannot** land `riskFactors` in its `factory/config.json` until *this*
PR's parser ships. So the order is forced: ship #36 first, then land the per-repo configs — there is
necessarily a window in which production-deploying repos (marge-web via `deploy-production.yml`;
marge-bot live within ~2 min via `auto-update.sh`) are eligible to auto-merge low-risk PRs with no
repo-specific guards. Two further wrinkles: (a) `RepoConfig` is read once per design and frozen in the
`realWorkshop` closure for a whole multi-PR `buildDesign`, so landing `autoMerge: false` or new
`riskFactors` on a base branch does **not** stop an in-flight build — it keeps using the old config;
and (b) every newly onboarded repo starts at `autoMerge: true` with zero repo-specific factors. The
score ≥ 4, checks, no-conflict, owner-not-engaged, and `factory/config.json` gates still apply in the
window.

**Decision (owner, 2026-12-07): options 1 + 3.** `autoMerge` default stays `true` (no per-repo opt-out;
option 2 declined).
  1. **Land the prod repos' `riskFactors` PRs in the same sitting** as #36 (immediately after it
     merges, since the parser must exist first), so the exposed window is minutes, not days. This is
     the priority follow-up work.
  3. **Turn on required status checks** on each production default branch (marge-web `main`, marge-bot
     `main`) as part of the rollout — this also closes constraints 5 and 9 structurally and costs
     nothing. No org default branch has branch protection today, so the factory gate is currently the
     *only* safety.

The table below is **starting points**, confirmed with the owner in each repo's follow-up PR, not part
of this PR. Entries already covered by the universal built-ins (migrations, `.github/**`/`.circleci/**`,
deploy manifests, `factory/config.json`) are omitted. Per "Glob matcher hardening", every basename
factor is written with a leading `**/` so it matches in subdirectories, not just the repo root.

| Repo | Base | Deploys on merge | Candidate repo-specific `riskFactors` |
|---|---|---|---|
| playola | `develop` | staging only | `server/src/db/models/**`, `server/src/db/associations.ts`, scheduler/airtime paths ("the scheduler"), payments paths, `server/src/api/middleware/**` (auth), `**/package-lock.json`/lockfiles |
| marge-web | `main` | **production** | `server/src/db/**`, auth/sign-in paths, `**/package-lock.json`/lockfiles |
| marge-bot | `main` | **production (~2 min)** | `services/state_db.py`, `services/state_stores/**`, `services/google_connect/**`, `services/config_store.py`, `identity/**`, `services/song_acquire/**`, `services/ynab_cli.py` (money), `**/requirements*.txt` |
| factory | `main` | nothing (CLI) | `lib/review.ts`, `lib/workshop.ts`, `lib/repoConfig.ts`, `lib/risk.ts` (the merge gate itself) — on top of the universal `factory/config.json` guard |
| playola-radio-ios | `develop` | nothing automatic | (to be determined with owner) |

Only `playola` has a `factory/config.json` today (`afterPush` + `skills: ["ux-evidence"]`); the others
are on defaults. The follow-up PRs add a `riskFactors` array to each repo's config on its base branch.
(`**/auto-update.sh` and `**/*.plist` for marge-bot are CI/deploy — they belong in the universal
built-ins, not this table.)

### Related pipelines (context, out of scope here)

Two other merge pipelines live in the marge-bot repo and are **not** changed by this work, but the
owner may want to align them later: `spawn_pr.py` (gated by a flat `auto_merge_owners`/`auto_merge_repos`
flag; production sets neither, so it never merges) and `spawn_health_fix.py` (already auto-merges into
marge-bot `main` at Greptile ≥ 4 **with no risk gate** — i.e. into the live bot). Giving
`spawn_health_fix.py` the same risk gate, reading the same `factory/config.json` shape from Python,
is the natural follow-on once this design settles.
