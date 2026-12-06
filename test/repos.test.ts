import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import type { GithubDeps } from '../lib/github.ts'
import { checkLoop, checkOnce, fileResultStore, repoEntries, RECHECK_MS, type CheckEffects, type ResultStore, type StoredResult } from '../lib/repos.ts'
import { requirements, type Check } from '../lib/requirements.ts'

const BOT = 'marge-watson'
const SHA = 'a'.repeat(40)
const T0 = new Date('2026-12-03T10:00:00.000Z')

function tempFile(): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'repos-test-')), 'repo-checks.json')
}

function stored(overrides: Partial<StoredResult> = {}): StoredResult {
  const checks: Check[] = requirements(BOT).map((r) => ({ requirementId: r.id, status: 'pass', detail: null, step: null }))
  return { base: 'main', sha: SHA, checkedAt: T0.toISOString(), checks, fixPrompt: null, ...overrides }
}

interface World {
  effects: CheckEffects
  calls: string[]
  logs: string[]
  state: { sha: string; hidden: Set<string>; noBase: Set<string>; failing: Set<string>; greptile: boolean; now: Date }
  repos: { repo: string; base: string }[]
}

function world(repos = [{ repo: 'o/n', base: 'main' }], store: ResultStore = fileResultStore(tempFile())): World {
  const state = { sha: SHA, hidden: new Set<string>(), noBase: new Set<string>(), failing: new Set<string>(), greptile: true, now: T0 }
  const calls: string[] = []
  const logs: string[] = []
  const answer = (status: number, body: unknown) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })
  const github: GithubDeps = {
    token: async () => 't',
    sleep: async () => {},
    fetch: (async (url: string) => {
      const route = new URL(url).pathname + new URL(url).search
      calls.push(route)
      const repo = /^\/repos\/([^/]+\/[^/]+)/.exec(route)?.[1]
      if (repo && state.failing.has(repo)) return answer(503, 'down')
      if (route.startsWith('/search/')) return answer(200, { total_count: state.greptile ? 1 : 0 })
      if (!repo || state.hidden.has(repo)) return answer(404, '{}')
      if (route === `/repos/${repo}`) return answer(200, { full_name: repo, default_branch: 'main', permissions: { push: true } })
      if (route.startsWith(`/repos/${repo}/commits/`)) return state.noBase.has(repo) ? answer(404, '{}') : answer(200, { sha: state.sha })
      return answer(404, '{}')
    }) as typeof fetch,
  }
  const effects: CheckEffects = {
    watched: () => repos,
    github,
    store,
    bot: BOT,
    now: () => state.now,
    sleep: async () => {},
    log: (message) => logs.push(message),
  }
  return { effects, calls, logs, state, repos }
}

const commitCalls = (w: World) => w.calls.filter((c) => c.includes('/commits/')).length
const fullChecks = (w: World) => w.calls.filter((c) => c.includes('/contents/CLAUDE.md')).length

test('the store survives a new store on the same file, keys ignore case, and attest survives put', () => {
  const file = tempFile()
  const first = fileResultStore(file)
  first.put('Owner/Name', stored())
  first.attest('Owner/Name')
  first.put('owner/name', stored({ sha: 'b'.repeat(40) }))
  const second = fileResultStore(file)
  assert.equal(second.get('OWNER/NAME')?.sha, 'b'.repeat(40))
  assert.equal(second.greptile('owner/NAME'), true)
  assert.equal(second.greptile('other/repo'), false)
  assert.equal(second.get('other/repo'), null)
})

test('put(null) removes the result but keeps the greptile flag', () => {
  const store = fileResultStore(tempFile())
  store.put('o/n', stored())
  store.attest('o/n')
  store.put('o/n', null)
  assert.equal(store.get('o/n'), null)
  assert.equal(store.greptile('o/n'), true)
})

test('a missing file reads as empty and writes leave no temp file', () => {
  const file = tempFile()
  const store = fileResultStore(file)
  assert.equal(store.get('o/n'), null)
  store.put('o/n', stored())
  assert.equal(fs.existsSync(`${file}.tmp`), false)
  assert.equal(fs.existsSync(file), true)
})

test('repoEntries gives a never-checked repo empty results', () => {
  const entries = repoEntries([{ repo: 'o/n', base: 'main' }], fileResultStore(tempFile()), requirements(BOT))
  assert.deepEqual(entries, [{ repo: 'o/n', base: 'main', baseSha: null, checkedAt: null, checks: [], fixPrompt: null }])
})

