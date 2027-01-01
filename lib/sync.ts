import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { gzipSync } from 'node:zlib'

import { lockHeld, repoIdFromRemote } from './build.ts'
import { CATALOG, countDesigns, snapshot } from './snapshot.ts'
import type { LoggedEvent, WatchedRepo } from './snapshot.ts'
import { derivedUuid, legacyRunId } from './store.ts'
import type { Store } from './store.ts'
import type { Onboarder } from './onboard.ts'
import type { OwnerAnswerer } from './ownerAnswers.ts'
import { repoEntries } from './repos.ts'
import type { ResultStore, Watched } from './repos.ts'
import type { Requirement } from './requirements.ts'
import { MAX_RESULTS, UUID, answerProblem, answerResultProblem, checkRequirements, cleanRepos, isText, isUtcTime, readOwnerAnswers, readRequests } from './syncRules.ts'
import type { AnswerResult, OnboardRequest, OnboardResult, RepoEntry } from './syncRules.ts'
import type { Paused, RepoConfig } from './watch.ts'

// Pushes the factory's state to the report server (POST /v1/factory/sync, contract in docs/reporting.md): on every
// change, and once a minute when nothing changed.

const POLL_MS = 5_000
const HEARTBEAT_MS = 60_000
const RETRY_MS = 60_000
const MAX_EVENTS = 500
const MAX_ARTIFACTS = 50
const MAX_HISTORY_BYTES = 4 * 1024 * 1024
const DEFAULT_URL = 'https://api.marge.playola.fm'

export interface SyncEffects {
  store: Store
  // Changes whenever something the page shows may have changed; cheap enough to read every few seconds.
  signature(): string
  repos(): WatchedRepo[]
  // Resolves the response status; rejects when no response came back.
  // The reply is the parsed JSON of a 200, or null when it was not JSON or the status was not 200.
  post(url: string, token: string, body: string): Promise<{ status: number; reply: unknown }>
  // The requirement list, each watched repo's checks and the answers waiting to go; null sends none of them.
  onboarding(): { requirements: Requirement[]; repos: RepoEntry[]; answers: OnboardResult[] } | null
  received(requests: OnboardRequest[]): void
  delivered(ids: string[]): void
  // Commits the owner's answers sent back from the report server and keeps their results to send; null takes none.
  answerer: OwnerAnswerer | null
  now(): Date
  sleep(ms: number, signal: AbortSignal): Promise<void>
  log(message: string): void
}

interface Artifact {
  id: string
  kind: 'pr_report' | 'metrics_report' | 'pr_score'
  at: string
  body: object
}

interface Line {
  end: number
  event: LoggedEvent | null
}

function problemWith(event: LoggedEvent): string | null {
  if (!UUID.test(event.id) || !UUID.test(event.runId)) return 'its id or run id is not a lower-case uuid'
  if (!isUtcTime(event.at)) return `its time "${event.at}" is not a UTC time`
  if (!isText(event.repo, 200) || !isText(event.design, 200) || !isText(event.type, 60)) return 'its repo, design or type is missing or too long'
  if (event.pr !== undefined && (!Number.isInteger(event.pr) || event.pr < 1)) return `its PR "${event.pr}" is not a positive whole number`
  if (event.artifactId !== undefined && !UUID.test(event.artifactId)) return 'its report id is not a lower-case uuid'
  return null
}

// Every complete line of the event log with the byte offset just past it. Lines written before events had ids get
// ones derived from where they sit, and the run of the latest claim of their design before them.
function readLog(text: string, log: (message: string) => void, cursor: number): Line[] {
  const lines: Line[] = []
  const claimedAt = new Map<string, string>()
  let offset = 0
  for (const line of text.split('\n').slice(0, -1)) {
    const start = offset
    offset += Buffer.byteLength(line) + 1
    const skip = (why: string) => {
      if (offset > cursor) log(`Not sending event log line at byte ${start} to the report server: ${why}.`)
      lines.push({ end: offset, event: null })
    }
    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(line)
    } catch {
      skip('it is not JSON')
      continue
    }
    if (typeof parsed !== 'object' || parsed === null) {
      skip('it is not an event')
      continue
    }
    const design = `${parsed.repo}\n${parsed.design}`
    if (parsed.type === 'design claimed' && parsed.runId === undefined) claimedAt.set(design, String(parsed.at))
    const event = {
      ...parsed,
      id: parsed.id ?? derivedUuid(`${start}:${line}`),
      runId: parsed.runId ?? legacyRunId(String(parsed.repo), String(parsed.design), claimedAt.get(design) ?? 'unclaimed'),
    } as LoggedEvent
    const problem = problemWith(event)
    if (problem) skip(problem)
    else lines.push({ end: offset, event })
  }
  return lines
}

