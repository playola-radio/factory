# `factory watch`: survive transient GitHub blips and self-heal pauses

Date: 2026-11-29. Status: proposed. Size: small change.

## Intent and why

A single transient GitHub error can sideline a watched repo indefinitely. On 2026-11-29 a
`factory build` for `marge-web` made a read-only `gh api graphql` call to fetch PR #35's review state,
GitHub answered `HTTP 504` (Gateway Timeout) twice, the error went unhandled to `main().catch`, the
process exited 1, and the watcher parked `marge-web` (`lib/watch.ts:90`). Because the `paused` map is
in-memory and the watch loop never exits, the pause only clears on a factory code deploy
(auto-update restart) or a manual `launchctl kickstart`. marge-web would have sat parked until one of
those happened.

Two fixes, from the approaches below: (1) retry transient GitHub/network errors on **idempotent** calls
so a blip never aborts a build, and (2) auto-un-park a paused repo after a cooldown so any pause that
still slips through self-heals without a human.

## Goals

- A one-off (or few-second) GitHub `5xx`/timeout/DNS blip on a read never fails a build or parks a repo.
- A repo parked for any reason becomes eligible to build again on its own after a bounded cooldown.
- Keep the existing anti-thrash property: a genuinely broken build must not re-run in a tight loop.

## Non-goals / anti-goals

- **Not** auto-retrying mutating GitHub calls (`pr create`/`comment`/`merge`, review replies, reactions).
  On a 504 the request may already have applied server-side, so a blind retry risks a duplicate comment,
  reply, or reaction. These recover via the cooldown instead (see Known limitation).
- **Not** changing launchd supervision, `auto-update.sh`, or the marge sync loop — all already resilient
  (KeepAlive restarts a dead process; the sync loop already catches post failures and retries).
- **Not** reclassifying exit codes / removing the pause (rejected approach B below): too easy to thrash
  a truly broken repo every poll.
- Anti-goal: a broken build (bad auth, missing dep, real gate failure) silently retrying forever and
  burning agent time. The cooldown must be long enough that this stays rare and visible.

## Constraints

- All GitHub calls already funnel through one helper, `gh` (`lib/workshop.ts:129`), plus `git` network
  calls (`git fetch` in `baseView`, `git push`). Retry belongs at/near that helper.
- `gh` is called from synchronous code paths in `workshop.ts`, so the inter-retry delay must be a
  synchronous sleep (e.g. `Atomics.wait` on a `SharedArrayBuffer`) to avoid rippling async through the
  callers. Builds are long-running and single-per-repo, so a few blocking seconds is fine.
- The `paused` map is read by `realSyncEffects` to report `exitCode` to marge and is part of the sync
  `signature()` (`lib/sync.ts:179`). Un-parking by mutating that map automatically changes the signature,
  so marge sees the repo go un-stopped on the next sync with no extra wiring.

## Approaches considered

- **A — Retry idempotent calls + cooldown auto-un-park (chosen).** Surgical retry removes ~all false
  pauses; the cooldown bounds the blast radius of any pause (transient or not) without a tight loop.
- **B — Reclassify exits so infra errors never park, only gate/review failures do.** Rejected: a
  genuinely broken repo setup would re-run every 5-minute poll forever.
- **1-only — just the retry, no cooldown.** Rejected as the chosen scope: still leaves any non-retried
  failure parked until a deploy. The user approved retry **and** cooldown.

## The design

### Retry on idempotent calls

Add a small retry wrapper used only for read/idempotent subprocess calls. A call is retried only when it
fails with a transient signature in stderr: HTTP `502`/`503`/`504`, `timeout`, rate-limit (secondary rate
limit / `was submitted too quickly`), or network (`could not resolve host`, connection reset/refused).
Anything else (e.g. `HTTP 404`, auth, a real GraphQL error) fails immediately as today.

- Attempts: a small fixed cap (≈3 total) with short backoff (e.g. ~2s, ~4s, ~8s via a synchronous sleep).
- Applied to the **idempotent** sites: the PR-state `gh api graphql` read (`workshop.ts:236`), the two
  `gh pr list` reads (202, 207), the comment-body read (228), and `git fetch` in `baseView`
  (`workshop.ts:142`). Builder may add a sibling retry for `git fetch` in the same spirit.
- **Not** applied to the mutating sites (203, 271, 274, 277, 278, 280, 281) or `git push`.

### Cooldown auto-un-park

The watcher currently skips a repo iff it is in `paused` (`lib/watch.ts:84`). Change `paused` to remember
*when* a repo was parked, and treat a repo as paused only while it is within the cooldown window:

- Store the pause time alongside the exit code (e.g. `paused: Map<string, { code, at }>`, or a parallel
  timestamp map — builder's call).
- In the skip check, a repo past its cooldown is removed from `paused` and becomes eligible to build
  again on the next poll.
- Cooldown: **30 minutes** (a constant; poll stays 300s). Long enough that a truly broken build retries
  at most ~twice an hour (not every 5 minutes), short enough that a transient pause heals quickly.
- `realSyncEffects` keeps reading `exitCode` from the map; when a repo is un-parked the entry is gone, so
  `exitCode` reverts to `null` and the signature changes, and marge shows it running again automatically.

### Known limitation (accepted)

Mutating GitHub calls are not auto-retried. If one fails transiently, the build still exits non-zero and
the repo parks; the cooldown then re-runs the build, which resumes via `startOrResume`. A resumed build
re-reads PR state and re-attempts steps, so a mutation that *did* apply server-side before a 504 could be
attempted again (e.g. a duplicate review reply). This matches today's behavior on a deploy-triggered
restart and is out of scope to fully fix here.

## Left to the builder

- Exact shape of the retry wrapper and where it lives (a helper in `workshop.ts`, or a tiny shared util).
- Exact transient-stderr matcher and the backoff/sleep mechanism (`Atomics.wait` suggested).
- Shape of the pause record (`{code, at}` vs parallel map) and the constant's name/location.
- Tests: extend `test/watch.test.ts` (a paused repo becomes eligible after the cooldown; stays parked
  before it) and keep `test/snapshot.test.ts` green (the `exitCode` → "stopped" reason is unchanged).
  Add a unit test for the transient-vs-fatal classifier.
