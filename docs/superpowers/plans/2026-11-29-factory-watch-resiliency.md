# Factory Watch Resiliency Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Stop a transient GitHub blip from parking a watched repo, and make any pause self-heal after a cooldown.

**Architecture:** Two independent changes. (1) A retry wrapper in `lib/workshop.ts` retries only idempotent GitHub/git subprocess calls on a transient-error signature. (2) `lib/watch.ts` records *when* each repo was parked and re-enables it after a cooldown, injecting a clock for testability; the `paused` map's value changes from `number` to `{ code, at }`, so its two readers (`lib/sync.ts`, `bin/factory.ts`) update with it.

**Tech Stack:** TypeScript, Node 24 built-in test runner (`node --test`), `execFileSync`.

**Spec:** `docs/superpowers/specs/2026-11-29-factory-watch-resiliency-design.md`

## Global Constraints

- Node `>=24`; tests run with `node --test` (TS run natively, no build step).
- Retry applies **only** to idempotent calls. Never wrap mutations: `gh pr create/comment/merge`, `addReaction`, `addPullRequestReviewThreadReply`, `resolveReviewThread`, `git push`.
- Transient signature (case-insensitive) matches any of: `HTTP 502`, `HTTP 503`, `HTTP 504`, `timeout`/`timed out`, `could not resolve host`, `connection reset`, `connection refused`, `rate limit`, `submitted too quickly`. Anything else fails immediately (unchanged behavior).
- Cooldown is **30 minutes** (`30 * 60 * 1000` ms), a named constant. Poll interval stays 300s.
- Inter-retry delay must be a **synchronous** sleep (`Atomics.wait` on a `SharedArrayBuffer`) — `gh` is called from synchronous code.

## Review Focus

- A transient failure on attempt 1 that succeeds on retry → build continues, no pause (covered: Task 1 retry-then-succeed test).
- A non-transient failure (e.g. `HTTP 404`, auth error) → fails immediately with no wasted retries (covered: Task 1 classifier test).
- A persistently transient failure exhausts attempts → original error propagates, repo parks as today (covered: Task 1 exhaustion test).
- A repo parked less than the cooldown ago stays parked; a repo parked longer ago rebuilds (covered: Task 2 cooldown tests).
- Un-parking clears the `exitCode` marge reports so the `/factory` page recovers (covered: Task 2 snapshot test stays green + sync reads `.code`).

---

### Task 1: Retry transient errors on idempotent GitHub/git calls

**Files:**
- Modify: `lib/workshop.ts` (add helpers near `gh` at :129; wrap reads at :142, :207, :228, :236, and the `pr list` at :202)
- Test: `test/workshop.test.ts` (create)

**Interfaces:**
- Produces: `export function isTransient(error: unknown): boolean` — true iff the error's `stderr`/`message` matches the transient signature.
- Produces: `export function retryTransient<T>(run: () => T, opts?: { attempts?: number; delayMs?: (attempt: number) => number }): T` — runs `run`; on a transient throw retries up to `attempts` (default 3) total, sleeping `delayMs(attempt)` (default backoff ~2s/4s) between tries; re-throws the last error when attempts run out or the error is not transient.
- Produces: `const ghRead = (...args: string[]) => retryTransient(() => gh(...args))` (module-level, not exported).

- [ ] **Step 1: Write the failing tests** in `test/workshop.test.ts`

```ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isTransient, retryTransient } from '../lib/workshop.ts'

test('isTransient matches GitHub 5xx and network blips', () => {
  for (const msg of ['gh: HTTP 504', 'HTTP 502', 'error: timed out', 'could not resolve host', 'connection reset by peer', 'You have exceeded a secondary rate limit']) {
    assert.equal(isTransient(Object.assign(new Error('Command failed'), { stderr: msg })), true, msg)
  }
})

test('isTransient rejects non-transient failures', () => {
  for (const msg of ['gh: HTTP 404', 'gh: Not Found', 'authentication required', 'GraphQL: Could not resolve to a node']) {
    assert.equal(isTransient(Object.assign(new Error('Command failed'), { stderr: msg })), false, msg)
  }
})

test('retryTransient returns after a transient failure then success', () => {
  let calls = 0
  const result = retryTransient(() => { calls++; if (calls < 2) throw Object.assign(new Error('x'), { stderr: 'HTTP 504' }); return 'ok' }, { delayMs: () => 0 })
  assert.equal(result, 'ok')
  assert.equal(calls, 2)
})

test('retryTransient gives up after attempts and rethrows', () => {
  let calls = 0
  assert.throws(() => retryTransient(() => { calls++; throw Object.assign(new Error('x'), { stderr: 'HTTP 504' }) }, { attempts: 3, delayMs: () => 0 }))
  assert.equal(calls, 3)
})

test('retryTransient does not retry a non-transient error', () => {
  let calls = 0
  assert.throws(() => retryTransient(() => { calls++; throw Object.assign(new Error('x'), { stderr: 'HTTP 404' }) }, { delayMs: () => 0 }))
  assert.equal(calls, 1)
})
```

- [ ] **Step 2: Run to verify they fail**

Run: `node --test test/workshop.test.ts`
Expected: FAIL (`isTransient`/`retryTransient` not exported).

- [ ] **Step 3: Implement the helpers in `lib/workshop.ts`**

Add, near the `gh` helper (:129): `isTransient` (regex over `String((error as any)?.stderr ?? '') + String((error as Error)?.message ?? '')` using the Global Constraints signature); a synchronous `sleepSync(ms)` via `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)`; and `retryTransient` with the signature above (default `attempts: 3`, default `delayMs: (attempt) => 2000 * 2 ** (attempt - 1)`). Add `const ghRead = (...args: string[]) => retryTransient(() => gh(...args))`.

- [ ] **Step 4: Wire reads through retry**

Replace the idempotent call sites only:
- `:236` `pullRequestState`: `gh('api', 'graphql', ...)` → `ghRead('api', 'graphql', ...)`.
- `:207` `mergedPullRequest`: `gh('pr', 'list', ...)` → `ghRead(...)`.
- `:228` `publishEvidence` comment-body read: `gh('api', ...)` → `ghRead(...)`.
- `:202` `openPullRequest` `pr list` (uses the local `gh` bound to the worktree cwd): wrap just that call as `retryTransient(() => gh('pr', 'list', ...))`.
- `:142` `baseView`: wrap the fetch as `retryTransient(() => git(repo, 'fetch', 'origin', base))`.
Leave every mutation (`:203`, `:271`, `:274`, `:277`, `:278`, `:280`, `:281`) and `push` (`:232`) on the plain helper.

- [ ] **Step 5: Run tests to verify they pass**

Run: `node --test test/workshop.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add lib/workshop.ts test/workshop.test.ts
git commit -m "feat: retry transient GitHub/git errors on idempotent factory calls"
```

---

### Task 2: Cooldown auto-un-park for paused repos

**Files:**
- Modify: `lib/watch.ts` (the `WatchEffects` interface; `watch` skip/pause logic at :84 and :88-94; `paused` default and type; `realWatchEffects` at :137)
- Modify: `lib/sync.ts:187` (read `.code` from the new value shape)
- Modify: `bin/factory.ts:152` (the `paused` map type)
- Test: `test/watch.test.ts` (the `drive` helper + new cooldown tests; update the existing exit-code assertion at :129)
- Test: `test/snapshot.test.ts` (verify still green; no change expected)

**Interfaces:**
- Consumes: nothing from Task 1.
- Produces: `paused: Map<string, { code: number; at: number }>` — the shared pause map, now carrying the pause timestamp. `WatchEffects` gains `now(): number`. Exported constant `COOLDOWN_MS = 30 * 60 * 1000`.

- [ ] **Step 1: Write the failing tests** in `test/watch.test.ts`

