# Auto-merge low-risk pull requests Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let Marge merge low-risk PRs (those whose diff touches no risk path) once the review bot scores them ≥4, without waiting for the owner's approval.

**Architecture:** Risk is declared as path globs — a built-in migration factor every repo gets, plus per-repo factors in `factory/config.json`. In `watchPr`, at the point where Marge has run out of addressable comments and would otherwise wait for the owner, she auto-merges instead when the repo opts in, the bot score is ≥4, checks pass, there are no conflicts, the PR is low-risk, and the owner has never engaged. The owner-approval merge path is unchanged.

**Tech Stack:** TypeScript on Node 24 (ESM, `.ts` run directly), `node --test`, `gh` CLI. No third-party dependencies — the repo has none; the glob matcher is written in-repo.

**Spec:** `docs/superpowers/specs/2026-12-01-auto-merge-low-risk-prs-design.md`

## Global Constraints

- No new runtime dependencies. The repo has zero dependencies; keep it that way (glob matcher is in-repo).
- Config errors throw, never fall back to a default — a malformed `factory/config.json` must stop the build, matching the existing loader (`lib/repoConfig.ts`).
- Risk is judged from the PR's own diff against base (`git diff --name-only <base>...HEAD`), never from `ModelChanges.md`.
- `reviewBot: null` repos can never auto-merge (there is no score).
- `autoMerge` defaults to `true` (on by default, opt-out).
- Re-review bar stays 4 (`RE_REVIEW_BELOW`); reuse it as the auto-merge score bar.
- Match existing code and test style: all-method `Workshop` interface, `node:test` + `node:assert/strict`, `.ts` imports with extensions.

## Review Focus

- **Owner engaged via a thread Marge already replied to or that is resolved** — must still count as engagement (durable `ownerEngaged`), so a mid-review PR is never auto-merged. *(Task 3 test.)*
- **A non-bot check failing while the bot score is ≥4 and bot rounds are spent** — must NOT auto-merge; the gate checks `github.checks === 'passed'` directly, not the round-local `failedChecks`. *(Task 4 test.)*
- **`autoMerge: true` but `reviewBot: null`** — must NOT auto-merge (no score). *(Task 4 test.)*
- **A glob boundary** — `migrations` as a path segment matches `**/migrations/**` but a file named `migrations.md` at the root does not. *(Task 2 test.)*
- **A malformed `riskFactors` entry** (missing `name`, non-array `paths`, empty `paths`, non-string `note`) — must throw the loader's `factory/config.json: …` error. *(Task 1 test.)*

---

### Task 1: Config — `autoMerge` and `riskFactors`

**Files:**
- Modify: `lib/repoConfig.ts`
- Test: `test/repoConfig.test.ts`

**Interfaces:**
- Consumes: nothing new.
- Produces:
  - `export interface RiskFactor { name: string; paths: string[]; note?: string }`
  - `RepoConfig` gains `autoMerge: boolean` and `riskFactors: RiskFactor[]`.
  - Defaults when absent: `autoMerge: true`, `riskFactors: []`.

- [ ] **Step 1: Write the failing tests** in `test/repoConfig.test.ts`
  - Update the shared `DEFAULTS` to include `autoMerge: true, riskFactors: []`, and update the `ALLOWED` regex to the new allowed-keys message (below). These make the existing default/`afterPush`/key tests assert the new shape.
  - `'a repo with no config file gets autoMerge on and no risk factors'`: `readRepoConfig(checkout())` deep-equals `DEFAULTS`.
  - `'autoMerge can be turned off'`: `read({ autoMerge: false })` has `autoMerge === false`.
  - `'risk factors are parsed with an optional note'`: `read({ riskFactors: [{ name: 'scheduler', paths: ['app/scheduler/**'], note: 'n' }] })` deep-equals the same array; and an entry with no `note` round-trips with `note` absent.
  - Validation (each asserts `assert.throws(() => read(x), /factory\/config\.json:/)`): `autoMerge: 'yes'`; `riskFactors: 'x'` (not array); `riskFactors: [{ paths: ['a'] }]` (no name); `riskFactors: [{ name: 'x', paths: 'a' }]` (paths not array); `riskFactors: [{ name: 'x', paths: [] }]` (empty paths); `riskFactors: [{ name: 'x', paths: [''] }]` (empty path string); `riskFactors: [{ name: 'x', paths: ['a'], note: 5 }]` (note not string).

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/repoConfig.test.ts`
Expected: FAIL (new keys unknown / default shape mismatch).

- [ ] **Step 3: Implement in `lib/repoConfig.ts`**
  - Add `RiskFactor` interface and the two `RepoConfig` fields.
  - Add `'autoMerge'` and `'riskFactors'` to `KEYS`; rewrite `ALLOWED` to: `Allowed keys: "approver" (a GitHub login), "reviewBot" ("greptile" or null), "autoMerge" (true or false), "riskFactors" (an array of { name, paths, note? }), "afterPush" (ignored).`
  - Destructure `autoMerge = true` and `riskFactors = []` alongside the existing defaults.
  - Validate: `autoMerge` must be `typeof === 'boolean'`; `riskFactors` must be an array where each entry is a non-null non-array object with a non-empty-string `name`, an array `paths` of one-or-more non-empty strings, and `note` either absent or a string. Each failure throws via the existing `invalid(...)` helper.
  - Return the two new fields in the config object (both default and file paths).

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/repoConfig.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add lib/repoConfig.ts test/repoConfig.test.ts
git commit -m "feat: parse autoMerge and riskFactors from repo config"
```

