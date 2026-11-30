# Demo-stack Teardown on Worktree Removal — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** When the factory removes a worktree, also tear down that worktree's demo Docker stack (containers + volumes), so stacks stop accumulating in Colima.

**Architecture:** Add a pure helper and a best-effort Docker effect to `lib/cleanup.ts`, and call the effect inside `removeWorktree` (the chokepoint both the merge and abandon paths already go through), just after the unpushed-commits guard and before the git worktree is deleted. Match stacks to the worktree by the `com.docker.compose.project.working_dir` container label, exactly.

**Tech Stack:** Node (TypeScript via native type-stripping), `node:child_process` `execFileSync`, `node --test`. No lint/typecheck tooling in this repo.

**Spec:** `docs/superpowers/specs/2026-11-30-demo-stack-teardown-design.md`

## Global Constraints

- Match `lib/cleanup.ts` style: module-level direct `execFileSync` helpers (like `git`/`gitOk`), no dependency injection.
- Do not change `removeWorktree`'s signature `(repo, worktreesDir, worktree, branch, base, merged=false): boolean` or its git/branch/scratch behavior.
- The teardown is **best-effort**: any Docker error (daemon down, binary absent, per-project failure) is caught, logged to stderr, and swallowed. It must never throw or change `removeWorktree`'s return value.
- Scope strictly: only tear down a Compose project whose `working_dir` label **equals** the worktree path exactly.
- The only check is `node --test`.

## Review Focus

- Docker daemon down or `docker` binary absent → teardown swallows the error and worktree removal still succeeds. (Task 2 — `does not throw when docker query fails / nothing matches`.)
- A worktree path that is a string **prefix** of another project's `working_dir` (e.g. `<worktree>-backup`) must NOT be reaped. (Task 1 — `ignores paths that only share a prefix`.)
- `docker ps` lists many unrelated projects → only the exact-match worktree's projects are returned. (Task 1 — `returns only projects whose working_dir equals the worktree`.)
- A worktree that never started a demo stack → no projects, no teardown, no throw. (Task 1 — no-match case; Task 2 — no-throw.)
- Blank / malformed `docker ps` lines and empty project names → ignored, not returned as a project. (Task 1 — `ignores blank and malformed lines`.)

---

### Task 1: `demoProjectsUnder` pure helper

**Files:**
- Modify: `lib/cleanup.ts` (add exported `demoProjectsUnder`)
- Test: `test/cleanup.test.ts` (add a `describe`/tests block; import `demoProjectsUnder`)

**Interfaces:**
- Produces: `demoProjectsUnder(worktree: string, psOutput: string): string[]` — `psOutput` is `docker ps -a` output, one line per container, each `"<project>\t<working_dir>"`. Returns the unique Compose project names whose `working_dir` equals `worktree` exactly. Order: first-seen.

- [ ] **Step 1: Write the failing tests** in `test/cleanup.test.ts`:

```ts
test('demoProjectsUnder returns only projects whose working_dir equals the worktree', () => {
  const wt = '/wt/factory__001-x__pr-1'
  const ps = [
    `playola-factory__001-x__pr-1\t${wt}`,
    `playola-demo\t${wt}`,
    `other-project\t/wt/factory__002-y__pr-1`,
  ].join('\n')
  assert.deepEqual(demoProjectsUnder(wt, ps), ['playola-factory__001-x__pr-1', 'playola-demo'])
})

test('demoProjectsUnder dedupes a project that spans several containers', () => {
  const wt = '/wt/a'
  const ps = [`p\t${wt}`, `p\t${wt}`, `p\t${wt}`].join('\n')
  assert.deepEqual(demoProjectsUnder(wt, ps), ['p'])
})

test('demoProjectsUnder ignores paths that only share a prefix', () => {
  const wt = '/wt/a'
  const ps = [`backup\t${wt}-backup`, `child\t${wt}/sub`, `sib\t/wt/b`].join('\n')
  assert.deepEqual(demoProjectsUnder(wt, ps), [])
})

test('demoProjectsUnder ignores blank and malformed lines and empty project names', () => {
  const wt = '/wt/a'
  const ps = ['', 'no-tab-here', `\t${wt}`, `  \t${wt}`, `good\t${wt}`].join('\n')
  assert.deepEqual(demoProjectsUnder(wt, ps), ['good'])
})
```

- [ ] **Step 2: Run to verify they fail**

Run: `node --test test/cleanup.test.ts`
Expected: FAIL — `demoProjectsUnder` is not exported / not a function.

- [ ] **Step 3: Implement `demoProjectsUnder(worktree: string, psOutput: string): string[]` in `lib/cleanup.ts`**

