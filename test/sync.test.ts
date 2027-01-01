import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import http from 'node:http'
import test from 'node:test'
import { gunzipSync } from 'node:zlib'

import { CATALOG } from '../lib/snapshot.ts'
import type { WatchedRepo } from '../lib/snapshot.ts'
import { diskStore, legacyRunId } from '../lib/store.ts'
import type { Claim, FactoryEvent, PrReport, PrScore, Store } from '../lib/store.ts'
import { postReport, previewBody, realSyncEffects, syncLoop, watchedRepos } from '../lib/sync.ts'
import type { SyncEffects } from '../lib/sync.ts'
import type { PlannedPr } from '../lib/types.ts'
import type { Requirement } from '../lib/requirements.ts'
import type { RepoConfig } from '../lib/watch.ts'
import type { OwnerAnswerer } from '../lib/ownerAnswers.ts'
import type { AnswerResult, OnboardRequest, OnboardResult, OwnerAnswer, RepoEntry } from '../lib/syncRules.ts'

const RUN = '98093cbb-16c0-43a9-b026-cc9b1d91c47a'
const START = Date.parse('2026-11-23T12:00:00.000Z')
const ENV = { FACTORY_REPORT_TOKEN: 'secret-token' }
const CLAIM: Claim = { repo: 'owner/app', design: '001-first', base: 'develop', startedAt: '2026-11-23T11:00:00.000Z', prs: [{ number: 1, title: 'PR 1' } as PlannedPr], runId: RUN }
const REPORT: PrReport = { state: 'implemented', number: 1, attempts: 1, branch: 'b', worktree: '/w', commits: [], problems: [], implementation: { status: 'done', summary: 's', checks: [], blockers: [] } }

interface Push {
  at: number
  url: string
  token: string
  body: { catalog: { requirements?: unknown }; snapshot: { builds: { runId: string }[]; counts: unknown; repos?: unknown }; events: Record<string, unknown>[]; artifacts: Record<string, unknown>[]; onboardResults?: { id: string }[]; answerResults?: AnswerResult[] }
}

interface Onboarding { requirements: Requirement[]; repos: RepoEntry[]; answers: OnboardResult[] }

// Runs the loop on a fake clock: each sleep moves the clock on, and `during` can change the world at a given second.
async function run(options: { env?: NodeJS.ProcessEnv; seconds?: number; status?: (push: number) => number | Error | { status: number; reply: unknown }; onboarding?: () => Onboarding | null; received?: (requests: OnboardRequest[]) => void; delivered?: (ids: string[]) => void; answerer?: OwnerAnswerer; store?: Store; repos?: () => WatchedRepo[]; during?: Record<number, () => void> } = {}) {
  const store = options.store ?? diskStore(fs.mkdtempSync(path.join(os.tmpdir(), 'factory-sync-')))
  let clock = START
  const pushes: Push[] = []
  const logs: string[] = []
  let finish = () => {}
  const stop = new Promise<void>((resolve) => (finish = resolve))
  const effects: SyncEffects = {
    store,
    signature: () => String(store.eventLog().length),
    repos: options.repos ?? (() => [{ claim: CLAIM, report: () => null, exitCode: null, building: false, lastProgressAt: null, counts: { upNext: 0, planNotFinished: 0, done: 0 } }]),
    post: async (url, token, body) => {
      pushes.push({ at: (clock - START) / 1000, url, token, body: JSON.parse(body) })
      const status = options.status?.(pushes.length) ?? 204
      if (status instanceof Error) throw status
      return typeof status === 'number' ? { status, reply: null } : status
    },
    onboarding: options.onboarding ?? (() => null),
    received: options.received ?? (() => {}),
    delivered: options.delivered ?? (() => {}),
    answerer: options.answerer ?? null,
    now: () => new Date(clock),
    sleep: async (ms) => {
      clock += ms
      options.during?.[(clock - START) / 1000]?.()
      if (clock - START >= (options.seconds ?? 0) * 1000) finish()
    },
    log: (message) => void logs.push(message),
  }
  await syncLoop(options.env ?? ENV, effects, stop)
  return { pushes, logs }
}