// The log's events as they are sent, with the ids and run ids older lines lack filled in the same way.
export function resolvedEvents(text: string): LoggedEvent[] {
  return readLog(text, () => {}, 0).flatMap(({ event }) => (event ? [event] : []))
}

const ARTIFACT_KINDS: Partial<Record<LoggedEvent['type'], Artifact['kind']>> = { 'metrics report': 'metrics_report', 'pr scored': 'pr_score' }

function readArtifact(store: Store, event: LoggedEvent): Artifact | null {
  const id = event.artifactId
  if (!id) return null
  const body = store.artifact(id)
  return body && { id, kind: ARTIFACT_KINDS[event.type] ?? 'pr_report', at: event.at, body }
}

// One push built from one full read of the state, carrying the oldest history the report server has not accepted yet.
function nextPush(effects: SyncEffects) {
  const { store, log } = effects
  const text = store.eventLog()
  // A log cut shorter than the cursor was replaced; send it from the start, since the report server ignores ids it already has.
  const saved = store.syncCursor()
  const cursor = saved > Buffer.byteLength(text) ? 0 : saved
  const lines = readLog(text, log, cursor)
  const watched = effects.repos()
  const onboarding = effects.onboarding()
  const part: { requirements?: Requirement[]; repos?: RepoEntry[]; results?: OnboardResult[]; answerResults?: AnswerResult[] } = {}
  const rejectedIds: string[] = []
  const rejectedAnswerIds: string[] = []
  let moreAnswers = false
  if (onboarding) {
    checkRequirements(onboarding.requirements)
    part.requirements = onboarding.requirements
    part.repos = cleanRepos(onboarding.repos, onboarding.requirements, log)
    const results: OnboardResult[] = []
    const seen = new Set<string>()
    for (const result of onboarding.answers) {
      if (seen.has(result.id)) continue
      const why = answerProblem(result, onboarding.requirements)
      if (why) {
        log(`Not sending the answer to add request ${result.id} to the report server: ${why}.`)
        rejectedIds.push(result.id)
        seen.add(result.id)
      } else if (results.length === MAX_RESULTS) moreAnswers = true
      else {
        results.push(result)
        seen.add(result.id)
      }
    }
    if (results.length > 0) part.results = results
  }
  const answerResults: AnswerResult[] = []
  for (const result of effects.answerer?.results() ?? []) {
    const why = answerResultProblem(result)
    if (why) {
      log(`Not sending the result of owner answer ${result.id} to the report server: ${why}.`)
      rejectedAnswerIds.push(result.id)
    } else if (answerResults.length === MAX_RESULTS) moreAnswers = true
    else answerResults.push(result)
  }
  if (answerResults.length > 0) part.answerResults = answerResults
  const events: object[] = []
  const artifacts: Artifact[] = []
  let end = cursor
  let bytes = Buffer.byteLength(JSON.stringify(part))
  const pending = lines.filter((line) => line.end > cursor)
  for (const { end: lineEnd, event } of pending) {
    if (event) {
      const artifact = readArtifact(store, event)
      const sent = { id: event.id, runId: event.runId, at: event.at, repo: event.repo, design: event.design, pr: event.pr ?? null, type: event.type, artifactId: artifact ? artifact.id : null }
      const size = Buffer.byteLength(JSON.stringify(sent)) + (artifact ? Buffer.byteLength(JSON.stringify(artifact)) : 0)
      if (events.length === MAX_EVENTS || (artifact && artifacts.length === MAX_ARTIFACTS) || (events.length > 0 && bytes + size > MAX_HISTORY_BYTES)) break
      events.push(sent)
      if (artifact) artifacts.push(artifact)
      bytes += size
    }
    end = lineEnd
  }
  const known = lines.flatMap((line) => (line.event ? [line.event] : []))
  const body = {
    catalog: part.requirements ? { ...CATALOG, requirements: part.requirements } : CATALOG,
    snapshot: { ...snapshot(watched, known, effects.now()), ...(part.repos && { repos: part.repos }) },
    events,
    artifacts,
    ...(part.results && { onboardResults: part.results }),
    ...(part.answerResults && { answerResults: part.answerResults }),
  }
  return {
    body,
    end,
    artifactIds: artifacts.map((artifact) => artifact.id),
    sentIds: (part.results ?? []).map((result) => result.id),
    rejectedIds,
    sentAnswerIds: answerResults.map((result) => result.id),
    rejectedAnswerIds,
    more: moreAnswers || end < (pending.at(-1)?.end ?? cursor),
  }
}

