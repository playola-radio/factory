import assert from 'node:assert/strict'
import test from 'node:test'

import { headCommit, readRepo } from '../lib/github.ts'
import type { GithubDeps } from '../lib/github.ts'

const SHA = 'abc1234abc1234abc1234abc1234abc1234abc12'
const GREPTILE = '/search/issues?q=repo:o/n+is:pr+commenter:app/greptile-apps'

type Answer = { status: number; body?: unknown }
interface Call { path: string; headers: Record<string, string>; url: string }

function world(answers: Record<string, Answer | Answer[]>) {
  const calls: Call[] = []
  const sleeps: number[] = []
  const deps: GithubDeps = {
    fetch: (async (input: string, init: RequestInit) => {
      const url = String(input)
      const path = url.replace('https://api.github.com', '')
      calls.push({ path, url, headers: init.headers as Record<string, string> })
      const entry = answers[Object.keys(answers).find((key) => key.toLowerCase() === path.toLowerCase()) ?? path]
      const answer = Array.isArray(entry) ? (entry.length > 1 ? entry.shift()! : entry[0]) : entry
      if (!answer) return new Response('not found', { status: 404 })
      const text = typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body ?? {})
      return new Response(text, { status: answer.status })
    }) as typeof fetch,
    token: async () => 'tok-secret',
    sleep: async (ms) => { sleeps.push(ms) },
  }
  return { deps, calls, sleeps }
}

const REPO = { full_name: 'O/N', default_branch: 'main', permissions: { push: true } }

function healthy(extra: Record<string, Answer | Answer[]> = {}) {
  return world({
    '/repos/o/n': { status: 200, body: REPO },
    '/repos/o/n/branches/develop': { status: 200 },
    '/repos/o/n/commits/develop': { status: 200, body: { sha: SHA } },
    [`/repos/o/n/contents/CLAUDE.md?ref=${SHA}`]: { status: 200, body: '# Claude\n## QA\nrun it' },
    [`/repos/o/n/contents/AGENTS.md?ref=${SHA}`]: { status: 200, body: '# Agents' },
    [`/repos/o/n/contents/factory/DEMO.md?ref=${SHA}`]: { status: 200, body: 'demo' },
    [`/repos/o/n/contents/design?ref=${SHA}`]: { status: 200, body: [{ name: 'app.pen', type: 'file' }] },
    [GREPTILE]: { status: 200, body: { total_count: 2 } },
    ...extra,
  })
}

test('every request is authorized, goes to api.github.com, and file reads ask for raw', async () => {
  const w = healthy()
  await readRepo('o/n', null, false, w.deps)
  assert.ok(w.calls.length > 0)
  for (const call of w.calls) {
    assert.ok(call.url.startsWith('https://api.github.com/'))
    assert.equal(call.headers.authorization, 'Bearer tok-secret')
  }
  assert.equal(w.calls.find((c) => c.path.includes('CLAUDE.md'))!.headers.accept, 'application/vnd.github.raw')
})

test('a null base reads the default branch when develop is absent', async () => {
  const w = healthy({
    '/repos/o/n/branches/develop': { status: 404 },
    '/repos/o/n/commits/main': { status: 200, body: { sha: SHA } },
  })
  const reading = await readRepo('o/n', null, false, w.deps)
  assert.equal(reading.state === 'read' && reading.facts.base, 'main')
})

test('a given base is used without looking at branches', async () => {
  const w = healthy({ '/repos/o/n/commits/release': { status: 200, body: { sha: SHA } } })
  const reading = await readRepo('o/n', 'release', false, w.deps)
  assert.equal(reading.state === 'read' && reading.facts.base, 'release')
  assert.ok(!w.calls.some((c) => c.path.includes('/branches/')))
})

test('a base with a slash is sent encoded', async () => {
  const w = healthy({ '/repos/o/n/commits/release%2F2.0': { status: 200, body: { sha: SHA } } })
  const reading = await readRepo('o/n', 'release/2.0', false, w.deps)
  assert.equal(reading.state === 'read' && reading.facts.base, 'release/2.0')
})