const record = (store: Store, type: FactoryEvent['type'], report?: PrReport) =>
  store.record({ at: '2026-11-23T11:30:00.000Z', repo: 'owner/app', design: '001-first', runId: RUN, ...(report && { pr: 1 }), type }, report)

test('a push carries the status list, the latest state, and the new history with its reports', async () => {
  const store = diskStore(fs.mkdtempSync(path.join(os.tmpdir(), 'factory-sync-')))
  record(store, 'design claimed')
  record(store, 'pr implemented', REPORT)
  const [push] = (await run({ store })).pushes
  assert.equal(push.url, 'https://api.marge.playola.fm/v1/factory/sync')
  assert.equal(push.token, 'secret-token')
  assert.deepEqual(push.body.catalog, CATALOG)
  assert.deepEqual(push.body.snapshot.builds.map((build) => build.runId), [RUN])
  assert.deepEqual(push.body.snapshot.counts, { upNext: 0, planNotFinished: 0, done: 0 })
  const [claimed, implemented] = push.body.events
  assert.deepEqual(Object.keys(claimed).sort(), ['artifactId', 'at', 'design', 'id', 'pr', 'repo', 'runId', 'type'])
  assert.deepEqual([claimed.pr, claimed.artifactId, claimed.runId], [null, null, RUN])
  assert.equal(implemented.artifactId, implemented.id)
  const { worktree: _, ...body } = REPORT
  assert.deepEqual(push.body.artifacts, [{ id: implemented.id, kind: 'pr_report', at: '2026-11-23T11:30:00.000Z', body }])
})

test('FACTORY_REPORT_URL names where pushes go, whatever MARGE_API_URL says', async () => {
  const { pushes } = await run({ env: { ...ENV, FACTORY_REPORT_URL: 'http://localhost:9090/', MARGE_API_URL: 'http://localhost:8080' } })
  assert.equal(pushes[0].url, 'http://localhost:9090/v1/factory/sync')
})

test('with only MARGE_API_URL set pushes go there', async () => {
  const { pushes } = await run({ env: { ...ENV, MARGE_API_URL: 'http://localhost:8080/' } })
  assert.equal(pushes[0].url, 'http://localhost:8080/v1/factory/sync')
})

test('only history the report server has not yet accepted is sent, and accepted reports are deleted', async () => {
  const store = diskStore(fs.mkdtempSync(path.join(os.tmpdir(), 'factory-sync-')))
  record(store, 'pr implemented', REPORT)
  const { pushes } = await run({ store, seconds: 10, during: { 5: () => record(store, 'gate started') } })
  assert.deepEqual(pushes.map((push) => push.body.events.map((event) => event.type)), [['pr implemented'], ['gate started']])
  assert.equal(store.artifact(String(pushes[0].body.events[0].id)), null)
})

test('a rejected push is sent in the next push like any other event', async () => {
  const store = diskStore(fs.mkdtempSync(path.join(os.tmpdir(), 'factory-sync-')))
  store.record({ at: '2026-11-23T11:30:00.000Z', repo: 'owner/app', design: '001-first', runId: RUN, pr: 1, type: 'git push failed' })
  const [push] = (await run({ store })).pushes
  const [{ id: _, ...sent }, ...others] = push.body.events
  assert.deepEqual(sent, { runId: RUN, at: '2026-11-23T11:30:00.000Z', repo: 'owner/app', design: '001-first', pr: 1, type: 'git push failed', artifactId: null })
  assert.deepEqual(others, [])
  assert.deepEqual(push.body.artifacts, [])
})

