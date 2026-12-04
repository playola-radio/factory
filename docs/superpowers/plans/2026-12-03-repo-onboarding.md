# Repo onboarding Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every push to marge carries the factory's requirement list and each watched repo's checks, and the factory
answers marge's add requests (check, clone, add to `watch.json`).

**Architecture:** A pure requirement list and evaluator (`lib/requirements.ts`), a GitHub reader over `fetch`
(`lib/github.ts`), the contract's rules as a last guard (`lib/syncRules.ts`), a check loop with stored results
(`lib/repos.ts`), and an onboarder for add requests (`lib/onboard.ts`), all wired into the existing sender
(`lib/sync.ts`) and `factory watch`.

**Tech Stack:** Node 24, TypeScript run directly, no dependencies, `node --test`.

**Spec:** `docs/superpowers/specs/2026-12-03-repo-onboarding-design.md`. The binding contract is marge-web's
`factory/ready/006-repo-onboarding/ApiContract.md` (copy in `.context/006-ApiContract.md`).

## Global Constraints

- No new dependencies. Effects are injected; tests use fakes, never the network or `gh`.
- Every word sent to an agent lives in `prompts/` with `{{name}}` placeholders (`test/prompts.test.ts` checks them).
- Requirement ids, in order: `marge_watson_push`, `greptile`, `agent_instructions`, `qa_section`, `demo_environment`,
  `design_canvas`. Titles and descriptions are the spec's table, verbatim.
- Contract limits: title ≤ 40, description ≤ 300, detail ≤ 300, step title ≤ 80, text ≤ 400, linkLabel ≤ 40, url
  `https://` and ≤ 500, base 1–200, baseSha 7–40 lower-case hex, fixPrompt ≤ 16,384, repos ≤ 50, checks ≤ 30,
  requirements 1–30, onboardResults ≤ 20, repo parts `^[A-Za-z0-9_.-]{1,100}$`, id `^[a-z][a-z0-9_]{0,39}$`.
- Files in `$FACTORY_HOME`: `repo-checks.json`, `onboard.json`, clones under `repos/<owner>/<name>`. All JSON writes go
  to a `.tmp` file and are renamed.
- Comments only where the code is not self-explanatory. No `Co-Authored-By` in commits.
- Run test files one at a time: `node --test test/<file>.test.ts`; the full suite is `npm test`.

## Review Focus