test('facts carry the API spelling, push right, files read at the sha, demo and canvas', async () => {
  const reading = await readRepo('o/n', null, false, healthy().deps)
  assert.equal(reading.state, 'read')
  if (reading.state !== 'read') return
  assert.deepEqual(reading.facts, {
    repo: 'O/N',
    base: 'develop',
    sha: SHA,
    canPush: true,
    agentFiles: [
      { name: 'CLAUDE.md', text: '# Claude\n## QA\nrun it' },
      { name: 'AGENTS.md', text: '# Agents' },
    ],
    hasDemo: true,
    hasCanvas: true,
    greptile: true,
  })
})

test('absent files, a read-only bot, and a design folder without a canvas', async () => {
  const w = healthy({
    '/repos/o/n': { status: 200, body: { ...REPO, permissions: { push: false } } },
    [`/repos/o/n/contents/CLAUDE.md?ref=${SHA}`]: { status: 404 },
    [`/repos/o/n/contents/factory/DEMO.md?ref=${SHA}`]: { status: 404 },
    [`/repos/o/n/contents/design?ref=${SHA}`]: { status: 200, body: [{ name: 'notes.md', type: 'file' }] },
    [GREPTILE]: { status: 200, body: { total_count: 0 } },
  })
  const reading = await readRepo('o/n', null, false, w.deps)
  assert.equal(reading.state, 'read')
  if (reading.state !== 'read') return
  assert.equal(reading.facts.canPush, false)
  assert.deepEqual(reading.facts.agentFiles.map((f) => f.name), ['AGENTS.md'])
  assert.equal(reading.facts.hasDemo, false)
  assert.equal(reading.facts.hasCanvas, false)
  assert.equal(reading.facts.greptile, false)
})

test('a missing design folder means no canvas', async () => {
  const w = healthy({ [`/repos/o/n/contents/design?ref=${SHA}`]: { status: 404 } })
  const reading = await readRepo('o/n', null, false, w.deps)
  assert.equal(reading.state === 'read' && reading.facts.hasCanvas, false)
})

test('a design file rather than a folder means no canvas', async () => {
  const w = healthy({ [`/repos/o/n/contents/design?ref=${SHA}`]: { status: 200, body: { name: 'design', type: 'file' } } })
  const reading = await readRepo('o/n', null, false, w.deps)
  assert.equal(reading.state === 'read' && reading.facts.hasCanvas, false)
})

test('a directory named with .pen inside design means no canvas', async () => {
  const w = healthy({ [`/repos/o/n/contents/design?ref=${SHA}`]: { status: 200, body: [{ name: 'app.pen', type: 'dir' }] } })
  const reading = await readRepo('o/n', null, false, w.deps)
  assert.equal(reading.state === 'read' && reading.facts.hasCanvas, false)
})

test('a Greptile search GitHub refuses throws instead of reading as no Greptile', async () => {
  const w = healthy({ [GREPTILE]: { status: 422, body: { message: 'Validation Failed' } } })
  await assert.rejects(readRepo('o/n', null, false, w.deps), /422/)
})

test('a known Greptile makes no search call', async () => {
  const w = healthy()
  const reading = await readRepo('o/n', null, true, w.deps)
  assert.equal(reading.state === 'read' && reading.facts.greptile, true)
  assert.ok(!w.calls.some((c) => c.path.startsWith('/search/')))
})

test('a repo that answers 404 is missing', async () => {
  const w = world({})
  assert.deepEqual(await readRepo('o/n', null, false, w.deps), { state: 'missing' })
})

test('a base with no commits is empty, and an unknown base is no base', async () => {
  const empty = healthy({ '/repos/o/n/commits/develop': { status: 409 } })
  assert.deepEqual(await readRepo('o/n', null, false, empty.deps), { state: 'empty' })
  const bad = healthy({ '/repos/o/n/commits/develop': { status: 422 } })
  assert.deepEqual(await readRepo('o/n', null, false, bad.deps), { state: 'no base' })
  const gone = healthy({ '/repos/o/n/commits/develop': { status: 404 } })
  assert.deepEqual(await readRepo('o/n', null, false, gone.deps), { state: 'no base' })
})

test('a 503 then a 200 succeeds after one sleep of 2000', async () => {
  const w = healthy({ '/repos/o/n': [{ status: 503 }, { status: 200, body: REPO }] })
  const reading = await readRepo('o/n', null, false, w.deps)
  assert.equal(reading.state, 'read')
  assert.deepEqual(w.sleeps, [2000])
})

test('three 503s throw after sleeping 2000 then 4000', async () => {
  const w = healthy({ '/repos/o/n': { status: 503 } })
  await assert.rejects(readRepo('o/n', null, false, w.deps), /GitHub answered 503 for \/repos\/o\/n/)
  assert.deepEqual(w.sleeps, [2000, 4000])
})

