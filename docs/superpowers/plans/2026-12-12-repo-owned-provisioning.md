# Repo-owned build-machine provisioning Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the factory's skills-gate failure actionable and give the two Point-Free repos a self-contained, idempotent `factory/setup`, so no repo crash-loops on uninstalled skills again.

**Architecture:** The factory stays generic — it only improves its error to point at a repo's own `factory/setup` and documents the convention + trust boundary. Each Point-Free repo (iOS, quick-interview-editor) carries one idempotent `factory/setup` that reads its *own* `factory/config.json`, installs the pfw skills via the `pfw` CLI, and verifies them. No tool-specific knowledge lives in the factory; no Point-Free files are vendored.

**Tech Stack:** TypeScript (factory, `node --test`), Bash (`factory/setup`), `pfw` CLI (Homebrew, MIT).

**Spec:** `docs/superpowers/specs/2026-12-11-repo-owned-provisioning-design.md`

## Global Constraints

- The factory must contain **no** `pfw`/Point-Free/playola specifics — error text and docs stay generic (name the convention `factory/setup`, never a tool).
- Point-Free skills install **only** via `pfw` under a licensed account; never vendored into any repo or `ai-skills`.
- `factory/setup` scripts are **idempotent** and safe to re-run; they never store credentials and must **not** attempt the interactive `pfw login` — detect and instruct instead.
- Each `factory/setup` reads skills from its own repo's `factory/config.json`; it is not given the list by the factory.
- All changes ship via PR; nothing pushed directly to protected branches (`main`/`develop`).

## Review Focus

- A repo whose `factory/config.json` has no `skills` (or no config): `factory/setup`'s config read must not crash on a missing/empty list — but these repos get no setup script, so the risk is only if the script is copied to such a repo. (Covered by the script reading `.get('skills', [])`.)
- `pfw` present but not logged in: setup must exit non-zero with the `pfw login` instruction, not silently "succeed." (Task 2 verification.)
- A declared skill still missing after `pfw install` (e.g. a typo'd name in config): setup must report which and exit non-zero. (Task 2 verification.)
- The factory error when skills are missing must still name the missing skill(s) *and* now the remedy, so neither the old behavior nor the new pointer regresses. (Task 1 test.)

---

### Task 1: Factory — actionable skills-gate error + docs (PR → `main`)

**Files:**
- Modify: `lib/agents.ts` (the `linkSkills` throw, ~line 113)
- Modify: `test/agents.test.ts` (the existing "refuses to start when a listed skill is not installed" tests, ~line 196)
- Modify: `README.md` (add a convention note near the `config.json` `skills` row, ~line 63; and a short trust-boundary note)

**Interfaces:**
- Produces: the generic phrase repos point at — `factory/setup`. No new exported symbols.

- [ ] **Step 1: Update the two failing tests** in `test/agents.test.ts` so each `assert.rejects(runAgent(...), …)` also requires the message to mention the remedy. Change the match to assert both the skill name and `factory/setup`, e.g. `/pfw-testing[\s\S]*factory\/setup/` (and the same for the "no readable SKILL.md" case).

- [ ] **Step 2: Run the tests, verify they fail**

Run: `node --test test/agents.test.ts`
Expected: the two "refuses to start …" tests FAIL (message lacks `factory/setup`).

- [ ] **Step 3: Amend the throw in `lib/agents.ts` `linkSkills`** so the error keeps naming the missing skills and appends a generic remedy — the operator should run the repo's own `factory/setup`. Keep it tool-agnostic (no `pfw`). Suggested: `… are not installed in <dir>: <missing>. Run this repo's \`factory/setup\` to install the skills it declares.`

- [ ] **Step 4: Run tests, verify they pass**

Run: `node --test test/agents.test.ts`
Expected: PASS.

- [ ] **Step 5: Add docs to `README.md`** — (a) a convention line near the `skills` config row: a repo that needs skills/tools beyond the baseline ships an idempotent `factory/setup` ([Scripts to Rule Them All](https://github.blog/engineering/scripts-to-rule-them-all/) style) that installs them; the factory points to it but does not run it. (b) A short trust-boundary note: the factory runs each allowlisted repo's build and whatever setup you run for it on the host, so the `sync.json` repo list is the trust boundary — only add repos you vouch for.

- [ ] **Step 6: Run the full suite**

Run: `npm test`
Expected: all pass (was 562).

- [ ] **Step 7: Commit, push a branch, open PR → `main`**

```bash
git add lib/agents.ts test/agents.test.ts README.md docs/superpowers
git commit -m "Point the skills-gate error at the repo's factory/setup; document the convention"
```

### Task 2: playola-radio-ios — `factory/setup` (PR → `develop`)

**Files (in a worktree of `~/playola/playola-radio-ios` off `origin/develop`):**
- Create: `factory/setup` (executable, `chmod +x`)
- Modify: `CLAUDE.md` (the pfw section, ~lines 57–72 — add a build-machine-setup pointer)

**Interfaces:**
- Consumes: the repo's own `factory/config.json` `skills` list.
- Produces: an idempotent provisioning entrypoint named `factory/setup` (the name Task 1's error points at).

- [ ] **Step 1: Write `factory/setup`** — idempotent Bash:
  1. `command -v pfw` or `brew install pointfreeco/tap/pfw`.
  2. If `pfw status` is not "Logged in: yes", print `Run: pfw login` to stderr and `exit 1`.
  3. `pfw install --tool claude` and `pfw install --tool codex`.
  4. Read `skills` from `factory/config.json`; for each, require `~/.claude/skills/<name>/SKILL.md` readable; report any missing and `exit 1`, else print success.
  `set -euo pipefail`; must be re-runnable.

- [ ] **Step 2: `chmod +x factory/setup` and run it**

Run: `./factory/setup`
Expected: PASS (pfw already installed + logged in on this machine; all 11 declared skills resolve). Run it twice to confirm idempotence.

- [ ] **Step 3: Add a pointer in `CLAUDE.md`** pfw section: one or two lines — "Build-machine setup: run `./factory/setup` (installs these skills via Point-Free's `pfw`; requires a PF subscription + `pfw login`)."

- [ ] **Step 4: Commit, push branch, open PR → `develop`**

```bash
git add factory/setup CLAUDE.md
git commit -m "Add factory/setup to provision the pfw skills this repo's build needs"
```

### Task 3: quick-interview-editor — `factory/setup` (PR → `main`)

**Files (in a worktree of the QIE repo off `origin/main`):**
- Create: `factory/setup` (executable) — **identical** generic script as Task 2 (reads this repo's own `config.json`; its 9 `pfw-*` skills).
- Modify: `CLAUDE.md` if present (same pointer); if there is no pfw section or no CLAUDE.md, add a short note to the repo's README or a `factory/README` instead.

**Interfaces:**
- Consumes: the repo's own `factory/config.json` `skills` list.
- Produces: `factory/setup`.

- [ ] **Step 1: Add `factory/setup`** (same content as Task 2 — it is generic by reading `factory/config.json`), `chmod +x`.

- [ ] **Step 2: Run it**

Run: `./factory/setup`
Expected: PASS (9 pfw skills resolve); idempotent on re-run.

- [ ] **Step 3: Add the setup pointer** to the repo's `CLAUDE.md` (or README/`factory/README` if no suitable CLAUDE.md section exists).

- [ ] **Step 4: Commit, push branch, open PR → `main`**

```bash
git add factory/setup CLAUDE.md
git commit -m "Add factory/setup to provision the pfw skills this repo's build needs"
```
