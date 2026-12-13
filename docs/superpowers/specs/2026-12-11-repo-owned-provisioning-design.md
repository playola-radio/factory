# Repo-owned build-machine provisioning (`factory/setup`)

**Date:** 2026-12-11
**Status:** proposed — awaiting owner approval

## Intent / why

When a repo's `factory/config.json` declares skills that are not installed on a
build machine, the factory build dies at the skills gate (`lib/agents.ts`
`linkSkills`) with a cryptic `… lists skills that are not installed …` error and
**no guidance on how to fix it**. We just hit this live: playola-radio-ios declares
10 `pfw-*` Point-Free skills that were never on this machine; the build exited 1 and
the repo crash-looped every 30 minutes until we reverse-engineered that the skills
come from Point-Free's `pfw` CLI and installed them by hand.

We want: each repo owns how a machine is provisioned to build it; the factory stays
generic (no knowledge of `pfw` or any specific tool); and there are no cross-repo
interdependencies, so a clone of the factory with a completely different repo set
still works.

## Goals

- A repo can fully describe + script its own machine provisioning, self-contained.
- The factory's skills-gate failure is **actionable**: it points the operator at the
  repo's own setup instead of requiring reverse-engineering.
- The factory remains open-source and tool-agnostic; adding a repo adds no factory code.
- Roll the convention out to **every allowlisted repo at once**, so no repo is left
  with the same latent cryptic failure (quick-interview-editor has the identical
  `pfw-*` landmine today).

## Non-goals

- The factory **auto-running** repo setup scripts. Deferred deliberately (see
  Approaches); the factory only *points to* the script.
- Sandboxing / ephemeral runners / egress allowlists. Those harden against *untrusted*
  code; this factory builds a hand-curated private allowlist, so they're out of scope
  (notes kept for if the factory ever builds public repos/forks).
- Changing the skills gate's fail-fast behavior — only its message.
- Vendoring Point-Free's skills anywhere. They are subscriber-licensed; they install
  only via `pfw` under a licensed account, never copied into `ai-skills` or a repo.

## Anti-goals (failure even if it "works")

- Any `pfw` / Point-Free / playola specifics baked into the factory.
- One repo's setup depending on another repo.
- Fixing iOS while leaving quick-interview-editor (same skills) to crash-loop later.

## Constraints

- `factory/config.json` is JSON (no comments) — human/setup guidance lives in a sibling
  file/script, not the JSON.
- `pfw login` is interactive + credentialed — a setup script can install the CLI and run
  `pfw install`, but must *detect and instruct* for login, never store credentials.
- `ux-evidence` (declared by some repos) already ships via `ai-skills/install.sh` as part
  of baseline factory install — it is not a per-repo provisioning concern.

## Trust model (the security question, settled)

The factory is a persistent, self-hosted-runner-equivalent. Industry guidance
([Wiz](https://www.wiz.io/blog/github-actions-security-guide),
[qaskills](https://qaskills.sh/blog/ci-self-hosted-runner-isolation)) is consistent: the
danger is *untrusted* code (public repos, forks) on a persistent runner; the recommended
control is a **curated repository allowlist**. The factory already runs each repo's tests,
`make demo-env`, and build tooling on the host every build — so a `factory/setup` script is
**not a new trust boundary**. The boundary is, and always was, the `sync.json` repo list,
which the owner curates by hand. "Babysit which repos I add" is exactly that control, made
explicit. This is why the factory *points to* but does **not auto-run** setup: it keeps the
new execution surface at zero and leaves the operator in the loop.

## Approaches considered

- **A. Hardcode skill-install logic in the factory.** Rejected — not open-source-clean;
  creates per-tool knowledge and cross-repo coupling.
- **B. Factory auto-runs each repo's `factory/setup` once per machine at onboarding.**
  Viable and standard within a trusted allowlist (the runner already runs repo code), but
  **deferred**: adds an execution surface + per-machine state, and the owner prefers to stay
  in the loop for now. Remains an available future step.
- **C. (chosen) Repo owns an idempotent `factory/setup`; factory stays generic and only
  points to it on failure; the `sync.json` allowlist is the documented trust boundary.**
  Matches GitHub's [Scripts to Rule Them All](https://github.blog/engineering/scripts-to-rule-them-all/)
  (`script/bootstrap` + `script/setup`, idempotent) and Dev Container lifecycle guidance
  ("keep setup logic in repository scripts"). Zero interdependency; a clone with any repo
  set just works.

## The design (decided)

### 1. Factory (open-source, generic — one change, applies to all repos)

- **Actionable error.** In `lib/agents.ts` `linkSkills`, when skills are missing, extend the
  thrown message to tell the operator to run the repo's own provisioning — generically, e.g.:
  *"… Run this repo's `factory/setup` to install the skills it declares (see the repo's
  setup)."* No tool names. (Builder decides whether to plumb the worktree path into the
  message for an absolute path, or keep it relative.)
- **Docs.** In the factory `README.md`: (a) a short **convention** note — a repo that needs
  tools/skills beyond the baseline ships an idempotent `factory/setup`
  (Scripts-to-Rule-Them-All style); (b) a short **trust-boundary** note — the factory runs
  each allowlisted repo's build and any setup you run for it on the host; the `sync.json`
  list is the trust boundary, so only add repos you vouch for.

### 2. Repos that need provisioning — rolled out together (no repo left behind)

Both Swift/Point-Free repos get an idempotent `factory/setup`:

- **playola-radio-ios** (base `develop`) and **quick-interview-editor** (base `main`).
- Each `factory/setup`: ensure `pfw` CLI (`brew install pointfreeco/tap/pfw` if missing) →
  if not logged in, print the `pfw login` instruction and stop → `pfw install --tool claude`
  (and `--tool codex`) → verify every skill in that repo's `config.json` resolves under
  `~/.claude/skills`. Idempotent and safe to re-run.
- Add a one-line pointer to `factory/setup` from each repo's `CLAUDE.md` pfw section.

### 3. Repos that need nothing beyond baseline — DECIDED: only-where-needed

`playola`, `playola-radio-android`, `marge-web`, and the factory itself declare no skills
beyond `ux-evidence` (baseline), so they get **no** `factory/setup`. The factory points to
`factory/setup` *if present*; the convention is documented so any repo adopts it when it
gains a need. Rationale: the generic factory change already covers every repo uniformly;
empty setup scripts would be maintenance noise that drifts and implies provisioning where
there is none; and this scales to clones with arbitrary repo sets (most need nothing).

## What's left to the builder

- Exact wording of the generic error (and whether to plumb the worktree path).
- Whether `factory/setup` installs via `brew` directly or checks-and-instructs for the CLI
  too (lean: install the CLI, instruct only for the credentialed `pfw login`).
- Whether to install `--tool codex` in addition to `--tool claude`.
- A factory test asserting the new error message points at `factory/setup`.

## Delivery

Coordinated batch (all via PR; nothing pushed to protected branches directly):

1. **factory → `main`** — `agents.ts` message + README docs + test.
2. **playola-radio-ios → `develop`** — `factory/setup` + CLAUDE.md pointer.
3. **quick-interview-editor → `main`** — `factory/setup` + CLAUDE.md pointer.
4. *(only if 3(b) chosen)* trivial `factory/setup` to playola / android / marge-web / factory.