test('a weekly metrics report is sent as its own kind of artifact, beside a PR report', async () => {
  const store = diskStore(fs.mkdtempSync(path.join(os.tmpdir(), 'factory-sync-')))
  const at = '2026-12-28T14:00:03.120Z'
  const report = { since: '2026-12-21', until: '2026-12-27', text: 'factory metrics: PRs first started 2026-12-21 to 2026-12-27 (UTC)\n\nTotals (n = 0 PRs)' }
  record(store, 'pr opened', REPORT)
  store.record({ at, repo: 'playola-radio/factory', design: 'weekly-metrics', runId: RUN, type: 'metrics report' }, report)
  const [push] = (await run({ store })).pushes
  const [opened, { id, ...weekly }] = push.body.events
  assert.deepEqual(weekly, { runId: RUN, at, repo: 'playola-radio/factory', design: 'weekly-metrics', pr: null, type: 'metrics report', artifactId: id })
  assert.deepEqual(push.body.artifacts.map(({ id, kind }) => [id, kind]), [[opened.id, 'pr_report'], [id, 'metrics_report']])
  assert.deepEqual(push.body.artifacts[1], { id, kind: 'metrics_report', at, body: report })
})

test("a PR's score is sent as its own kind of artifact, unchanged", async () => {
  const store = diskStore(fs.mkdtempSync(path.join(os.tmpdir(), 'factory-sync-')))
  const at = '2026-12-30T08:14:07.512Z'
  const score: PrScore = {
    scorer: 'env_friction',
    scorerVersion: '1',
    score: 0.6,
    passed: false,
    grader: 'antigravity/gemini-4-neon-high',
    instances: [{ signature: 'playwright-cli-missing', evidence: 'playwright-cli not found', toolCallsLost: 3, fixLocation: 'host', fixHint: 'Install playwright-cli.' }],
  }
  store.record({ at, repo: 'owner/app', design: '001-first', runId: RUN, pr: 1, type: 'pr scored' }, score)
  const [push] = (await run({ store })).pushes
  const [{ id, ...sent }] = push.body.events
  assert.deepEqual(sent, { runId: RUN, at, repo: 'owner/app', design: '001-first', pr: 1, type: 'pr scored', artifactId: id })
  assert.deepEqual(push.body.artifacts, [{ id, kind: 'pr_score', at, body: score }])
})

test('with nothing new, a heartbeat with the latest state still goes every minute', async () => {
  const { pushes } = await run({ seconds: 130 })
  assert.deepEqual(pushes.map((push) => push.at), [0, 60, 120])
  assert.deepEqual(pushes[2].body.events, [])
  assert.equal(pushes[2].body.snapshot.builds.length, 1)
})

test('a push that is not accepted is sent again a minute later with the same history', async () => {
  const store = diskStore(fs.mkdtempSync(path.join(os.tmpdir(), 'factory-sync-')))
  record(store, 'pr implemented', REPORT)
  const { pushes, logs } = await run({ store, seconds: 65, status: (push) => (push === 1 ? 500 : 204), during: { 5: () => record(store, 'gate started') } })
  assert.deepEqual(pushes.map((push) => push.at), [0, 60])
  assert.deepEqual(pushes[1].body.events.map((event) => event.type), ['pr implemented', 'gate started'])
  assert.equal(pushes[1].body.artifacts.length, 1)
  assert.match(logs.join('\n'), /500/)
})

test('a network failure is logged and the sender carries on', async () => {
  const { pushes, logs } = await run({ seconds: 65, status: (push) => (push === 1 ? new Error('connect ECONNREFUSED') : 204) })
  assert.deepEqual(pushes.map((push) => push.at), [0, 60])
  assert.match(logs.join('\n'), /ECONNREFUSED/)
})

test('a state read that fails sends nothing rather than a stale state', async () => {
  const { pushes, logs } = await run({ repos: () => { throw new Error('base view is mid-checkout') } })
  assert.deepEqual(pushes, [])
  assert.match(logs.join('\n'), /mid-checkout/)
})

test('a token pasted with a line ending is sent without it', async () => {
  const { pushes } = await run({ env: { FACTORY_REPORT_TOKEN: 'secret-token\r\n' } })
  assert.equal(pushes[0].token, 'secret-token')
})