---

### Task 2: Risk matching — `lib/risk.ts`

**Files:**
- Create: `lib/risk.ts`
- Test: `test/risk.test.ts`

**Interfaces:**
- Consumes: `RiskFactor`, `RepoConfig` from `./repoConfig.ts` (Task 1).
- Produces:
  - `export function globMatches(filePath: string, glob: string): boolean` — POSIX-style repo-relative paths; supports `**` (any path segments incl. `/`), `*` (within a segment, no `/`), `?` (one non-`/` char).
  - `export const BUILTIN_MIGRATION_FACTOR: RiskFactor` — `{ name: 'database migration', paths: ['**/migrations/**'] }`. **Builder: confirm this glob matches Playola's Sequelize migrations directory; widen (e.g. add `db/migrate/**`) only if that repo needs it. A miss must fail safe toward "risky", so prefer broader.**
  - `export function effectiveRiskFactors(config: RepoConfig): RiskFactor[]` — `[BUILTIN_MIGRATION_FACTOR, ...config.riskFactors]`.
  - `export function riskFactorsTripped(paths: string[], factors: RiskFactor[]): RiskFactor[]` — the factors with at least one `glob` matching at least one `path`.

- [ ] **Step 1: Write the failing tests** in `test/risk.test.ts`
  - `globMatches`: `('app/migrations/001.ts', '**/migrations/**')` → true; `('migrations.md', '**/migrations/**')` → false (boundary, Review Focus); `('app/scheduler/x.ts', 'app/scheduler/**')` → true; `('app/scheduler.ts', 'app/scheduler/**')` → false; `('a/b.ts', 'a/*.ts')` → true; `('a/b/c.ts', 'a/*.ts')` → false (star stops at `/`); `('a/b.ts', 'a/?.ts')` → true, `('a/bc.ts', 'a/?.ts')` → false.
  - `effectiveRiskFactors`: with `riskFactors: []` returns `[BUILTIN_MIGRATION_FACTOR]`; with one repo factor returns both, built-in first.
  - `riskFactorsTripped`: paths touching a migrations dir trip the built-in factor; paths under a repo factor's glob trip that factor (and its `note` is preserved on the returned entry); paths touching neither return `[]`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/risk.test.ts`
Expected: FAIL ("Cannot find module './risk.ts'" / exports undefined).

- [ ] **Step 3: Implement `lib/risk.ts`**
  - `globMatches`: translate the glob to an anchored `RegExp` — escape regex metacharacters, then map `**` → `.*`, a single `*` → `[^/]*`, `?` → `[^/]`; anchor with `^…$`. (Order the replacements so `**` is handled before single `*`.)
  - Implement the three factor functions per the Interfaces block.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/risk.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add lib/risk.ts test/risk.test.ts
