import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import type { GithubDeps } from '../lib/github.ts'
import { createOnboarder, type OnboardEffects } from '../lib/onboard.ts'
import { fileResultStore } from '../lib/repos.ts'
import type { OnboardRequest } from '../lib/syncRules.ts'
import { loadWatchConfig, type RepoConfig } from '../lib/watch.ts'

const BOT = 'marge-watson'
const SHA = 'AbCdEf0123456789'.padEnd(40, '0')
const QA = '# Repo\n\n## QA\n\nRun the tests and lint. Record proof.\n'
const T0 = new Date('2026-12-03T10:00:00.000Z')
const ID1 = '11111111-1111-4111-8111-111111111111'
const ID2 = '22222222-2222-4222-8222-222222222222'

interface State { hidden: Set<string>; empty: Set<string>; failing: Set<string>; noDesign: boolean; greptile: boolean; now: Date; cloneFails: boolean }

function world() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'onboard-test-'))
  const existing = path.join(home, 'repos', 'x', 'existing')
  fs.mkdirSync(path.join(existing, '.git'), { recursive: true })
  const configPath = path.join(home, 'watch.json')
  fs.writeFileSync(configPath, JSON.stringify({ repos: [{ path: existing, base: 'develop' }] }, null, 2) + '\n')
  const isGitClone = (p: string) => fs.existsSync(path.join(p, '.git'))
  const origins = new Map<string, string>([[existing, 'x/existing']])
  const running: RepoConfig[] = loadWatchConfig(fs.readFileSync(configPath, 'utf8'), isGitClone, home).repos
  const state: State = { hidden: new Set(), empty: new Set(), failing: new Set(), noDesign: false, greptile: true, now: T0, cloneFails: false }
  const calls: string[] = []
  const clones: string[][] = []
  const logs: string[] = []
  const answer = (status: number, body: unknown) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })
  const github: GithubDeps = {
    token: async () => 't',
    sleep: async () => {},
    fetch: (async (url: string) => {
      const route = new URL(url).pathname + new URL(url).search
      calls.push(route)
      if (route.startsWith('/search/')) return answer(200, { total_count: state.greptile ? 1 : 0 })
      const repo = /^\/repos\/([^/]+\/[^/]+)/.exec(route)?.[1]
      if (!repo) return answer(404, '{}')
      if (state.failing.has(repo.toLowerCase())) return answer(503, 'down')
      if (state.hidden.has(repo.toLowerCase())) return answer(404, '{}')
      if (route === `/repos/${repo}`) return answer(200, { full_name: repo === 'o/n' ? 'O/N' : repo, default_branch: 'main', permissions: { push: true } })
      if (route.startsWith(`/repos/${repo}/branches/develop`)) return answer(404, '{}')
      if (route.startsWith(`/repos/${repo}/commits/`)) return state.empty.has(repo.toLowerCase()) ? answer(409, '{}') : answer(200, { sha: SHA })
      if (route.includes('/contents/CLAUDE.md')) return answer(200, QA)
      if (route.includes('/contents/factory/DEMO.md')) return answer(200, 'demo')
      if (route.includes('/contents/design?')) return state.noDesign ? answer(404, '{}') : answer(200, [{ name: 'a.pen', type: 'file' }])
      return answer(404, '{}')
    }) as typeof fetch,
  }
  const store = fileResultStore(path.join(home, 'repo-checks.json'))
  const effects: OnboardEffects = {
    github,
    store,
    bot: BOT,
    home,
    configPath,
    running,
    repoIdOf: (p) => origins.get(p) ?? (() => { throw new Error('no origin') })(),
    isGitClone,
    homeDir: home,
    clone: async (url, dest) => {
      clones.push([url, dest])
      if (state.cloneFails) throw new Error('network down')
      fs.mkdirSync(path.join(dest, '.git'), { recursive: true })
      const final = path.join(path.dirname(dest), path.basename(dest).replace(/^\.(.*)\.[0-9a-f-]+\.tmp$/, '$1'))
      origins.set(final, `${path.basename(path.dirname(dest))}/${path.basename(final)}`)
    },
    now: () => state.now,
    log: (m) => logs.push(m),
  }
  return { home, configPath, running, state, calls, clones, logs, effects, origins, existing }
}