test('a request that gets no answer fails without quoting the token', async () => {
  const effects = realSyncEffects('/does/not/matter', diskStore('/does/not/matter'), [], new Map(), async () => {}, () => {})
  await assert.rejects(effects.post('http://127.0.0.1:1/v1/factory/sync', 'secret\ntoken', '{}'), (error: Error) => !error.message.includes('secret'))
})

test('a log replaced by a shorter one is sent again from its start', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-sync-'))
  const store = diskStore(home)
  store.saveSyncCursor(10_000)
  record(store, 'design claimed')
  const [push] = (await run({ store })).pushes
  assert.deepEqual(push.body.events.map((event) => event.type), ['design claimed'])
})

test('with no token nothing is sent, the sender says so once and stops', async () => {
  const { pushes, logs } = await run({ env: {}, seconds: 600 })
  assert.deepEqual(pushes, [])
  assert.equal(logs.length, 1)
  assert.match(logs[0], /FACTORY_REPORT_TOKEN/)
  const blank = await run({ env: { FACTORY_REPORT_TOKEN: '  ' }, seconds: 600 })
  assert.deepEqual(blank.pushes, [])
  assert.match(blank.logs[0], /FACTORY_REPORT_TOKEN/)
})

test('an empty FACTORY_REPORT_URL turns reporting off, even with MARGE_API_URL set', async () => {
  const { pushes, logs } = await run({ env: { ...ENV, FACTORY_REPORT_URL: '', MARGE_API_URL: 'http://localhost:8080' } })
  assert.deepEqual(pushes, [])
  assert.match(logs[0], /FACTORY_REPORT_URL is empty/)
})

test('an empty MARGE_API_URL turns reporting off', async () => {
  const { pushes, logs } = await run({ env: { ...ENV, MARGE_API_URL: '' } })
  assert.deepEqual(pushes, [])
  assert.match(logs[0], /MARGE_API_URL is empty/)
})

test('history written before ids existed gets the same ids on every push, and the run of its claim', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-sync-'))
  const legacy = [
    { at: '2026-11-20T00:00:00.000Z', repo: 'owner/app', design: '001-first', type: 'design claimed' },
    { at: '2026-11-20T00:01:00.000Z', repo: 'owner/app', design: '001-first', pr: 1, type: 'pr started' },
  ]
  fs.writeFileSync(path.join(home, 'events.jsonl'), legacy.map((line) => `${JSON.stringify(line)}\n`).join(''))
  const { pushes } = await run({ store: diskStore(home), seconds: 65, status: (push) => (push === 1 ? 500 : 204) })
  const [first, again] = pushes.map((push) => push.body.events)
  assert.deepEqual(first.map((event) => event.id), again.map((event) => event.id))
  assert.notEqual(first[0].id, first[1].id)
  const runId = legacyRunId('owner/app', '001-first', '2026-11-20T00:00:00.000Z')
  assert.deepEqual(first.map((event) => event.runId), [runId, runId])
})

test('a line that cannot be sent is skipped and left behind, and a half-written last line waits', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-sync-'))
  const store = diskStore(home)
  fs.writeFileSync(path.join(home, 'events.jsonl'), 'not json\n')
  record(store, 'design claimed')
  fs.appendFileSync(path.join(home, 'events.jsonl'), JSON.stringify({ at: 'yesterday', repo: 'owner/app', design: '001-first', runId: RUN, type: 'pr started' }) + '\n{"at":')
  const { pushes, logs } = await run({ store })
  assert.deepEqual(pushes[0].body.events.map((event) => event.type), ['design claimed'])
  assert.equal(store.syncCursor(), fs.statSync(path.join(home, 'events.jsonl')).size - '{"at":'.length)
  assert.equal(logs.length, 2)
})