test('repoEntries treats a result for another base as never checked', () => {
  const store = fileResultStore(tempFile())
  store.put('o/n', stored({ base: 'develop' }))
  const [entry] = repoEntries([{ repo: 'o/n', base: 'main' }], store, requirements(BOT))
  assert.equal(entry.baseSha, null)
  assert.equal(entry.checkedAt, null)
  assert.deepEqual(entry.checks, [])
})

test('repoEntries sends a 7-character base commit, the check time, and checks in list order without retired ones', () => {
  const store = fileResultStore(tempFile())
  const result = stored({ fixPrompt: 'fix it' })
  result.checks = [{ requirementId: 'old_one', status: 'pass', detail: null, step: null }, ...[...result.checks].reverse()]
  store.put('o/n', result)
  const [entry] = repoEntries([{ repo: 'o/n', base: 'main' }], store, requirements(BOT))
  assert.equal(entry.baseSha, 'aaaaaaa')
  assert.equal(entry.checkedAt, T0.toISOString())
  assert.deepEqual(entry.checks.map((c) => c.requirementId), requirements(BOT).map((r) => r.id))
  assert.equal(entry.fixPrompt, 'fix it')
})

test('repoEntries sends baseSha null for a result stored with an empty sha', () => {
  const store = fileResultStore(tempFile())
  store.put('o/n', stored({ sha: '' }))
  assert.equal(repoEntries([{ repo: 'o/n', base: 'main' }], store, requirements(BOT))[0].baseSha, null)
})

test('the first pass runs a full check and stores it with the current time', async () => {
  const w = world()
  await checkOnce(w.effects)
  const result = w.effects.store.get('o/n')!
  assert.equal(result.checkedAt, T0.toISOString())
  assert.equal(result.sha, SHA)
  assert.equal(result.base, 'main')
  assert.equal(result.checks.length, requirements(BOT).length)
  assert.equal(fullChecks(w), 1)
})

test('a second pass with the same head commit only reads the head commit', async () => {
  const w = world()
  await checkOnce(w.effects)
  w.calls.length = 0
  w.state.now = new Date(T0.getTime() + 60_000)
  await checkOnce(w.effects)
  assert.equal(fullChecks(w), 0)
  assert.equal(commitCalls(w), 1)
  assert.equal(w.effects.store.get('o/n')!.checkedAt, T0.toISOString())
})

test('a moved head commit runs the full check', async () => {
  const w = world()
  await checkOnce(w.effects)
  w.calls.length = 0
  w.state.sha = 'b'.repeat(40)
  await checkOnce(w.effects)
  assert.equal(fullChecks(w), 1)
  assert.equal(w.effects.store.get('o/n')!.sha, 'b'.repeat(40))
})

test('a result 15 minutes old runs the full check, and one a minute younger does not', async () => {
  const w = world()
  await checkOnce(w.effects)
  w.calls.length = 0
  w.state.now = new Date(T0.getTime() + RECHECK_MS - 1)
  await checkOnce(w.effects)
  assert.equal(fullChecks(w), 0)
  w.state.now = new Date(T0.getTime() + RECHECK_MS)
  await checkOnce(w.effects)
  assert.equal(fullChecks(w), 1)
  assert.equal(w.effects.store.get('o/n')!.checkedAt, w.state.now.toISOString())
})

test('a result for another base runs the full check', async () => {
  const w = world()
  w.effects.store.put('o/n', stored({ base: 'develop' }))
  await checkOnce(w.effects)
  assert.equal(fullChecks(w), 1)
  assert.equal(w.effects.store.get('o/n')!.base, 'main')
})

test('a result missing a current requirement runs the full check', async () => {
  const w = world()
  const old = stored()
  old.checks = old.checks.slice(0, -1)
  w.effects.store.put('o/n', old)
  await checkOnce(w.effects)
  assert.equal(fullChecks(w), 1)
  assert.equal(w.effects.store.get('o/n')!.checks.length, requirements(BOT).length)
})

test('a Greptile comment found once is attested and the search is not made again', async () => {
  const w = world()
  await checkOnce(w.effects)
  assert.equal(w.effects.store.greptile('o/n'), true)
  assert.equal(w.calls.filter((c) => c.startsWith('/search/')).length, 1)
  w.calls.length = 0
  w.state.sha = 'c'.repeat(40)
  await checkOnce(w.effects)
  assert.equal(fullChecks(w), 1)
  assert.equal(w.calls.filter((c) => c.startsWith('/search/')).length, 0)
})