const req = (id = ID1, repo = 'o/n', greptileInstalled = false): OnboardRequest => ({ id, repo, greptileInstalled })
const dest = (w: { home: string }) => path.join(w.home, 'repos', 'O', 'N')

test('the same request received twice while in progress runs once', async () => {
  const w = world()
  const onboarder = createOnboarder(w.effects)
  onboarder.receive([req()])
  onboarder.receive([req()])
  await onboarder.idle()
  assert.equal(w.clones.length, 1)
  assert.equal(onboarder.answers().length, 1)
})

test('an id answered before a restart is skipped', async () => {
  const w = world()
  const first = createOnboarder(w.effects)
  first.receive([req()])
  await first.idle()
  const second = createOnboarder(w.effects)
  second.receive([req()])
  await second.idle()
  assert.equal(w.clones.length, 1)
  assert.equal(second.answers().length, 1)
})

test('a repo that is missing or empty is answered cannot_open with nothing else', async () => {
  const w = world()
  w.state.hidden.add('o/gone')
  w.state.empty.add('o/blank')
  const onboarder = createOnboarder(w.effects)
  onboarder.receive([req(ID1, 'o/gone'), req(ID2, 'o/blank')])
  await onboarder.idle()
  assert.deepEqual(onboarder.answers(), [
    { id: ID1, outcome: 'cannot_open', base: null, baseSha: null, checkedAt: null, checks: [], fixPrompt: null },
    { id: ID2, outcome: 'cannot_open', base: null, baseSha: null, checkedAt: null, checks: [], fixPrompt: null },
  ])
})

test('a failing check answers not_added with six checks and a fix prompt, cloning nothing', async () => {
  const w = world()
  w.state.noDesign = true
  const before = fs.readFileSync(w.configPath, 'utf8')
  const onboarder = createOnboarder(w.effects)
  onboarder.receive([req()])
  await onboarder.idle()
  const [answer] = onboarder.answers()
  assert.equal(answer.outcome, 'not_added')
  assert.equal(answer.checks.length, 6)
  assert.ok(answer.fixPrompt)
  assert.equal(w.clones.length, 0)
  assert.equal(fs.readFileSync(w.configPath, 'utf8'), before)
  assert.equal(w.running.length, 1)
})

test('all passing clones, renames, watches, stores and then answers added', async () => {
  const w = world()
  const onboarder = createOnboarder(w.effects)
  onboarder.receive([req(ID1, 'o/n', true)])
  assert.deepEqual(onboarder.answers(), [])
  await onboarder.idle()
  assert.deepEqual(w.clones, [['https://github.com/O/N.git', path.join(w.home, 'repos', 'O', `.N.${ID1}.tmp`)]])
  assert.ok(fs.existsSync(path.join(dest(w), '.git')))
  assert.ok(!fs.existsSync(path.join(w.home, 'repos', 'O', `.N.${ID1}.tmp`)))
  const config = loadWatchConfig(fs.readFileSync(w.configPath, 'utf8'), w.effects.isGitClone, w.home)
  assert.deepEqual(config.repos[1], { path: dest(w), base: 'main' })
  assert.deepEqual(w.running[1], { path: dest(w), base: 'main' })
  const stored = w.effects.store.get('O/N')
  assert.equal(stored?.fixPrompt, null)
  assert.equal(stored?.checkedAt, T0.toISOString())
  assert.equal(w.effects.store.greptile('o/n'), true)
  const [answer] = onboarder.answers()
  assert.equal(answer.outcome, 'added')
  assert.equal(answer.base, 'main')
  assert.equal(answer.baseSha, SHA.slice(0, 7).toLowerCase())
  assert.equal(answer.checks.length, 6)
  assert.ok(answer.checks.every((c) => c.status === 'pass'))
})

test('a repo already watched is answered added without cloning or touching watch.json', async () => {
  const w = world()
  w.origins.set(w.existing, 'O/N')
  const before = fs.readFileSync(w.configPath, 'utf8')
  const onboarder = createOnboarder(w.effects)
  onboarder.receive([req(ID1, 'o/n', true)])
  await onboarder.idle()
  assert.equal(onboarder.answers()[0].outcome, 'added')
  assert.equal(w.clones.length, 0)
  assert.equal(fs.readFileSync(w.configPath, 'utf8'), before)
  assert.equal(w.running.length, 1)
})