test('a long backlog goes at most 500 events at a time, the rest on the next poll', async () => {
  const store = diskStore(fs.mkdtempSync(path.join(os.tmpdir(), 'factory-sync-')))
  for (let index = 0; index < 501; index++) record(store, 'review round')
  const { pushes } = await run({ store, seconds: 9 })
  assert.deepEqual(pushes.map((push) => [push.at, push.body.events.length]), [[0, 500], [5, 1]])
})

test('a push carries at most 50 reports', async () => {
  const store = diskStore(fs.mkdtempSync(path.join(os.tmpdir(), 'factory-sync-')))
  for (let index = 0; index < 51; index++) record(store, 'review round', REPORT)
  const { pushes } = await run({ store, seconds: 9 })
  assert.deepEqual(pushes.map((push) => push.body.artifacts.length), [50, 1])
})

test('an event whose report is gone points at none', async () => {
  const store = diskStore(fs.mkdtempSync(path.join(os.tmpdir(), 'factory-sync-')))
  record(store, 'pr implemented', REPORT)
  store.forgetArtifact(JSON.parse(store.eventLog()).id)
  const [push] = (await run({ store })).pushes
  assert.equal(push.body.events[0].artifactId, null)
  assert.deepEqual(push.body.artifacts, [])
})

const REQUIREMENTS: Requirement[] = [
  { id: 'greptile', title: 'Greptile', description: 'Greptile reviews every PR.', scope: 'github' },
  { id: 'qa_section', title: 'QA section', description: 'The PR template has a QA section.', scope: 'repo' },
]
const PASSES = REQUIREMENTS.map((requirement) => ({ requirementId: requirement.id, status: 'pass' as const, detail: null, step: null }))
const REPO_ENTRY: RepoEntry = { repo: 'owner/app', base: 'develop', baseSha: '4f2a91c', checkedAt: '2026-12-03T16:00:00.000Z', checks: PASSES, fixPrompt: null }
const answer = (index: number): OnboardResult => ({ id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`, outcome: 'added', base: 'develop', baseSha: '4f2a91c', checkedAt: '2026-12-03T16:00:00.000Z', checks: PASSES, fixPrompt: null })
const REQUEST: OnboardRequest = { id: '6f1d2c8e-0b7a-4c55-9d1e-2a9b3f4c5d6e', repo: 'owner/new', greptileInstalled: true }
const onboarding = (answers: OnboardResult[] = [], repos: RepoEntry[] = [REPO_ENTRY]) => () => ({ requirements: REQUIREMENTS, repos, answers })

test('with onboarding, a push carries the requirements, the repos and the answers; without it, none of them', async () => {
  const [push] = (await run({ onboarding: onboarding([answer(1)]) })).pushes
  assert.deepEqual(push.body.catalog.requirements, REQUIREMENTS)
  assert.deepEqual(push.body.snapshot.repos, [REPO_ENTRY])
  assert.deepEqual(push.body.onboardResults, [answer(1)])
  assert.deepEqual((push.body.catalog as { statuses: unknown }).statuses, CATALOG.statuses)
  const [plain] = (await run()).pushes
  assert.equal('requirements' in plain.body.catalog, false)
  assert.equal('repos' in plain.body.snapshot, false)
  assert.equal('onboardResults' in plain.body, false)
})

test('with no answers onboardResults is left out, and with no repos snapshot.repos is empty', async () => {
  const [push] = (await run({ onboarding: onboarding([], []) })).pushes
  assert.equal('onboardResults' in push.body, false)
  assert.deepEqual(push.body.snapshot.repos, [])
})

test('a 200 with add requests hands them over and saves the cursor like a 204', async () => {
  const store = diskStore(fs.mkdtempSync(path.join(os.tmpdir(), 'factory-sync-')))
  record(store, 'design claimed')
  const received: OnboardRequest[][] = []
  const { pushes } = await run({ store, status: () => ({ status: 200, reply: { onboardRequests: [REQUEST] } }), received: (requests) => void received.push(requests) })
  assert.deepEqual(received, [[REQUEST]])
  assert.equal(store.syncCursor(), store.eventLog().length)
  assert.equal(pushes.length, 1)
})

for (const reply of [null, {}]) {
  test(`a 200 whose answer is ${JSON.stringify(reply)} fails the push, tried again a minute later`, async () => {
    const store = diskStore(fs.mkdtempSync(path.join(os.tmpdir(), 'factory-sync-')))
    record(store, 'design claimed')
    const { pushes, logs } = await run({ store, seconds: 65, status: (push) => (push === 1 ? { status: 200, reply } : 204) })
    assert.deepEqual(pushes.map((push) => push.at), [0, 60])
    assert.equal(pushes[1].body.events.length, 1)
    assert.match(logs.join('\n'), /onboardRequests/)
  })
}

test('answers on a push that gets 200 or 204 are delivered; on a 500 they are not, and are sent again', async () => {
  const delivered: string[][] = []
  const { pushes } = await run({ seconds: 65, onboarding: onboarding([answer(1)]), status: (push) => (push === 1 ? 500 : 204), delivered: (ids) => void delivered.push(ids) })
  assert.deepEqual(pushes.map((push) => push.body.onboardResults?.length), [1, 1])
  assert.deepEqual(delivered, [[answer(1).id]])
  const ok = []
  await run({ onboarding: onboarding([answer(2)]), status: () => ({ status: 200, reply: { onboardRequests: [] } }), delivered: (ids) => void ok.push(ids) })
  assert.deepEqual(ok, [[answer(2).id]])
})

test('25 answers go 20 on the first push and the other 5 on the next poll', async () => {
  const waiting = Array.from({ length: 25 }, (_, index) => answer(index + 1))
  const delivered = new Set<string>()
  const { pushes } = await run({
    seconds: 9,
    onboarding: () => ({ requirements: REQUIREMENTS, repos: [REPO_ENTRY], answers: waiting.filter((item) => !delivered.has(item.id)) }),
    delivered: (ids) => ids.forEach((id) => delivered.add(id)),
  })
  assert.deepEqual(pushes.map((push) => [push.at, push.body.onboardResults?.length]), [[0, 20], [5, 5]])
})

test('an answer the report server would refuse is delivered once, logged and never sent', async () => {
  const bad = { ...answer(2), outcome: 'not_added' as const }
  const delivered: string[][] = []
  const { pushes, logs } = await run({ onboarding: onboarding([answer(1), bad]), delivered: (ids) => void delivered.push(ids) })
  assert.deepEqual(pushes[0].body.onboardResults?.map((item) => item.id), [answer(1).id])
  assert.deepEqual(delivered.flat().sort(), [answer(1).id, bad.id].sort())
  assert.equal(delivered.flat().filter((id) => id === bad.id).length, 1)
  assert.match(logs.join('\n'), /Not sending the answer/)
})

test('an answer listed twice is sent once', async () => {
  const [push] = (await run({ onboarding: onboarding([answer(1), answer(1)]) })).pushes
  assert.equal(push.body.onboardResults?.length, 1)
})

test('a requirement list the report server would refuse fails the push and is logged', async () => {
  const { pushes, logs } = await run({ onboarding: () => ({ requirements: [], repos: [], answers: [] }) })
  assert.deepEqual(pushes, [])
  assert.match(logs.join('\n'), /requirement list/)
})

test('a delivered that throws after a good push is logged and the cursor is still saved', async () => {
  const store = diskStore(fs.mkdtempSync(path.join(os.tmpdir(), 'factory-sync-')))
  record(store, 'design claimed')
  const { logs } = await run({ store, onboarding: onboarding([answer(1)]), delivered: () => { throw new Error('disk full') } })
  assert.equal(store.syncCursor(), store.eventLog().length)
  assert.match(logs.join('\n'), /disk full/)
})

test('the repos take their share of the history budget', async () => {
  const big: PrReport = { ...REPORT, implementation: { ...REPORT.implementation!, summary: 'x'.repeat(250_000) } }
  const history = () => {
    const store = diskStore(fs.mkdtempSync(path.join(os.tmpdir(), 'factory-sync-')))
    for (let index = 0; index < 20; index++) record(store, 'review round', big)
    return store
  }
  const hog = { ...REPO_ENTRY, fixPrompt: 'p'.repeat(16384), checks: [{ requirementId: 'qa_section', status: 'fail' as const, detail: 'missing', step: null }, PASSES[0]] }
  const repos = Array.from({ length: 50 }, (_, index) => ({ ...hog, repo: `owner/app${index}` }))
  assert.equal((await run({ store: history() })).pushes[0].body.events.length, 16)
  const heavy = await run({ store: history(), onboarding: onboarding([], repos) })
  assert.equal(heavy.pushes[0].body.events.length, 13)
})

test('previewBody is the push body with no events or artifacts, and posts and delivers nothing', async () => {
  const store = diskStore(fs.mkdtempSync(path.join(os.tmpdir(), 'factory-sync-')))
  record(store, 'pr implemented', REPORT)
  let calls = 0
  const effects: SyncEffects = {
    store,
    signature: () => '',
    repos: () => [],
    post: async () => { calls++; return { status: 204, reply: null } },
    onboarding: onboarding([answer(1)]),
    received: () => { calls++ },
    delivered: () => { calls++ },
    answerer: null,
    now: () => new Date(START),
    sleep: async () => {},
    log: () => {},
  }
  const text = previewBody(effects)
  const body = JSON.parse(text)
  assert.deepEqual([body.events, body.artifacts], [[], []])
  assert.deepEqual(body.catalog.requirements, REQUIREMENTS)
  assert.equal(body.onboardResults.length, 1)
  assert.equal(text, JSON.stringify(body, null, 2))
  assert.equal(calls, 0)
})

test('real effects notice new check results and answers, and see a repo added to the shared list later', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-sync-'))
  const clone = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-clone-'))
  execFileSync('git', ['-C', clone, 'init', '-q'])
  execFileSync('git', ['-C', clone, 'remote', 'add', 'origin', 'https://github.com/owner/app.git'])
  const running: RepoConfig[] = []
  const effects = realSyncEffects(home, diskStore(home), running, new Map(), async () => {}, () => {})
  const before = effects.signature()
  fs.writeFileSync(path.join(home, 'repo-checks.json'), '{}')
  const afterChecks = effects.signature()
  fs.writeFileSync(path.join(home, 'onboard.json'), '{"a":1}')
  const afterAnswer = effects.signature()
  assert.notEqual(afterChecks, before)
  assert.notEqual(afterAnswer, afterChecks)
  assert.equal(effects.repos().length, 0)
  running.push({ path: clone, base: 'develop' })
  assert.equal(effects.repos().length, 1)
})


const committed = (index: number): AnswerResult => ({ id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`, outcome: 'committed', branch: 'factory/001-first/pr-1', commitSha: 'a'.repeat(40), committedAt: '2026-12-03T16:42:00.000Z' })
const OWNER_ANSWER: OwnerAnswer = { id: '6f1d2c8e-0b7a-4c55-9d1e-2a9b3f4c5d6e', runId: RUN, design: '001-first', pr: 1, text: 'done', author: { name: 'Brian', email: 'b@example.com' }, sentAt: '2026-12-03T16:41:20.000Z' }