test('a rejected fetch is retried', async () => {
  const w = healthy()
  let first = true
  const real = w.deps.fetch
  w.deps.fetch = (async (...args: Parameters<typeof fetch>) => {
    if (first) { first = false; throw new TypeError('fetch failed') }
    return real(...args)
  }) as typeof fetch
  assert.equal((await readRepo('o/n', null, false, w.deps)).state, 'read')
  assert.deepEqual(w.sleeps, [2000])
})

test('a 401 throws at once, without sleeping or showing the token', async () => {
  const w = healthy({ '/repos/o/n': { status: 401 } })
  await assert.rejects(readRepo('o/n', null, false, w.deps), (error: Error) => {
    assert.match(error.message, /GitHub answered 401/)
    assert.ok(!error.message.includes('tok-secret'))
    return true
  })
  assert.deepEqual(w.sleeps, [])
})

test('headCommit returns the sha, or why there is none', async () => {
  assert.equal(await headCommit('o/n', 'develop', healthy().deps), SHA)
  assert.deepEqual(await headCommit('o/n', 'develop', world({}).deps), { state: 'missing' })
  const noBase = healthy({ '/repos/o/n/commits/develop': { status: 422 } })
  assert.deepEqual(await headCommit('o/n', 'develop', noBase.deps), { state: 'no base' })
  const healthyWorld = healthy()
  await headCommit('o/n', 'develop', healthyWorld.deps)
  assert.equal(healthyWorld.calls.length, 1)
})

test('a 422 on the repo lookup throws instead of being read as a repo', async () => {
  const w = healthy({ '/repos/o/n': { status: 422 } })
  await assert.rejects(readRepo('o/n', null, false, w.deps), /GitHub answered 422/)
})

test('a 422 on a file read throws instead of being taken as the file', async () => {
  const w = healthy({ [`/repos/o/n/contents/CLAUDE.md?ref=${SHA}`]: { status: 422, body: { message: 'bad' } } })
  await assert.rejects(readRepo('o/n', null, false, w.deps), /GitHub answered 422/)
})

test('a 409 on the design listing throws instead of being taken as a listing', async () => {
  const w = healthy({ [`/repos/o/n/contents/design?ref=${SHA}`]: { status: 409 } })
  await assert.rejects(readRepo('o/n', null, false, w.deps), /GitHub answered 409/)
})

test('a renamed repo is read under the name GitHub gives it', async () => {
  const w = world({
    '/repos/old/name': { status: 200, body: { ...REPO, full_name: 'o/n' } },
    '/repos/o/n/branches/develop': { status: 200 },
    '/repos/o/n/commits/develop': { status: 200, body: { sha: SHA } },
    [`/repos/o/n/contents/CLAUDE.md?ref=${SHA}`]: { status: 200, body: '# Claude' },
    [`/repos/o/n/contents/factory/DEMO.md?ref=${SHA}`]: { status: 200, body: 'demo' },
    [`/repos/o/n/contents/design?ref=${SHA}`]: { status: 200, body: [{ name: 'app.pen', type: 'file' }] },
    [GREPTILE]: { status: 200, body: { total_count: 1 } },
  })
  const reading = await readRepo('old/name', null, false, w.deps)
  assert.equal(reading.state, 'read')
  assert.equal(reading.state === 'read' && reading.facts.repo, 'o/n')
})

test('directories named CLAUDE.md, AGENTS.md, or factory/DEMO.md are rejected', async () => {
  const w = healthy({
    [`/repos/o/n/contents/CLAUDE.md?ref=${SHA}`]: { status: 200, body: [{ name: 'notes.md', type: 'file' }] },
    [`/repos/o/n/contents/AGENTS.md?ref=${SHA}`]: { status: 200, body: [{ name: 'notes.md', type: 'file' }] },
    [`/repos/o/n/contents/factory/DEMO.md?ref=${SHA}`]: { status: 200, body: [{ name: 'run.sh', type: 'file' }] },
  })
  const reading = await readRepo('o/n', null, false, w.deps)
  assert.equal(reading.state, 'read')
  if (reading.state !== 'read') return
  assert.deepEqual(reading.facts.agentFiles, [])
  assert.equal(reading.facts.hasDemo, false)
})
