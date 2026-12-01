# Auto-merge low-risk pull requests — design

Date: 2026-12-01
Status: approved (pending builder check)

## Intent and why

Today the factory takes every PR all the way through the review loop and then **stops and waits
for the owner's approval** before merging (`lib/review.ts`, the `github.approved` gate). The owner
reviews and clicks merge on every PR, including small, safe ones.

Marge should merge **low-risk** PRs herself, without waiting for that review, so the owner's
attention is spent only on changes that actually warrant it. "Low-risk" means, above all, a PR that
carries no database migration; each repo can name its own additional risk areas (for Playola, the
scheduler). A PR that touches a risk area, or that never earns the review bot's confidence, keeps
today's behavior: it waits for the owner.

The review-bot loop the owner relies on already exists and does not change: Marge answers the bot's
comments, re-requests a review while the score is below 4, and stops re-requesting once it reaches
4. What changes is only the final gate — for a low-risk PR, a review-bot score of 4 or 5 stands in
for the owner's approval.

## Goals

- A low-risk PR in an auto-merge repo merges once the review bot scores it 4 or 5, its checks pass,
  it has no conflicts, and Marge has addressed every comment she can — with no owner action.
- "Risk" is declared as **file-path globs**. A built-in glob covers database migrations for every
  repo; each repo adds its own factors in `factory/config.json`.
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

## Approaches

**Chosen — uniform path-glob risk check, gating at the "nothing left to fix" point.**
Risk factors (migrations built-in, plus per-repo factors) are path globs. A PR is low-risk when its
diff against base matches **none** of them. In `watchPr`, at the point where Marge has run out of
addressable comments and would otherwise sit waiting for the owner, she instead auto-merges when the
repo allows it, the PR is low-risk, the bot score is ≥ 4, and the owner has not engaged. This
insertion point is what makes the behavior fall out cleanly: it guarantees remaining comments are
fixed first, respects `MAX_BOT_ROUNDS`, uses the latest score, and leaves the owner-approval path
untouched.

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
- A **built-in migration factor** is added to every repo's effective factor list by the loader
  (not written in the file). Proposed default: `{ name: "database migration", paths: [<migration
  globs>] }`. See "Left to the builder" for the exact glob — it must match Playola's Sequelize
  migrations directory.
- Validation extends the existing style: `autoMerge` must be a boolean; `riskFactors` must be an
  array of objects with a non-empty string `name`, a non-empty array of non-empty string `paths`,
  and an optional string `note`. Any violation throws the same kind of `factory/config.json: …`
  error the loader already produces, so `factory status` lists it and `factory build` stops before
  claiming a design. Update `KEYS` and the `ALLOWED` message.

### Risk detection

Add a workshop method to list the PR's changed paths against base, e.g.
`changedPaths(worktree: string, base: string): string[]` built on
`git diff --name-only <base>...HEAD` (mirroring the existing `linesChanged`/diff helpers). A PR is
**low-risk** when no changed path matches any glob of any effective risk factor; otherwise it is
**high-risk**, and Marge records which factor(s) it tripped (by `name`/`note`) for the owner-waiting
event.

Glob matching: support `**`, `*`, and `?` against POSIX-style repo-relative paths. Reuse a matcher
the repo already depends on if one exists; otherwise a small, well-tested matcher in-repo (no new
dependency without need — see "Left to the builder").

### Merge gate (`lib/review.ts`, `watchPr`)

- The existing owner-approval branch (`github.approved && checks passed && !conflicts → merge`) is
  **unchanged**: if the owner approves at any point, the PR merges immediately as it does today.
- At the point where there is nothing left to address and no failed checks and no conflicts —
  today's "wait for the owner" branch — insert an auto-merge check. Marge auto-merges (same
  `workshop.merge(number, head)` path) when **all** hold:
  1. the repo's `autoMerge` is true,
  2. the repo has a review bot and `reviewBotScore` is `>= 4` (`RE_REVIEW_BELOW` reused as the bar),
  3. `github.checks === 'passed'` — checked **directly against `PullRequestState`**, not via the
     round-local `failedChecks` (which is forced empty once `MAX_BOT_ROUNDS` is spent and would mask
     a genuinely failing non-bot check),
  4. the PR is low-risk (diff matches no risk factor),
  5. the owner has not engaged (see "Owner-engagement signal" — a durable check, not the transient
     `items` list).
  Otherwise she waits for the owner exactly as today.
- After an auto-merge, discard the worktree as the approved path does. There are no owner questions
  to answer in this case (condition 4 guarantees the owner left none).

This placement guarantees "fix the remaining changes without asking for a re-review, then merge":
Marge only reaches the gate once her addressable-comment list is empty, and no re-review is
requested at score ≥ 4 (existing behavior at `review.ts` where re-review fires only below 4).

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

## Left to the builder

- **Exact migration glob default.** Confirm Playola's migrations directory (Sequelize) and set the
  built-in factor's `paths` to match it; keep it broad enough to be safe but specific enough not to
  flag unrelated files. This is verifiable from the Playola repo; treat a miss as fail-safe (flag as
  risky rather than miss a migration).
- **Glob matcher.** Check `package.json` for an existing matcher dependency; prefer it. Only add a
  dependency if none fits and an in-repo matcher would be more error-prone than a vetted library.
- **Threading config into the gate.** `watchPr` does not currently receive `RepoConfig` (it's
  captured in the `realWorkshop` closure). Thread it into `watchPr`'s signature, or expose the two
  decisions through workshop methods (e.g. `autoMergeEnabled()`, `isLowRisk(worktree, base)`).
  Either is fine; it's mechanical, but settle it before planning since it touches callers.
- **Hold-reason visibility (nice-to-have, do not expand the contract).** It's useful for the
  owner-waiting event to name why a PR was held (tripped risk factor, score < 4, auto-merge off,
  owner engaged). Carry the reason only if the existing event/store shape already allows a detail
  payload; **do not** change `docs/reporting.md` or the report-server contract for this. If it
  doesn't fit cheaply, put the reason in the log and leave the event as today's bare type.
- Follow the repo's existing test conventions: unit-test config validation (new keys, each error),
  risk matching (match/no-match, built-in migration factor, per-repo factor), and the `watchPr` gate
  (auto-merge fires; held when high-risk / score < 4 / autoMerge off / owner engaged; owner-approval
  path still merges). Match the style already in `test/`.