// Results stay until delivered, like the real answerer.
function fakeAnswerer(waiting: AnswerResult[] = []) {
  let results = [...waiting]
  const received: OwnerAnswer[][] = []
  const delivered: string[][] = []
  const answerer: OwnerAnswerer = {
    receive: (answers) => void received.push(answers),
    results: () => results,
    delivered: (ids) => {
      delivered.push(ids)
      results = results.filter((result) => !ids.includes(result.id))
    },
  }
  return { answerer, received, delivered }
}

test('answer results go on a push until one that carries them succeeds', async () => {
  const fake = fakeAnswerer([committed(1)])
  const { pushes } = await run({ seconds: 125, answerer: fake.answerer, status: (push) => (push === 1 ? 500 : 204) })
  assert.deepEqual(pushes.map((push) => push.body.answerResults), [[committed(1)], [committed(1)], undefined])
  assert.deepEqual(fake.delivered, [[committed(1).id]])
})

test('with no answer results answerResults is left out', async () => {
  const [push] = (await run({ answerer: fakeAnswerer().answerer })).pushes
  assert.equal('answerResults' in push.body, false)
})

test('25 answer results go 20 on the first push and the other 5 on the next poll', async () => {
  const fake = fakeAnswerer(Array.from({ length: 25 }, (_, index) => committed(index + 1)))
  const { pushes } = await run({ seconds: 9, answerer: fake.answerer })
  assert.deepEqual(pushes.map((push) => [push.at, push.body.answerResults?.length]), [[0, 20], [5, 5]])
})