Extend the `drive` helper to accept an injected clock: add `now?: () => number` to its opts and to the `effects` it builds (default `() => Date.now()`), and change `paused?` to `Map<string, { code: number; at: number }>`. Update the existing test at :129 to assert `[...paused]` equals `[['/a', { code: 2, at: <parked time> }]]` (use a fixed clock so the time is known). Add:

```ts
test('keeps a repo parked while within the cooldown', async () => {
  const paused = new Map<string, { code: number; at: number }>()
  const starts: string[] = []
  let t = 0
  await drive({ repos: [{ path: '/a', base: 'develop' }], startBuild: (r) => { starts.push(r.path); return exits(2) }, passes: 3, paused, now: () => t })
  assert.equal(starts.length, 1) // parked at t=0, cooldown not elapsed across passes
})

test('rebuilds a repo once the cooldown has elapsed', async () => {
  const paused = new Map<string, { code: number; at: number }>()
  const starts: string[] = []
  let t = 0
  // advance the clock past COOLDOWN_MS between passes so the second pass re-enables /a
  await drive({ repos: [{ path: '/a', base: 'develop' }], startBuild: (r) => { starts.push(r.path); return exits(2) }, passes: 3, paused, now: () => { const n = t; t += COOLDOWN_MS + 1; return n } })
  assert.ok(starts.length >= 2)
})
```

(Import `COOLDOWN_MS` from `../lib/watch.ts`. Builder may tune how the fake clock advances to match the `drive` loop's call pattern, as long as one test holds the clock steady and one advances it past `COOLDOWN_MS`.)

- [ ] **Step 2: Run to verify they fail**

Run: `node --test test/watch.test.ts`
Expected: FAIL (`now`/`COOLDOWN_MS` absent; value shape mismatch).

- [ ] **Step 3: Implement the clock and pause record in `lib/watch.ts`**

Add `now(): number` to `WatchEffects`; add `export const COOLDOWN_MS = 30 * 60 * 1000`. Change the signature to `paused = new Map<string, { code: number; at: number }>()`. In the pause branch (:91), set `paused.set(repo.path, { code, at: effects.now() })`. Rewrite the skip check (:84): skip if `running.has(repo.path)`; else if a pause exists and `effects.now() - pause.at < COOLDOWN_MS`, skip; else if a (now-expired) pause exists, `paused.delete(repo.path)` and fall through to start a build. In `realWatchEffects` (:137) add `now: () => Date.now()`.

- [ ] **Step 4: Update the two readers**

- `lib/sync.ts:187`: `exitCode: paused.get(repo.path)?.code ?? null`.
- `bin/factory.ts:152`: `const paused = new Map<string, { code: number; at: number }>()`.

- [ ] **Step 5: Run the affected tests to verify they pass**

Run: `node --test test/watch.test.ts test/snapshot.test.ts test/sync.test.ts`
Expected: PASS (snapshot/sync unchanged behavior; watch cooldown tests green).

- [ ] **Step 6: Run the full suite**

Run: `node --test`
Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add lib/watch.ts lib/sync.ts bin/factory.ts test/watch.test.ts
git commit -m "feat: auto-un-park a watched repo after a cooldown"
```

---

## Self-Review

- **Spec coverage:** retry-on-idempotent → Task 1; cooldown un-park → Task 2; "don't retry mutations" → Task 1 Step 4 leaves them on the plain helper; marge recovery on un-park → Task 2 sync reader + snapshot test. All spec sections covered.
- **Type consistency:** `paused` value is `{ code: number; at: number }` everywhere (watch.ts, sync.ts, bin/factory.ts, both watch tests). `retryTransient`/`isTransient`/`COOLDOWN_MS` names match between definition and tests.
- **Review Focus:** all five lines have an owning test (Task 1 retry/classifier/exhaustion; Task 2 cooldown hold/elapse + snapshot).
- **Proportion:** plan is close to the size of the diff it describes; code blocks are test assertions and signatures, not implementation bodies.