// The body the next push would carry, without its history, for looking at what the factory is about to say about repos.
export function previewBody(effects: SyncEffects): string {
  return JSON.stringify({ ...nextPush(effects).body, events: [], artifacts: [] }, null, 2)
}

// Where to report, or why reporting is off.
export function reportTarget(env: NodeJS.ProcessEnv): { url: string; token: string } | string {
  const url = (env.FACTORY_REPORT_URL ?? env.MARGE_API_URL ?? DEFAULT_URL).replace(/\/+$/, '')
  const token = env.FACTORY_REPORT_TOKEN?.trim()
  if (!token) return 'FACTORY_REPORT_TOKEN is not set, so the factory is not reporting to a report server.'
  if (!url) return `${env.FACTORY_REPORT_URL !== undefined ? 'FACTORY_REPORT_URL' : 'MARGE_API_URL'} is empty, so the factory is not reporting to a report server.`
  return { url, token }
}

export async function syncLoop(env: NodeJS.ProcessEnv, effects: SyncEffects, stop: Promise<void>): Promise<void> {
  const target = reportTarget(env)
  if (typeof target === 'string') return effects.log(target)
  const { url, token } = target

  let stopping = false
  const waking = new AbortController()
  void stop.then(() => {
    stopping = true
    waking.abort()
  })
  let sentSignature: string | null = null
  let heartbeatAt = 0
  let retryAt = 0
  let more = false

  while (!stopping) {
    const now = effects.now().getTime()
    try {
      const signature = effects.signature()
      if (now >= retryAt && (more || signature !== sentSignature || now >= heartbeatAt)) {
        const push = nextPush(effects)
        if (push.rejectedIds.length > 0) effects.delivered(push.rejectedIds)
        if (push.rejectedAnswerIds.length > 0) effects.answerer?.delivered(push.rejectedAnswerIds)
        const { status, reply } = await effects.post(`${url}/v1/factory/sync`, token, JSON.stringify(push.body))
        if (status !== 204 && status !== 200) throw new Error(`the report server answered ${status}`)
        if (status === 200) effects.received(readRequests(reply, effects.log))
        effects.store.saveSyncCursor(push.end)
        for (const id of push.artifactIds) effects.store.forgetArtifact(id)
        sentSignature = signature
        heartbeatAt = now + HEARTBEAT_MS
        more = push.more
        if (push.sentIds.length > 0) {
          try {
            effects.delivered(push.sentIds)
          } catch (error) {
            effects.log(`Could not mark answers as delivered: ${(error as Error).message}`)
          }
        }
        if (push.sentAnswerIds.length > 0) effects.answerer?.delivered(push.sentAnswerIds)
        if (status === 200) effects.answerer?.receive(readOwnerAnswers(reply, effects.log))
      }
    } catch (error) {
      effects.log(`Could not report to the report server; trying again in a minute: ${(error as Error).message}`)
      retryAt = now + RETRY_MS
    }
    await effects.sleep(POLL_MS, waking.signal)
  }
}

export interface OnboardingSource {
  list: Requirement[]
  results: ResultStore
  onboarder: Onboarder
}

export function repoIdOfClone(repoPath: string): string {
  return repoIdFromRemote(execFileSync('git', ['-C', repoPath, 'remote', 'get-url', 'origin'], { encoding: 'utf8' }).trim())
}

// Each running repo as GitHub names it, read afresh so a repo added while the watcher runs is included.
export function watchedRepos(repos: RepoConfig[], log: (message: string) => void): Watched[] {
  const seen = new Set<string>()
  return repos.flatMap(({ path: repoPath, base }) => {
    let repo: string
    try {
      repo = repoIdOfClone(repoPath)
    } catch (error) {
      log(`repo checks: cannot read the origin of ${repoPath}: ${(error as Error).message.split('\n')[0]}`)
      return []
    }
    if (seen.has(repo.toLowerCase())) return []
    seen.add(repo.toLowerCase())
    return [{ repo, base }]
  })
}

// The run directory where bin/factory.ts streams a build's agent traces, named as bin/factory.ts builds it.
export function runTracesDir(home: string, repoPath: string, design: string): string {
  return path.join(home, 'runs', `${path.basename(repoPath)}-${design}-build`, 'traces')
}