test('without a Greptile comment nothing is attested and the search repeats', async () => {
  const w = world()
  w.state.greptile = false
  await checkOnce(w.effects)
  assert.equal(w.effects.store.greptile('o/n'), false)
  assert.equal(w.effects.store.get('o/n')!.checks.find((c) => c.requirementId === 'greptile')!.status, 'fail')
})

test('a transient failure keeps the old result and logs, and the other repos are still checked', async () => {
  const w = world([{ repo: 'o/a', base: 'main' }, { repo: 'o/b', base: 'main' }])
  w.effects.store.put('o/a', stored())
  w.state.failing.add('o/a')
  w.state.now = new Date(T0.getTime() + RECHECK_MS)
  await checkOnce(w.effects)
  assert.equal(w.effects.store.get('o/a')!.checkedAt, T0.toISOString())
  assert.ok(w.effects.store.get('o/b'))
  assert.equal(w.logs.length, 1)
  assert.match(w.logs[0], /^repo checks: o\/a: /)
})

test('a repo the bot cannot see becomes one failing push check with its step', async () => {
  const w = world()
  w.effects.store.put('o/n', stored({ fixPrompt: 'old' }))
  w.state.hidden.add('o/n')
  w.state.now = new Date(T0.getTime() + 60_000)
  await checkOnce(w.effects)
  const result = w.effects.store.get('o/n')!
  assert.equal(result.sha, '')
  assert.equal(result.checkedAt, w.state.now.toISOString())
  assert.equal(result.fixPrompt, null)
  assert.equal(result.checks.length, 1)
  assert.equal(result.checks[0].requirementId, 'marge_watson_push')
  assert.equal(result.checks[0].status, 'fail')
  assert.ok(result.checks[0].step)
  const [entry] = repoEntries(w.repos, w.effects.store, requirements(BOT))
  assert.equal(entry.baseSha, null)
  assert.equal(entry.checks.length, 1)
})

test('a lost-access result does not run the full check every pass, only once the repo is back', async () => {
  const w = world()
  w.state.hidden.add('o/n')
  await checkOnce(w.effects)
  await checkOnce(w.effects)
  assert.equal(fullChecks(w), 0)
  w.state.hidden.delete('o/n')
  await checkOnce(w.effects)
  assert.equal(fullChecks(w), 1)
  assert.equal(w.effects.store.get('o/n')!.checks.length, requirements(BOT).length)
})

test('a base branch that is gone clears the stored result and logs', async () => {
  const w = world()
  w.effects.store.put('o/n', stored())
  w.effects.store.attest('o/n')
  w.state.noBase.add('o/n')
  w.state.now = new Date(T0.getTime() + 60_000)
  await checkOnce(w.effects)
  assert.equal(w.effects.store.get('o/n'), null)
  assert.equal(w.effects.store.greptile('o/n'), true)
  assert.equal(w.logs.length, 1)
})

test('checkLoop checks now, sleeps, and stops when told to', async () => {
  const w = world()
  let release!: () => void
  const stop = new Promise<void>((resolve) => { release = resolve })
  const sleeps: number[] = []
  w.effects.sleep = async (ms, signal) => {
    sleeps.push(ms)
    assert.equal(signal.aborted, false)
    release()
    await stop
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(signal.aborted, true)
  }
  await checkLoop(w.effects, stop)
  assert.deepEqual(sleeps, [60_000])
  assert.ok(w.effects.store.get('o/n'))
})

test('the store creates the folder it writes into', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'repos-test-')), 'new', 'repo-checks.json')
  fileResultStore(file).attest('o/n')
  assert.equal(fileResultStore(file).greptile('o/n'), true)
})

test('a Greptile attestation made while a check is in flight is not overwritten with a failure', async () => {
  const w = world()
  w.state.greptile = false
  const inner = w.effects.github.fetch
  w.effects.github.fetch = (async (url, init) => {
    const response = await inner(url, init)
    if (String(url).includes('/search/')) w.effects.store.attest('o/n')
    return response
  }) as typeof fetch
  await checkOnce(w.effects)
  const greptile = w.effects.store.get('o/n')!.checks.find((c) => c.requirementId === 'greptile')!
  assert.equal(greptile.status, 'pass')
})