test('an answer result the report server would refuse is delivered once, logged and never sent', async () => {
  const bad = { ...committed(2), commitSha: 'abc' }
  const fake = fakeAnswerer([committed(1), bad])
  const { pushes, logs } = await run({ answerer: fake.answerer })
  assert.deepEqual(pushes[0].body.answerResults?.map((item) => item.id), [committed(1).id])
  assert.deepEqual(fake.delivered, [[bad.id], [committed(1).id]])
  assert.match(logs.join('\n'), /Not sending the result of owner answer/)
})

test("a 200 hands the owner's answers over; a reply without them hands over none", async () => {
  const fake = fakeAnswerer()
  await run({ answerer: fake.answerer, status: (push) => ({ status: 200, reply: push === 1 ? { onboardRequests: [], ownerAnswers: [OWNER_ANSWER, { id: 'bad' }] } : { onboardRequests: [] } }), seconds: 65 })
  assert.deepEqual(fake.received, [[OWNER_ANSWER], []])
})

test('real effects notice a new answer result', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-sync-'))
  const fake = fakeAnswerer()
  const effects = realSyncEffects(home, diskStore(home), [], new Map(), async () => {}, () => {}, undefined, fake.answerer)
  const before = effects.signature()
  fake.answerer.results().push(committed(1))
  assert.notEqual(effects.signature(), before)
})