Split `psOutput` on newlines; for each line split once on `\t` into `[project, dir]`; keep lines where `dir === worktree` and `project.trim()` is non-empty; return the trimmed project names, first-seen order, deduped. Exact equality gives prefix-safety for free.

- [ ] **Step 4: Run to verify they pass**

Run: `node --test test/cleanup.test.ts`
Expected: PASS (all cleanup tests, including the four new ones).

- [ ] **Step 5: Commit**

```bash
git add lib/cleanup.ts test/cleanup.test.ts
git commit -m "feat: add demoProjectsUnder helper for scoping demo-stack teardown"
```

---

### Task 2: `tearDownDemoStacks` effect, wired into `removeWorktree`

**Files:**
- Modify: `lib/cleanup.ts` (add `tearDownDemoStacks`; call it in `removeWorktree`)
- Test: `test/cleanup.test.ts` (add a no-throw test)

**Interfaces:**
- Consumes: `demoProjectsUnder` (Task 1).
- Produces: `tearDownDemoStacks(worktree: string): void` — best-effort; queries `docker ps -a` for the project + working_dir labels, and for each project from `demoProjectsUnder` runs `docker compose -p <project> down --volumes --remove-orphans`. Never throws.

- [ ] **Step 1: Write the failing test** in `test/cleanup.test.ts`:

```ts
test('tearDownDemoStacks does not throw when docker is unavailable or nothing matches', () => {
  // A worktree path no Compose project is rooted in: either docker returns no match,
  // or docker is absent and the error is swallowed. Either way, no throw.
  assert.doesNotThrow(() => tearDownDemoStacks('/tmp/factory-no-such-worktree-xyz'))
})
```

- [ ] **Step 2: Run to verify it fails**

Run: `node --test test/cleanup.test.ts`
Expected: FAIL — `tearDownDemoStacks` is not exported / not a function.

- [ ] **Step 3: Implement `tearDownDemoStacks(worktree: string): void` in `lib/cleanup.ts`**

Wrap the whole body in `try/catch` (swallow + `console.error` on failure to query docker). Inside: call `docker ps -a --format '{{.Label "com.docker.compose.project"}}\t{{.Label "com.docker.compose.project.working_dir"}}'` via `execFileSync` (`encoding: 'utf8'`); pass to `demoProjectsUnder(worktree, out)`; for each project run `docker compose -p <project> down --volumes --remove-orphans` via `execFileSync` (`stdio: 'ignore'`) in its own inner `try/catch` so one project's failure neither aborts the others nor propagates.

- [ ] **Step 4: Wire into `removeWorktree`** in `lib/cleanup.ts`

Add `tearDownDemoStacks(worktree)` immediately after the `if (!merged && hasUnpushedCommits(...)) return false` guard and before `if (fs.existsSync(worktree)) git(repo, 'worktree', 'remove', ...)`, so a kept worktree is never torn down and the stack is reaped while its compose file still exists.

- [ ] **Step 5: Run the full cleanup suite to verify it passes and existing behavior is intact**

Run: `node --test test/cleanup.test.ts`
Expected: PASS — all prior cleanup tests plus the new no-throw test. (Against tmp worktrees, `demoProjectsUnder` matches nothing, so no `docker compose down` runs.)

- [ ] **Step 6: Live non-destructive verification**

Run a one-off: call `demoProjectsUnder(<a real worktree path>, <real \`docker ps -a\` label output>)` and confirm it lists the expected `playola-*` projects for that worktree and nothing for an unrelated one. Do NOT run the destructive teardown against an in-progress design's worktree.

- [ ] **Step 7: Commit**

```bash
git add lib/cleanup.ts test/cleanup.test.ts
git commit -m "feat: tear down a worktree's demo Docker stack when the worktree is removed"
```

---

## Self-Review

1. **Spec coverage:** teardown on removal (Task 2 Step 4), scoped by exact `working_dir` (Task 1), best-effort/no-throw (Task 2), generic/no-op for non-demo worktrees (Task 1 no-match + Task 2 no-throw), containers+volumes removed (`down --volumes --remove-orphans`, Task 2). All covered.
2. **Step scan:** each step writes exactly one thing; the only code bodies are test assertions (exact values the implementer can't invent) and the one algorithm note in Task 1 Step 3.
3. **Type consistency:** `demoProjectsUnder(worktree, psOutput): string[]` and `tearDownDemoStacks(worktree): void` used identically in both tasks.
4. **Review Focus:** five items listed; each pinned to a named test except the per-project-`down`-failure path, which is structural (inner try/catch) and partly covered by the no-throw test — called out honestly here because the no-DI style can't inject a failing `down` without real Docker.
5. **Proportion:** plan is close to the size of the ~25 lines of code it describes; bodies are tests + one algorithm line.