test('a folder at the clone path that is not a clone of this repo gets no answer and can be retried', async () => {
  const w = world()
  fs.mkdirSync(path.join(dest(w), '.git'), { recursive: true })
  w.origins.set(dest(w), 'someone/else')
  const onboarder = createOnboarder(w.effects)
  onboarder.receive([req()])
  await onboarder.idle()
  assert.deepEqual(onboarder.answers(), [])
  assert.equal(w.clones.length, 0)
  assert.ok(w.logs.length > 0)
  w.origins.set(dest(w), 'O/N')
  onboarder.receive([req()])
  await onboarder.idle()
  assert.equal(onboarder.answers()[0].outcome, 'added')
  assert.equal(w.clones.length, 0)
  assert.equal(w.running.length, 2)
})

test('a GitHub or clone failure gives no answer and the next receive tries again', async () => {
  const w = world()
  w.state.failing.add('o/n')
  const onboarder = createOnboarder(w.effects)
  onboarder.receive([req()])
  await onboarder.idle()
  assert.deepEqual(onboarder.answers(), [])
  w.state.failing.clear()
  w.state.cloneFails = true
  onboarder.receive([req()])
  await onboarder.idle()
  assert.deepEqual(onboarder.answers(), [])
  assert.equal(w.logs.length, 2)
  w.state.cloneFails = false
  onboarder.receive([req()])
  await onboarder.idle()
  assert.equal(onboarder.answers()[0].outcome, 'added')
})

test('delivered removes an answer, survives a restart, and entries older than 7 days are dropped on write', async () => {
  const w = world()
  const onboarder = createOnboarder(w.effects)
  onboarder.receive([req(ID1)])
  await onboarder.idle()
  onboarder.delivered([ID1])
  assert.deepEqual(onboarder.answers(), [])
  assert.deepEqual(createOnboarder(w.effects).answers(), [])
  w.state.now = new Date(T0.getTime() + 8 * 24 * 60 * 60 * 1000)
  w.state.empty.add('o/blank')
  onboarder.receive([req(ID2, 'o/blank')])
  await onboarder.idle()
  const saved = JSON.parse(fs.readFileSync(path.join(w.home, 'onboard.json'), 'utf8'))
  assert.deepEqual(Object.keys(saved), [ID2])
})

test('a ticked request that ends not_added does not attest Greptile', async () => {
  const w = world()
  w.state.noDesign = true
  const onboarder = createOnboarder(w.effects)
  onboarder.receive([req(ID1, 'o/n', true)])
  await onboarder.idle()
  assert.equal(onboarder.answers()[0].outcome, 'not_added')
  assert.equal(w.effects.store.greptile('o/n'), false)
})

test('a ticked request whose clone fails leaves Greptile unattested', async () => {
  const w = world()
  w.state.cloneFails = true
  const onboarder = createOnboarder(w.effects)
  onboarder.receive([req(ID1, 'o/n', true)])
  await onboarder.idle()
  assert.deepEqual(onboarder.answers(), [])
  assert.equal(w.effects.store.greptile('o/n'), false)
})

test('a repo name with a dot part is answered cannot_open without calling GitHub', async () => {
  const w = world()
  const onboarder = createOnboarder(w.effects)
  onboarder.receive([req(ID1, '../etc'), req(ID2, 'o/..')])
  await onboarder.idle()
  assert.deepEqual(onboarder.answers().map((answer) => answer.outcome), ['cannot_open', 'cannot_open'])
  assert.deepEqual(w.calls, [])
})

test('an already-watched repo is checked on its configured base even when develop is absent on GitHub', async () => {
  const w = world()
  w.origins.set(w.existing, 'O/N')
  const onboarder = createOnboarder(w.effects)
  onboarder.receive([req(ID1, 'o/n', true)])
  await onboarder.idle()
  assert.equal(onboarder.answers()[0].outcome, 'added')
  assert.equal(onboarder.answers()[0].base, 'develop')
  assert.equal(w.effects.store.get('O/N')?.base, 'develop')
})