git commit -m "feat: match PR paths against risk-factor globs"
```

---

### Task 3: Workshop — `changedPaths`, risk/auto-merge accessors, and durable `ownerEngaged`

**Files:**
- Modify: `lib/workshop.ts` (`Workshop` interface, `PullRequestState`, `realWorkshop`)
- Test: `test/build.test.ts`

**Interfaces:**
- Consumes: `effectiveRiskFactors` from `./risk.ts` (Task 2); `config` already passed to `realWorkshop`.
- Produces (added to `Workshop`, all methods to match the interface style):
  - `changedPaths(worktree: string, base: string): string[]` — files the branch changes vs base.
  - `autoMergeEnabled(): boolean` — the repo's `config.autoMerge`.
  - `riskFactors(): RiskFactor[]` — `effectiveRiskFactors(config)`.
  - `PullRequestState` gains `ownerEngaged: boolean`.

- [ ] **Step 1: Write the failing tests** in `test/build.test.ts`
  - Using the existing `stateOf(...)` helper (drives the real `pullRequestState` over a fake GraphQL response), assert `ownerEngaged`:
    - true when the approver left a non-empty top-level comment;
    - true when the approver has a `CHANGES_REQUESTED` review;
    - true when a review thread contains an approver comment **even if the thread `isResolved`**;
    - true when a thread has an approver comment but the bot/author replied last (so the thread is absent from `items`) — Review Focus (durability);
    - false when only the bot and the author (actor) have spoken.
  - Using the existing real-clone workshop setup (the `realWorkshop` over a temp clone, as in the `mergeBase` tests), add `'changedPaths lists files changed against base'`: create the clone, make a branch that adds/edits a couple of files, assert `changedPaths(clone, 'main')` deep-equals the expected POSIX paths (sorted).
  - `'autoMergeEnabled and riskFactors come from config'`: build a `realWorkshop` with a config whose `autoMerge` is false and one risk factor; assert `autoMergeEnabled() === false` and `riskFactors()` is `[BUILTIN_MIGRATION_FACTOR, <that factor>]`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/build.test.ts`
Expected: FAIL (`ownerEngaged` undefined; methods missing).

- [ ] **Step 3: Implement in `lib/workshop.ts`**
  - `PullRequestState`: add `ownerEngaged: boolean`.
  - In `pullRequestState`, compute `ownerEngaged` from the already-fetched `pr`: true if `verdict` exists (any approver `APPROVED`/`CHANGES_REQUESTED`/`DISMISSED` review), OR the `comments` array (approver top-level comments/review bodies) is non-empty, OR any `pr.reviewThreads.nodes` thread has a comment by the approver (reuse `byApprover`, ignoring `isResolved` and last-commenter). Return it in the state object.
  - `realWorkshop`: implement `changedPaths` via the existing `git(worktree, 'diff', '--name-only', `${base}...HEAD`)` pattern (split on newlines, drop empties); `autoMergeEnabled: () => config.autoMerge`; `riskFactors: () => effectiveRiskFactors(config)`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/build.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add lib/workshop.ts test/build.test.ts