test('two clones of one repo are checked once, on the first one\'s base', () => {
  const clones = ['OWNER/app', 'owner/app'].map((name) => {
    const clone = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-clone-'))
    execFileSync('git', ['-C', clone, 'init', '-q'])
    execFileSync('git', ['-C', clone, 'remote', 'add', 'origin', `https://github.com/${name}.git`])
    return clone
  })
  const watched = watchedRepos([{ path: clones[0], base: 'main' }, { path: clones[1], base: 'develop' }], () => {})
  assert.deepEqual(watched, [{ repo: 'OWNER/app', base: 'main' }])
})

test('postReport sends the body gzipped, so an edge firewall that reads JSON cannot block a write-up quoting a command', async () => {
  const body = JSON.stringify({ events: [], artifacts: [{ id: 'a', problems: ['run `python -m perf.reap` once'] }] })
  let seen: { headers: http.IncomingHttpHeaders; raw: Buffer } | null = null
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      seen = { headers: request.headers, raw: Buffer.concat(chunks) }
      response.writeHead(200, { 'content-type': 'application/json' }).end('{"requests":[]}')
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const { port } = server.address() as { port: number }
    const answer = await postReport(`http://127.0.0.1:${port}/v1/factory/sync`, 'secret', body)
    assert.deepEqual(answer, { status: 200, reply: { requests: [] } })
    const request = seen as unknown as { headers: http.IncomingHttpHeaders; raw: Buffer }
    assert.equal(request.headers['content-encoding'], 'gzip')
    assert.equal(request.headers['content-type'], 'application/json')
    assert.equal(request.headers.authorization, 'Bearer secret')
    assert.ok(!request.raw.includes('python -m'), 'the command is not readable on the wire')
    assert.equal(gunzipSync(request.raw).toString('utf8'), body)
  } finally {
    server.close()
  }
})