1. A 200 reply that is not JSON (a proxy's HTML page): the push must fail and the cursor stay put. Test in Task 6.
2. Marge listing the same request on every push while the onboarder is still working on it: it must run once. Test
   in Task 5.
3. A repo added to `watch.json` while the watcher runs: the scheduler builds it and the next push lists it, without a
   restart. Test in Task 5 (running list mutated) and Task 7 (sender reads the shared list).
4. A requirement list that changes across a restart with an undelivered answer: the answer is marked delivered, never
   sent. Test in Task 6.
5. A watched repo whose bot access is removed: its passing results disappear on the next full check. Test in Task 4.

---

### Task 1: The requirement list, the evaluator and the fix prompt

**Files:**
- Create: `lib/requirements.ts`, `prompts/onboard-fix.md`, `prompts/parts/onboard-agent_instructions.md`,
  `prompts/parts/onboard-qa_section.md`, `prompts/parts/onboard-demo_environment.md`,
  `prompts/parts/onboard-design_canvas.md`
- Modify: `prompts/README.md` (new rows)
- Test: `test/requirements.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export type Scope = 'repo' | 'github'
  export interface Requirement { id: string; title: string; description: string; scope: Scope }
  export interface Step { title: string; text: string; linkLabel: string; url: string }
  export interface Check { requirementId: string; status: 'pass' | 'fail'; detail: string | null; step: Step | null }
  export interface RepoFacts {
    repo: string            // GitHub's full_name
    base: string
    sha: string             // 40 hex
    canPush: boolean
    agentFiles: { name: 'CLAUDE.md' | 'AGENTS.md'; text: string }[]   // CLAUDE.md first when both
    hasDemo: boolean
    hasCanvas: boolean
    greptile: boolean       // ticked on the add form, stored as attested, or a Greptile comment found
  }
  export type Context = 'watched' | 'add'
  export function requirements(bot: string): Requirement[]            // bot cut to 39 chars
  export function evaluate(facts: RepoFacts, bot: string, context: Context): { checks: Check[]; fixPrompt: string | null }
  ```

- [ ] **Step 1: Write the failing tests** in `test/requirements.test.ts`, with a `facts(overrides)` helper that
  passes everything (`repo: 'o/n'`, `base: 'main'`, both agent files, a QA section mentioning tests, lint and proof):
  - `requirements('marge-watson')` ids are the six in order; the push description is
    ``"marge-watson can push branches and open pull requests."``; a 300-character bot login gives a description ≤ 300.
  - Everything passing: six checks, all `pass`, `detail` and `step` `null`, `fixPrompt` `null`.
  - `canPush: false`: the push check fails with detail `"marge-watson has read access only."` and step
    `{ title: 'Give marge-watson write access', linkLabel: 'Open collaborator settings', url: 'https://github.com/o/n/settings/access' }`;
    its text ends `"Then wait for the next check."` for `watched` and `"Then check again."` for `add`; `fixPrompt` stays `null`.
  - `greptile: false`: detail `"Greptile hasn't reviewed a pull request here yet."` (watched) and
    `"You didn't tick “Greptile is installed”, and Greptile hasn't reviewed a pull request here yet."` (add); step url
    `https://app.greptile.com/repositories`, link label `Open Greptile`, text naming `o/n`.
  - No agent files: `agent_instructions` and `qa_section` fail with `"No CLAUDE.md or AGENTS.md at the root of main."`
    and `"No CLAUDE.md or AGENTS.md on main, so no “## QA” section."`; both have `step: null`.
  - QA: only AGENTS.md with a full section passes; CLAUDE.md without `## QA` fails with
    `"CLAUDE.md on main has no “## QA” section."`; a section missing lint and proof fails naming both
    (`/lint/` and `/proof/` in the detail); `## QA` text that appears only after a later `## ` heading does not count;
    `### QA` does not count.
  - `hasDemo: false` → `"No factory/DEMO.md on main."`; `hasCanvas: false` → `"No design/*.pen canvas on main."`.
  - Fix prompt: with demo and canvas missing it starts
    `"You are working in o/n, on a new branch cut from origin/main."`, contains a numbered item for each and nothing
    for `qa_section`, and never contains `marge-watson` or `Greptile`; with only push and Greptile failing it is `null`.
  - The real list meets the catalog rules (ids match `^[a-z][a-z0-9_]{0,39}$` and are unique, titles ≤ 40,
    descriptions ≤ 300). Task 3's `checkRequirements` replaces this assertion once it exists.

- [ ] **Step 2: Run** `node --test test/requirements.test.ts`. Expected: FAIL, module not found.

- [ ] **Step 3: Implement `lib/requirements.ts` and the prompts.** The QA section is the text from a line matching
  `/^##[ \t]+QA\b/m` to the next line starting `# ` or `## `; it must match `/\btests?\b/i`, `/\blint/i` and
  `/\b(proof|evidence|record)/i`. Details name `CLAUDE.md` when both files exist. `onboard-fix.md` takes `{{repo}}`,
  `{{base}}` and `{{items}}` (numbered lines built from the parts); each part takes `{{base}}` and `{{file}}` (the
  agent file to use: `AGENTS.md` only when it is the only one present). The prompt keeps its line breaks and is cut to
  16,384 characters. The spec's "The fix prompt" section fixes what each part says.

- [ ] **Step 4: Run** `node --test test/requirements.test.ts`, then `node --test test/prompts.test.ts`. Expected: PASS.

- [ ] **Step 5: Commit** `feat: the factory's requirement list, its checks and the fix prompt`.

### Task 2: The GitHub reader

**Files:**
- Create: `lib/github.ts`
- Test: `test/github.test.ts`

**Interfaces:**
- Consumes: `RepoFacts` (Task 1).
- Produces:
  ```ts
  export interface GithubDeps {
    fetch: typeof fetch
    token(): Promise<string>            // real: async `gh auth token --user <bot>`
    sleep(ms: number): Promise<void>
  }
  export type Reading =
    | { state: 'missing' }              // GET /repos/<o>/<n> answered 404
    | { state: 'no base' }              // commits/<base> answered 404 or 422
    | { state: 'empty' }                // commits/<base> answered 409 (no commits)
    | { state: 'read'; facts: RepoFacts }
  export async function headCommit(repo: string, base: string, deps: GithubDeps): Promise<string | Reading>  // sha or a non-'read' Reading
  export async function readRepo(repo: string, base: string | null, greptileKnown: boolean, deps: GithubDeps): Promise<Reading>
  export function realGithubDeps(bot: string): GithubDeps
  ```

- [ ] **Step 1: Write the failing tests** with a fake `fetch` keyed by path (`/repos/o/n`, `/repos/o/n/branches/develop`,
  `/repos/o/n/commits/<base>`, `/repos/o/n/contents/CLAUDE.md?ref=<sha>`, `.../AGENTS.md?ref=`, `.../factory/DEMO.md?ref=`,
  `.../design?ref=`, `/search/issues?q=repo:o/n+is:pr+commenter:app/greptile-apps`) that records calls:
  - Every request carries `authorization: Bearer <token>`, `accept` raw for file reads, and goes to `https://api.github.com`.
  - `base: null` with `develop` present reads `develop`; with `branches/develop` 404 reads `default_branch`.
  - `facts.repo` is `full_name` (`'O/N'` when the API spells it so), `canPush` from `permissions.push`, both agent texts
    read at the commit sha, `hasDemo`, `hasCanvas` (a `design` listing with `app.pen`; one with only `notes.md` is false).
  - `greptileKnown: true` makes no search call; otherwise `total_count > 0` sets `greptile`.
  - `/repos/o/n` 404 → `{ state: 'missing' }`; commits 409 → `'empty'`; commits 422 → `'no base'`.
  - A 503 then 200 succeeds after sleeps of 2000; three 503s throw after sleeping 2000 then 4000. A 401 throws at once
    without sleeping. The thrown message never contains the token.
  - `headCommit` returns the sha, or `{ state: 'missing' }` / `{ state: 'no base' }`.

- [ ] **Step 2: Run** `node --test test/github.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement `lib/github.ts`.** Retry only `429`, `5xx` and a `fetch` rejection (timeout
  `AbortSignal.timeout(15_000)`), at most three tries. Any other non-2xx except the 404s and 409/422 above throws
  `Error("GitHub answered <status> for <path>")`. A file read that is 404 means absent. GitHub follows a symlink
  inside the repo on a raw contents read (checked against `quick-interview-editor`), so no symlink code is needed.

- [ ] **Step 4: Run** `node --test test/github.test.ts`. Expected: PASS.

- [ ] **Step 5: Commit** `feat: read a repo's settings and files from GitHub as the factory's bot`.

### Task 3: The contract's rules

**Files:**
- Create: `lib/syncRules.ts`
- Test: `test/syncRules.test.ts`

**Interfaces:**
- Consumes: `Requirement`, `Check`, `Step` (Task 1).
- Produces:
  ```ts
  export interface RepoEntry { repo: string; base: string; baseSha: string | null; checkedAt: string | null; checks: Check[]; fixPrompt: string | null }
  export type OnboardResult =
    | ({ id: string; outcome: 'added' | 'not_added' } & Omit<RepoEntry, 'repo'>)
    | { id: string; outcome: 'cannot_open'; base: null; baseSha: null; checkedAt: null; checks: []; fixPrompt: null }
  export interface OnboardRequest { id: string; repo: string; greptileInstalled: boolean }
  export function checkRequirements(list: Requirement[]): void                         // throws on any break
  export function cleanRepos(entries: RepoEntry[], list: Requirement[], log: (m: string) => void): RepoEntry[]
  export function answerProblem(result: OnboardResult, list: Requirement[]): string | null
  export function readRequests(raw: unknown, log: (m: string) => void): OnboardRequest[]  // throws when not { onboardRequests: [] }
  export const MAX_RESULTS = 20
  ```

- [ ] **Step 1: Write the failing tests**, one per rule, each asserting the drop and a log line:
  - `checkRequirements`: throws on 0 or 31 entries, a bad id, a duplicate id, an empty or 41-character title, a
    301-character description, a scope other than `repo`/`github`; passes for `requirements('marge-watson')`.
  - `cleanRepos`: drops an entry with a bad `repo` part, a repo already listed (case-insensitive), base `''` or 201
    characters, a `baseSha` of 6 characters or upper-case hex, a non-UTC `checkedAt`; keeps at most 50; drops a check
    for an unknown requirement, a duplicate check, a `fail` with `detail` `null`, a 301-character detail, a failing
    `github` check without a step, a step on a `repo` check or on a pass, a step URL `http://…` or over 500, an empty or
    too-long step title/text/label; after dropping the only failing `repo` check the `fixPrompt` becomes `null`; a
    `fixPrompt` with no failing `repo` check becomes `null`; an entry with a failing `repo` check but a `null` or empty
    prompt, or a prompt over 16,384 characters, is dropped whole.
  - `answerProblem`: `null` for valid `added`, `not_added`, `cannot_open`; a reason for a non-UUID id, `added` with a
    fail or a `fixPrompt`, `not_added` with no fail, a check count other than one per requirement, `cannot_open` with a
    base or a check.
  - `readRequests`: throws for `null`, a string, `{}`, `{ onboardRequests: {} }`; skips and logs an entry with an
    upper-case id, a repo without a slash, a non-boolean `greptileInstalled`; returns the valid ones in order.

- [ ] **Step 2: Run** `node --test test/syncRules.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement `lib/syncRules.ts`** with the regexes from Global Constraints and the UTC test already in
  `lib/sync.ts` (move `UUID` and `UTC` here and import them back into `sync.ts`). Then replace the ad-hoc list check in
  `test/requirements.test.ts` with `checkRequirements(requirements('marge-watson'))`.

- [ ] **Step 4: Run** `node --test test/syncRules.test.ts`, then `node --test test/requirements.test.ts`,
  then `node --test test/sync.test.ts`. Expected: PASS.

- [ ] **Step 5: Commit** `feat: hold everything the factory sends about repos to marge's limits`.

### Task 4: Stored results and the check loop

**Files:**
- Create: `lib/repos.ts`
- Test: `test/repos.test.ts`

**Interfaces:**
- Consumes: Tasks 1–3.
- Produces:
  ```ts
  export interface StoredResult { base: string; sha: string; checkedAt: string; checks: Check[]; fixPrompt: string | null; greptile: boolean }
  export interface ResultStore { get(repo: string): StoredResult | null; put(repo: string, result: StoredResult | null): void; greptile(repo: string): boolean; attest(repo: string): void }
  export function fileResultStore(file: string): ResultStore      // keys lower-cased; put(null) keeps only the greptile flag
  export interface Watched { repo: string; base: string }          // owner/name from origin, base from watch.json
  export function repoEntries(watched: Watched[], store: ResultStore, list: Requirement[], log: (m: string) => void): RepoEntry[]
  export interface CheckEffects { watched(): Watched[]; github: GithubDeps; store: ResultStore; bot: string; now(): Date; sleep(ms: number, signal: AbortSignal): Promise<void>; log(m: string): void }
  export async function checkOnce(effects: CheckEffects): Promise<void>
  export async function checkLoop(effects: CheckEffects, stop: Promise<void>): Promise<void>   // checkOnce now, then every 60 s
  export const RECHECK_MS = 15 * 60 * 1000
  ```

- [ ] **Step 1: Write the failing tests** with a temp file store and a fake `GithubDeps`:
  - The store survives a new `fileResultStore` on the same file; keys are case-insensitive; `attest` survives `put`.
  - `repoEntries`: never checked → `{ baseSha: null, checkedAt: null, checks: [], fixPrompt: null }`; a stored result for
    another base reads as never checked; `baseSha` is the first 7 characters; checks for a requirement no longer in the
    list are left out and the rest come in list order; a second entry for the same repo is left out and logged.
  - `checkOnce`: first pass runs a full check and stores it (`checkedAt` is `now()`); a second pass with the same head
    commit makes only the head-commit call; a moved head, a result 15 minutes old, another base, or a stored result
    missing a current requirement each run the full check; a Greptile comment found once sets `attest`, after which no
    search is made.
  - A thrown transient error keeps the old result and logs; the other repos are still checked.
  - `{ state: 'missing' }` replaces a passing result with one failing `marge_watson_push` check (with its step), `baseSha`
    `null`, `checkedAt` now, `fixPrompt` `null`.
  - `'no base'` and `'empty'` clear the stored result (`put(null)`) and log.

- [ ] **Step 2: Run** `node --test test/repos.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement `lib/repos.ts`.** `StoredResult.sha` for the `missing` case is `''` and `repoEntries` sends
  `baseSha: null` for an empty sha. Errors are caught per repo.

- [ ] **Step 4: Run** `node --test test/repos.test.ts`. Expected: PASS.

- [ ] **Step 5: Commit** `feat: check every watched repo when its base moves and every 15 minutes`.

### Task 5: The onboarder

**Files:**
- Create: `lib/onboard.ts`
- Test: `test/onboard.test.ts`

**Interfaces:**
- Consumes: Tasks 1–4; `loadWatchConfig`, `RepoConfig` from `lib/watch.ts`.
- Produces:
  ```ts
  export interface OnboardEffects {
    github: GithubDeps
    store: ResultStore
    bot: string
    home: string                         // $FACTORY_HOME; answers in onboard.json, clones under repos/
    configPath: string                   // the watch.json the watcher was started with
    running: RepoConfig[]                // the watcher's live config.repos, mutated on add
    repoIdOf(path: string): string       // owner/name from a clone's origin
    isGitClone(path: string): boolean
    homeDir: string                      // for loadWatchConfig's ~ expansion
    clone(url: string, dest: string): Promise<void>
    now(): Date
    log(m: string): void
  }
  export interface Onboarder {
    receive(requests: OnboardRequest[]): void      // starts work on new ids, never awaits it
    answers(): OnboardResult[]                     // undelivered, oldest first
    delivered(ids: string[]): void
    idle(): Promise<void>                          // for tests and shutdown: resolves when the queue is empty
  }
  export function createOnboarder(effects: OnboardEffects): Onboarder
  export function realClone(token: () => Promise<string>): OnboardEffects['clone']
  ```

- [ ] **Step 1: Write the failing tests** with a temp `home`, a real `watch.json` in it, a fake `clone` that creates
  a folder with `.git`, and `isGitClone` checking for `.git`:
  - The same request received twice while in progress runs once (one `clone`, one answer).
  - An id answered before a restart (a new `createOnboarder` on the same home) is skipped.
  - `missing` and `empty` → `cannot_open` with every field `null` and `checks` `[]`.
  - A failing check → `not_added` with six checks and the fix prompt; nothing cloned, `watch.json` unchanged.
  - All passing → `clone('https://github.com/O/N.git', '<home>/repos/O/.N.<id>.tmp')`, then the folder is
    `<home>/repos/O/N`; `watch.json` gains `{ path, base }` and still loads through `loadWatchConfig`; `running` gains the
    entry; the store holds the passing result with `greptile` set when the request ticked it; the answer is `added`.
    The answer is visible from `answers()` only after all of that.
  - Already watched (`repoIdOf` of a `running` path equals the repo, any case) → `added`, no clone, `watch.json` unchanged.
  - A folder at the clone path that is not a clone of this repo → no answer, logged, id free to try again.
  - A thrown error from GitHub or the clone → no answer, logged; the next `receive` of that id tries again.
  - `delivered([id])` removes it from `answers()` and survives a restart; entries older than 7 days are dropped on write.

- [ ] **Step 2: Run** `node --test test/onboard.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement `lib/onboard.ts`.** Requests run one at a time on a promise chain. `onboard.json` is
  `{ "<id>": { "at": ISO, "result": OnboardResult, "delivered": boolean } }`. `realClone` runs
  `git -c credential.helper= -c 'credential.helper=!gh auth git-credential' clone <url> <dest>` with `GH_TOKEN` set,
  through async `execFile`, and removes `dest` when the clone fails.

- [ ] **Step 4: Run** `node --test test/onboard.test.ts`. Expected: PASS.

- [ ] **Step 5: Commit** `feat: answer marge's add requests, cloning and watching a repo that meets every requirement`.

### Task 6: The sender carries it all

**Files:**
- Modify: `lib/sync.ts`
- Test: `test/sync.test.ts`

**Interfaces:**
- Consumes: Tasks 1, 3, 5.
- Produces (changes to `SyncEffects`):
  ```ts
  post(url: string, token: string, body: string): Promise<{ status: number; reply: unknown }>   // reply: parsed 200 JSON, or null
  onboarding(): { requirements: Requirement[]; repos: RepoEntry[]; answers: OnboardResult[] } | null   // null: send neither field
  received(requests: OnboardRequest[]): void
  delivered(ids: string[]): void
  export function previewBody(effects: SyncEffects): string     // the push body, events and artifacts emptied, pretty-printed
  ```

- [ ] **Step 1: Write the failing tests** (extend `run()` with `onboarding`, `received`, `delivered` fakes and let
  `status` return `{ status, reply }`):
  - With `onboarding()` set, the body has `catalog.requirements` (and the existing `statuses`), `snapshot.repos`, and
    `onboardResults`; with `null` none of the three is present.
  - `200` with `{ onboardRequests: [request] }` calls `received` with it, and saves the cursor like `204`.
  - `200` with `'<html>'` (reply `null` from a non-JSON body) or `{}` fails the push: logged, cursor not saved, retried
    after a minute.
  - Answers sent on a push that gets `200`/`204` are passed to `delivered`; on a `500` they are not, and are sent again.
  - 25 answers: the first push carries 20, the next poll the other 5.
  - An answer `answerProblem` rejects is passed to `delivered` once, logged, and never sent.
  - A `checkRequirements` throw fails that push and logs it.
  - The history budget: with a 1 MiB `snapshot.repos`, events stop before `4 MiB − 1 MiB`.
  - `previewBody` returns the body with `events` and `artifacts` empty and calls no `post`.

- [ ] **Step 2: Run** `node --test test/sync.test.ts`. Expected: FAIL.

- [ ] **Step 3: Change `lib/sync.ts`.** `nextPush` builds the onboarding part first, runs `checkRequirements`,
  `cleanRepos` and `answerProblem`, caps answers at `MAX_RESULTS`, and spends `MAX_HISTORY_BYTES` minus that part's
  bytes on history. The loop accepts `200` and `204`; on `200` it runs `readRequests(reply)` (a throw fails the push)
  then `received`. `realSyncEffects` reads the body only on `200` (`JSON.parse`, `null` if it fails) and keeps
  cancelling it otherwise. A push still waiting with more answers sets `more`.

- [ ] **Step 4: Run** `node --test test/sync.test.ts`. Expected: PASS.

- [ ] **Step 5: Commit** `feat: send requirements, repo checks and add answers on every push, and read marge's requests`.

### Task 7: Wiring, the dry run and the docs

**Files:**
- Modify: `bin/factory.ts`, `lib/sync.ts` (`realSyncEffects` takes the onboarding sources), `docs/reporting.md`,
  `README.md`
- Test: `test/sync.test.ts` (real effects), manual dry run

**Interfaces:**
- Consumes: everything above.
- Produces: `factory sync-preview [--config <path>]`.

- [ ] **Step 1: Write the failing test** in `test/sync.test.ts`: `realSyncEffects` given a stores-backed onboarding
  source returns `signature()` values that differ after `repo-checks.json` or `onboard.json` changes, and `repos()`
  reads a repo pushed onto the shared list after it was made.

- [ ] **Step 2: Run** `node --test test/sync.test.ts`. Expected: FAIL.

- [ ] **Step 3: Wire it.** `realSyncEffects(home, store, repos, paused, sleep, log, onboarding?)` where `onboarding`
  is `{ list: Requirement[]; results: ResultStore; onboarder: Onboarder; repoIdOf }`; its signature adds the size and
  mtime of `repo-checks.json` and `onboard.json`. In `factory watch`, when `FACTORY_REPORT_TOKEN` is set: read the bot
  from `readSettings`, build `realGithubDeps(bot)`, a `fileResultStore`, `createOnboarder` (with `configPath`,
  `config.repos`), and run `checkLoop` beside `watch` and `syncLoop` in the same `Promise.all`. Add
  `sync-preview`: load the config, check each repo live with `readRepo` + `evaluate` into an in-memory `ResultStore`
  seeded with the stored Greptile flags, and print `previewBody`. Update `USAGE`.

- [ ] **Step 4: Run** `node --test test/sync.test.ts`, then `npm test`. Expected: PASS.

- [ ] **Step 5: Dry run** `node bin/factory.ts sync-preview`. Expected: JSON with six requirements and one
  `snapshot.repos` entry for `playola-radio/playola-radio-android` on `develop`, `qa_section` failing and a fix prompt.

- [ ] **Step 6: Docs.** `docs/reporting.md`: the three fields with their rules, the `200` reply, the resend rule for
  answers. `README.md`: a "Repo requirements" section with the table and the `$FACTORY_HOME` files.

- [ ] **Step 7: Commit** `feat: run repo checks and add requests in factory watch, and preview a push`.