git commit -m "feat: expose changed paths, risk factors, and owner engagement from the workshop"
```

---

### Task 4: Merge gate — auto-merge in `watchPr`

**Files:**
- Modify: `lib/review.ts` (`watchPr`)
- Test: `test/build.test.ts` (the `buildPr` fake workshop + new cases)

**Interfaces:**
- Consumes: `riskFactorsTripped` from `./risk.ts` (Task 2); `workshop.changedPaths`, `workshop.autoMergeEnabled`, `workshop.riskFactors`, `github.ownerEngaged` (Task 3); `RE_REVIEW_BELOW` (existing).
- Produces: no new exports; behavior change only.

- [ ] **Step 1: Extend the `buildPr` fake and add `options`** in `test/build.test.ts`
  - Add to the fake `workshop`: `changedPaths: () => options.changedPaths ?? []`, `autoMergeEnabled: () => options.autoMerge ?? false`, `riskFactors: () => options.riskFactors ?? [BUILTIN_MIGRATION_FACTOR]`.
  - Add `ownerEngaged: false` to the default object in the fake `pullRequestState`.
  - Add `changedPaths?: string[]`, `autoMerge?: boolean`, `riskFactors?: RiskFactor[]` to `buildPr`'s options type.
  - Defaults keep every existing test unchanged (autoMerge off ⇒ owner-approval path only).

- [ ] **Step 2: Write the failing tests** in `test/build.test.ts`

  Held-PR cases must append a terminal state so `watchPr` exits instead of looping on a repeated state (mirror the existing `{ state: 'closed' }` pattern, e.g. line ~991). The positive case terminates by merging itself.

  - `'a low-risk PR with a bot score of 4 auto-merges without the owner'`: `buildPr({ autoMerge: true, changedPaths: ['src/x.ts'], github: [{ approved: false, reviewBotScore: 4, checks: 'passed', items: [], ownerEngaged: false }] })` ⇒ `did.merged === 1`, worktree discarded, `events()` ends with `'pr merged'`.
  - `'a score of 3 does not auto-merge'`: `github: [{ approved: false, reviewBotScore: 3, checks: 'passed', items: [], ownerEngaged: false }, { state: 'closed' }]`, `autoMerge: true`, `changedPaths: ['src/x.ts']` ⇒ `did.merged === 0`, `did.waits >= 1` (Review Focus — score boundary vs the passing case above).
  - `'a risky PR does not auto-merge'`: `changedPaths: ['app/migrations/001.ts']`, first state score 5 then `{ state: 'closed' }` ⇒ not merged, waits.
  - `'auto-merge off waits for the owner'`: `autoMerge: false`, first state score 5 + low-risk then `{ state: 'closed' }` ⇒ not merged, waits.
  - `'an engaged owner is not overridden'`: `autoMerge: true`, `changedPaths: ['src/x.ts']`, `github: [{ approved: false, reviewBotScore: 5, checks: 'passed', items: [], ownerEngaged: true }, { state: 'closed' }]` ⇒ not merged, waits (Review Focus).
  - `'no review bot cannot auto-merge'`: `autoMerge: true`, `changedPaths: ['src/x.ts']`, first state `reviewBotScore: null, checks: 'passed', items: []` then `{ state: 'closed' }` ⇒ not merged, waits (Review Focus).
  - `'a failing non-bot check blocks auto-merge after the bot rounds are spent'`: mirror `'after three rounds bots are no longer answered'` (line ~1007) to burn three for-bots rounds with a failing check — `const failed = { head: 'abc', checks: 'failed' as const, failedChecks: ['CI'], reviewBotScore: 5, items: [] }`; `github: [failed, failed, failed, failed, { state: 'closed' }]`, `autoMerge: true`, `changedPaths: ['src/x.ts']`. After the rounds are spent the gate branch is reached with `github.checks === 'failed'` ⇒ `did.merged === 0` (Review Focus — the guard must read `github.checks`, not the round-local `failedChecks`).
  - Confirm an existing owner-approval test still merges unchanged (no edit).

- [ ] **Step 3: Run tests to verify they fail**

Run: `node --test test/build.test.ts`
Expected: FAIL (PR waits instead of auto-merging in the positive case).

- [ ] **Step 4: Implement in `lib/review.ts`**
  - In the branch where `items.length === 0 && failedChecks.length === 0 && !conflicts` (today's "wait for the owner"), before recording `'pr waiting on owner'`, attempt auto-merge:
    - `const lowRisk = riskFactorsTripped(workshop.changedPaths(worktree, claim.base), workshop.riskFactors()).length === 0`
    - If `workshop.autoMergeEnabled() && github.reviewBotScore !== null && github.reviewBotScore >= RE_REVIEW_BELOW && github.checks === 'passed' && !github.conflicts && !github.ownerEngaged && lowRisk`: call `workshop.merge(number, github.head)`, then `workshop.discardWorktree(worktree, branch, claim.base)`, then `return end('merged')`.
  - Otherwise fall through to the existing wait-for-owner behavior unchanged.
  - The owner-approval branch above it is untouched.

- [ ] **Step 5: Run tests to verify they pass**

Run: `node --test test/build.test.ts`
Expected: PASS.

- [ ] **Step 6: Run the whole suite**

Run: `npm test`
Expected: PASS (all files).

- [ ] **Step 7: Commit**

```bash
git add lib/review.ts test/build.test.ts
git commit -m "feat: auto-merge low-risk PRs once the review bot scores them 4 or more"
```

---

### Task 5: Document the new config keys

**Files:**
- Modify: `README.md` (the "Repo settings" table and example)

**Interfaces:** none (docs only).

- [ ] **Step 1: Update `README.md`**
  - Add `autoMerge` and `riskFactors` rows to the Repo settings table, with the example JSON showing a `riskFactors` entry, and a sentence stating: auto-merge is on by default; a low-risk PR (its diff touches none of the risk globs, migrations included by default) merges once the review bot scores it 4–5 with checks passing and no owner engagement; a `reviewBot: null` repo never auto-merges.

- [ ] **Step 2: Verify the whole suite still passes**

Run: `npm test`
Expected: PASS.

- [ ] **Step 3: Commit**

```bash
git add README.md
git commit -m "docs: describe autoMerge and riskFactors repo settings"
```