// The most recent real write across an active run's agent traces, or null when it has none yet. A build in a long
// phase (e.g. implementing) emits no lifecycle event for a while but keeps writing its trace, so this tells the
// report server it is working rather than stalled. Only the streamed trace files count: the liveness heartbeat
// (agents.ts) touches a separate .alive sidecar, so a silent-but-alive agent does not read as making progress.
export function traceProgressAt(dir: string): string | null {
  let entries: string[]
  try {
    entries = fs.readdirSync(dir)
  } catch {
    return null
  }
  let newest = 0
  for (const entry of entries) {
    if (!entry.endsWith('.jsonl')) continue
    const stat = fs.statSync(path.join(dir, entry), { throwIfNoEntry: false })
    if (stat && stat.mtimeMs > newest) newest = stat.mtimeMs
  }
  return newest === 0 ? null : new Date(newest).toISOString()
}

// Trace directories used by more than one build (two clones sharing a basename and design). Their activity cannot be
// told apart, so one build's writes must not clear another's stall.
export function sharedTraceDirs(dirs: string[]): Set<string> {
  const seen = new Set<string>()
  const shared = new Set<string>()
  for (const dir of dirs) {
    if (seen.has(dir)) shared.add(dir)
    seen.add(dir)
  }
  return shared
}

// The size and modified time of a file, or a fixed mark when it is not there.
function fileMark(file: string): string {
  const stat = fs.statSync(file, { throwIfNoEntry: false })
  return stat ? `${stat.size}:${stat.mtimeMs}` : 'none'
}

// The real world for the sender: the factory's store and log, the watched repos and the network.
// Sends one push. The body goes gzipped: the report server sits behind Render's edge firewall, which reads plain JSON
// bodies and answers 403 to any that look like a shell command, as a build's write-up can when it quotes one (a
// backtick and then `python -m` is enough). The firewall does not read gzipped bytes, and the server's JSON parser
// inflates them, as Content-Encoding says.
export async function postReport(url: string, token: string, body: string): Promise<{ status: number; reply: unknown }> {
  // fetch's own errors can quote the request headers, token and all, so only their cause is passed on.
  const response = await fetch(url, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'content-encoding': 'gzip' },
    body: gzipSync(body),
    signal: AbortSignal.timeout(15_000),
  }).catch((error: Error) => {
    throw new Error(`no answer (${(error.cause as NodeJS.ErrnoException | undefined)?.code ?? error.name})`)
  })
  if (response.status !== 200) {
    await response.body?.cancel()
    return { status: response.status, reply: null }
  }
  const reply = await response.json().catch(() => null)
  return { status: response.status, reply }
}

export function realSyncEffects(home: string, store: Store, repos: RepoConfig[], paused: Readonly<Paused>, sleep: SyncEffects['sleep'], log: SyncEffects['log'], onboarding?: OnboardingSource, answerer?: OwnerAnswerer): SyncEffects {
  const events = path.join(home, 'events.jsonl')
  const watched = () => watchedRepos(repos, log)
  return {
    store,
    signature: () => JSON.stringify([fs.existsSync(events) ? fs.statSync(events).size : 0, [...paused], fileMark(path.join(home, 'repo-checks.json')), fileMark(path.join(home, 'onboard.json')), answerer?.results().map((result) => result.id)]),
    repos: () => {
      const resolved = repos.map((repo) => {
        const id = repoIdOfClone(repo.path)
        const claim = store.claimFor(id)
        return { repo, id, claim, tracesDir: claim ? runTracesDir(home, repo.path, claim.design) : null }
      })
      const shared = sharedTraceDirs(resolved.flatMap(({ tracesDir }) => (tracesDir ? [tracesDir] : [])))
      return resolved.map(({ repo, id, claim, tracesDir }) => {
        const worktrees = path.join(home, 'worktrees', id.replaceAll('/', '__'))
        return {
          claim,
          report: (number) => store.prReport(id, number),
          exitCode: paused.get(repo.path)?.code ?? null,
          building: lockHeld(path.join(worktrees, 'build.pid')),
          lastProgressAt: tracesDir && !shared.has(tracesDir) ? traceProgressAt(tracesDir) : null,
          counts: countDesigns(path.join(worktrees, 'base'), claim?.design),
        }
      })
    },
    post: postReport,
    onboarding: () => onboarding && { requirements: onboarding.list, repos: repoEntries(watched(), onboarding.results, onboarding.list), answers: onboarding.onboarder.answers() },
    received: (requests) => onboarding?.onboarder.receive(requests),
    delivered: (ids) => onboarding?.onboarder.delivered(ids),
    answerer: answerer ?? null,
    now: () => new Date(),
    sleep,
    log,
  }
}
