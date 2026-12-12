# Telling a stalled build from a slow one

Date: 2026-12-12
Status: approved (small change)

## Intent / why

marge-web shows long-but-active builds as "No progress" (role `quiet`,
which reads as *stalled*) even while the build is working hard. A build's
status is derived in the factory from the gap since its last **lifecycle**
event (`lib/snapshot.ts`, `QUIET_MS = 1h`). A long implement phase emits no
lifecycle event between `pr started` and `pr implemented`, so after an hour
it flips to `no_progress` even though the implement agent is writing its
trace every few seconds.

Observed 2026-12-12: `playola-005-classifier-model-grid` PR 1 ran ~70 min
(it even auto-compacted its context once), writing its trace continuously,
yet marge-web flagged it as stalled.

## Goals

- Distinguish a build that is *slow but alive* from one that is *truly
  frozen*, so marge-web's "No progress" means something.
- Introduce **no new** false stalls.

## Non-goals / anti-goals

- No richer sub-phase progress events on the timeline (possible later; more
  plumbing, noisier `events.jsonl`).
- No marge-web UI change — it renders whatever status the factory sends.
- Not trying to catch a process that is alive and writing but logically
  wedged; trace silence is the signal.

## Constraints

- marge-web is **push-only**: the factory `POST`s a snapshot to
  `/v1/factory/sync`; marge-web never reaches back to the factory box. Any
  liveness signal must be computed on the factory and carried in the
  payload — or consumed before the payload, as here.
- The `no_progress` vs `running` decision already happens factory-side in
  `lib/snapshot.ts`, so the whole core fix lives in this repo. One PR.

## Approaches considered

1. **Trace-mtime liveness rescue (chosen).** Use the newest mtime among the
   active run's trace files as a liveness signal. A build that looks quiet by
   event-gap but whose trace moved recently stays `running`. Smallest change,
   reuses an existing truth signal, cannot create new false stalls.
2. **Periodic heartbeat / sub-phase events.** Emit "still implementing" or
   per-commit events during long phases. Richer timeline but more plumbing
   and a noisier event log. Deferred.
3. **Process-liveness flag only.** Report whether `build.pid` is alive.
   Simplest, but a hung-but-alive process still reads as working; weaker
   signal than trace mtime. (`building` already exists for other uses.)

## Decisions (the how)

- **Progress signal:** the newest mtime among the **streamed** trace files
  (`*.jsonl`) in `runs/<basename(repoPath)>-<claim.design>-build/traces/`,
  exposed as `WatchedRepo.lastProgressAt: string | null`.
- **Real writes vs. liveness.** The trace write stream grows the `.jsonl` on
  real agent output, but `agents.ts` also ran a 30 s heartbeat (`fs.utimes`)
  that bumped the same file's mtime so `deploy/auto-update.sh` would not take a
  running agent for idle. That heartbeat made mtime mean "alive", not
  "working" — a hung agent would look busy until its timeout (up to the 4 h
  implement timeout). The heartbeat now touches a separate `<trace>.alive`
  sidecar instead; `auto-update.sh` still sees a fresh file (it scans any file
  under `runs/`), while the `.jsonl` mtime records only real output.
  (Outside-voice vendors buffer and write their trace only at the end, so they
  get no mid-run progress signal and fall back to the existing event-gap rule —
  no regression.)
- **Computed in** `realSyncEffects.repos()` (`lib/sync.ts`), which already
  touches the filesystem per repo. `lib/snapshot.ts` stays pure (takes the
  value, does no I/O) so it remains unit-testable.
- **Shared-directory guard.** The run directory is keyed by clone basename and
  design, so two different clones with the same basename building the same
  design share one traces directory. Activity there can't be attributed, so a
  build whose traces directory is shared gets `lastProgressAt = null` (no
  rescue) rather than being kept alive by the other build's writes.
- **Rescue-only rule:** a build becomes `no_progress` only when the event gap
  ≥ `QUIET_MS` (1h) **and** the trace has been silent ≥ `PROGRESS_FRESH_MS`.
  If the event gap ≥ 1h but the trace is fresh, it stays `running`. This can
  only move builds *out of* `no_progress`, never into it — so no new false
  stalls, and the existing "nothing new for over an hour" tests (which have no
  trace activity) still read as `no_progress`.
- **Threshold:** `PROGRESS_FRESH_MS = 5 min` of trace silence.

## Left to the builder

- Exact wording of the `running` reason while in a long phase (e.g. keep
  "Implementing." or note it's actively working).
