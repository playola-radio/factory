# Tear down a worktree's demo Docker stack when the worktree is removed

## Intent / why

Factory builds spin up per-worktree demo Docker stacks (Compose projects, each with a
Postgres volume holding a restored production DB) during the UX-evidence step. When a
design completes (merge) or is abandoned, the factory removes the worktree but leaves its
Docker stack behind inside Colima. Those containers + volumes accumulate and fill the VM
disk — the root of the disk-space build failures. Tear each stack down at the moment its
worktree is removed, so stacks never outlive their worktree.

## Goals

- When the factory removes a worktree, also remove the Docker containers **and volumes** of
  any Compose project rooted in that worktree.
- Generic across repos — no playola-specific project names. A clean no-op for repos or
  worktrees that never started a demo stack (iOS, Android, the factory repo itself).
- Best-effort: a Docker/Colima failure (daemon down, Docker absent) must never block or
  fail worktree removal.

## Non-goals

- Reaping stacks whose worktree still exists (an in-progress design). A resumed build
  reuses that same stack, so it is not a leak. (Catching crash-orphans whose design is
  still in progress was Option B, a standalone periodic reaper — deferred.)
- Touching any container that is not part of a Compose project rooted in the worktree.

## Anti-goals (failure even if it technically works)

- Ever tearing down an **active** build's stack or deleting a live restored DB. Prevented by
  scoping strictly to the exact worktree being removed: only worktrees the factory is
  itself removing reach this code, and we match the stack by that worktree's own path.

## Constraints

- `lib/cleanup.ts` uses direct `execFileSync` (no dependency injection) and is tested
  against real git repos in tmp dirs (`test/cleanup.test.ts`). Match that style, and keep
  the new hook hermetic-safe: if Docker is absent or errors, swallow it and no-op so the
  existing tmp-dir tests stay green without Docker.
- `removeWorktree` has two callers — merge (`lib/workshop.ts:310`, `merged=true`) and
  abandon (`removeDesignWorktrees` → `bin/factory.ts:113`). Don't change its signature or
  its git/branch/scratch behavior.
- Every demo container carries `com.docker.compose.project`,
  `com.docker.compose.project.working_dir`, and `com.docker.compose.project.config_files`
  labels. `working_dir` is the worktree root; `config_files` is the compose file inside it.

## Approaches considered

- **A — hook in `removeWorktree` (chosen).** Tear down the worktree's stack as part of the
  factory's own worktree removal. Fires exactly on merge/abandon, scoped to the worktree we
  already own, provably safe, lands as a PR in the factory repo.
- **B — standalone periodic reaper (launchd).** Sweeps all factory Compose projects and
  reaps any whose worktree is gone. Catches crash-orphans too, but is an external ops job
  and a heuristic. Deferred; can be added later as a backstop if crash-orphans accumulate.
- **Both.** A now, B later only if needed.

Chosen **A** because the steady-state accumulation happens precisely when a design completes
and its worktree is removed, which is exactly the chokepoint `removeWorktree` owns.

## The how (decided)

In `lib/cleanup.ts`, inside `removeWorktree`, **before** deleting the git worktree:

1. Pure, exported helper `demoProjectsUnder(worktree, psOutput)`: given the worktree path
   and the tab-separated `project\tworking_dir` lines from `docker ps -a`, return the unique
   set of Compose project names whose `working_dir` equals the worktree path exactly. Unit
   tested (exact match, multiple projects in one worktree, no match, blank/malformed lines).
2. Best-effort effect `tearDownDemoStacks(worktree)` (module-level, direct `execFileSync`,
   like `git`/`gitOk`): run `docker ps -a --format '{{.Label "com.docker.compose.project"}}
   \t{{.Label "com.docker.compose.project.working_dir"}}'`, pass to `demoProjectsUnder`, and
   for each project run `docker compose -p <name> down --volumes --remove-orphans`. Wrap the
   whole thing so any error (no Docker, daemon down, teardown failure) is caught, logged to
   stderr, and swallowed — removal of the worktree then proceeds normally.

Ordering: tear down the Docker stack **first**, then remove the git worktree. The worktree
(and its compose file) still exists during teardown, so Compose can resolve the project
cleanly; and nothing about worktree removal depends on the teardown succeeding.

Scope/safety: match `working_dir` **exactly** to the worktree being removed. An active
build's stack lives under a different worktree and is never matched.

## What's left to the builder

- Final `docker ps` format flags and whether `docker compose -p <name> down -v` needs the
  compose file passed explicitly (`--project-directory <worktree>` / `-f <config_files>`)
  on the installed Compose version; prefer whatever reliably removes containers + the
  project's named volumes while the worktree still exists.
- Exact log wording for a swallowed failure.
- Tests: unit tests for `demoProjectsUnder`; confirm the existing `test/cleanup.test.ts`
  cases stay green (the Docker call is a best-effort no-op against tmp worktrees).
