import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { createOwnerAnswerer } from '../lib/ownerAnswers.ts'
import type { AnswerEffects } from '../lib/ownerAnswers.ts'
import { diskStore } from '../lib/store.ts'
import type { Claim, PrReport } from '../lib/store.ts'
import type { OwnerAnswer } from '../lib/syncRules.ts'
import type { PlannedPr } from '../lib/types.ts'
import type { Paused } from '../lib/watch.ts'

const RUN = '98093cbb-16c0-43a9-b026-cc9b1d91c47a'
const ID = '6f1d2c8e-0b7a-4c55-9d1e-2a9b3f4c5d6e'
const DESIGN = '001-first'
const BRANCH = 'factory/001-first/pr-2'
const ANSWERS = `factory/ready/${DESIGN}/Answers.md`
const COMMITTER = { name: 'Marge', email: 'marge@example.com' }
const ANSWER: OwnerAnswer = { id: ID, runId: RUN, design: DESIGN, pr: 2, text: 'The model is at s3://b/v.bin', author: { name: 'Brian  Keane', email: 'brian@example.com' }, sentAt: '2026-12-03T16:41:20.000Z' }

const planned = (number: number) => ({ number, title: `PR ${number}` }) as PlannedPr
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'Setup', GIT_AUTHOR_EMAIL: 's@example.com', GIT_COMMITTER_NAME: 'Setup', GIT_COMMITTER_EMAIL: 's@example.com' } }).trim()

function setup(options: { answers?: string } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-owner-answers-'))
  const remote = path.join(tmp, 'remote.git')
  const clone = path.join(tmp, 'clone')
  git(tmp, 'init', '-q', '--bare', '-b', 'main', remote)
  git(tmp, 'clone', '-q', remote, clone)
  fs.mkdirSync(path.join(clone, 'factory', 'ready', DESIGN), { recursive: true })
  fs.writeFileSync(path.join(clone, 'factory', 'ready', DESIGN, 'Design.md'), 'design\n')
  fs.writeFileSync(path.join(clone, 'app.ts'), 'one\n')
  if (options.answers !== undefined) fs.writeFileSync(path.join(clone, ANSWERS), options.answers)
  git(clone, 'add', '-A')
  git(clone, 'commit', '-qm', 'base')
  git(clone, 'push', '-q', 'origin', 'main')
  const worktreesDir = path.join(tmp, 'home', 'worktrees', 'owner__app')
  const worktree = path.join(worktreesDir, BRANCH.replaceAll('/', '__'))
  fs.mkdirSync(worktreesDir, { recursive: true })
  git(clone, 'worktree', 'add', '-q', '-b', BRANCH, worktree, 'origin/main')

  const store = diskStore(path.join(tmp, 'home'))
  const claim: Claim = { repo: 'owner/app', design: DESIGN, base: 'main', startedAt: '2026-12-03T16:00:00.000Z', prs: [planned(1), planned(2)], runId: RUN }
  store.claim(claim)
  const base = { attempts: 1, commits: [], problems: [], implementation: { status: 'done' as const, summary: '', checks: [], blockers: [] } }
  store.savePrReport('owner/app', { ...base, state: 'implemented', number: 1, branch: 'factory/001-first/pr-1', worktree: '', review: { state: 'merged', rounds: [], answered: [], problems: [] } })
  const blocked: PrReport = { ...base, state: 'needs attention', number: 2, branch: BRANCH, worktree, problems: ['Blocked: needs owner: the model'], implementation: { status: 'blocked', summary: '', checks: [], blockers: ['needs owner: the model'] } }
  store.savePrReport('owner/app', blocked)

  const paused: Paused = new Map([[clone, { code: 3, at: 0 }]])
  const logs: string[] = []
  let wakes = 0
  const effects: AnswerEffects = {
    store,
    repos: [{ path: clone, base: 'main' }],
    paused,
    repoIdOf: () => 'owner/app',
    isAlive: () => true,
    committer: COMMITTER,
    push: (cwd, _repoId, branch) => void git(cwd, 'push', '-q', 'origin', branch),
    log: (message) => logs.push(message),
    wake: () => void (wakes += 1),
  }
  const answerer = createOwnerAnswerer(effects)
  return { tmp, remote, clone, worktree, worktreesDir, store, paused, logs, effects, answerer, blocked, wakes: () => wakes }
}

const remoteLog = (remote: string, format: string) => git(remote, 'log', '-1', `--format=${format}`, BRANCH)

test('a committed answer wakes the watcher so the build restarts at once', () => {
  const { answerer, wakes } = setup()
  answerer.receive([ANSWER])
  assert.equal(wakes(), 1)
})

test('an answer that un-pauses nothing does not wake the watcher', () => {
  const { answerer, paused, wakes } = setup()
  paused.clear()
  answerer.receive([ANSWER])
  assert.equal(wakes(), 0)
})

test('an answer for a parked build is committed alone on its PR branch, pushed, and the repo un-paused', () => {
  const { answerer, worktree, worktreesDir, remote, clone, paused } = setup()
  fs.writeFileSync(path.join(worktree, 'app.ts'), 'edited\n')
  fs.writeFileSync(path.join(worktree, 'staged.ts'), 'staged\n')
  git(worktree, 'add', 'staged.ts')
  answerer.receive([ANSWER])
  const sha = remoteLog(remote, '%H')
  assert.equal(git(worktree, 'rev-parse', 'HEAD'), sha)
  assert.deepEqual(git(worktree, 'show', '--name-only', '--format=', sha).split('\n'), [ANSWERS])
  assert.equal(git(worktree, 'status', '--porcelain'), 'M app.ts\nA  staged.ts')
  assert.equal(remoteLog(remote, '%an <%ae> / %cn <%ce>'), 'Brian Keane <brian@example.com> / Marge <marge@example.com>')
  assert.equal(fs.readFileSync(path.join(worktree, ANSWERS), 'utf8'), `## Answer from Brian Keane — ${ANSWER.sentAt}\n<!-- marge-answer: ${ID} -->\n\n${ANSWER.text}\n`)
  assert.equal(paused.has(clone), false)
  assert.equal(fs.existsSync(path.join(worktreesDir, 'build.pid')), false)
  const [result] = answerer.results()
  assert.deepEqual(result, { id: ID, outcome: 'committed', branch: BRANCH, commitSha: sha, committedAt: new Date(remoteLog(remote, '%cI')).toISOString() })
})

test('an answer is appended after a blank line to answers already there', () => {
  const { answerer, worktree } = setup({ answers: 'Earlier answer' })
  answerer.receive([ANSWER])
  assert.match(fs.readFileSync(path.join(worktree, ANSWERS), 'utf8'), /^Earlier answer\n\n## Answer from Brian Keane/)
})

test('the same answer sent again is not appended twice, and the branch is still pushed', () => {
  const { answerer, worktree, remote, paused, clone } = setup()
  answerer.receive([ANSWER])
  const first = answerer.results()[0]
  answerer.delivered([ID])
  assert.deepEqual(answerer.results(), [])
  git(remote, 'update-ref', '-d', `refs/heads/${BRANCH}`)
  paused.set(clone, { code: 3, at: 0 })
  answerer.receive([ANSWER])
  assert.equal(fs.readFileSync(path.join(worktree, ANSWERS), 'utf8').split(`marge-answer: ${ID}`).length, 2)
  assert.deepEqual(answerer.results(), [first])
  assert.equal(remoteLog(remote, '%H'), first.commitSha)
})

test('an answer already waiting to be sent is not handled again', () => {
  const { answerer, paused, clone, remote } = setup()
  answerer.receive([ANSWER])
  git(remote, 'update-ref', '-d', `refs/heads/${BRANCH}`)
  paused.set(clone, { code: 3, at: 0 })
  answerer.receive([ANSWER])
  assert.equal(answerer.results().length, 1)
  assert.equal(git(remote, 'branch', '--list', BRANCH), '')
})

const NOT_WAITING = { id: ID, outcome: 'not_waiting', branch: null, commitSha: null, committedAt: null }

for (const [name, change] of [
  ['the repo is paused for another reason', ({ paused, clone }) => paused.set(clone, { code: 1, at: 0 })],
  ['the repo is paused to try again rather than to wait on the owner', ({ paused, clone }) => paused.set(clone, { code: 2, at: 0 })],
  ['the answer is for another PR', ({ answer }) => (answer.pr = 1)],
  ['the answer is for another design', ({ answer }) => (answer.design = '002-other')],
  ['the answer is for another run', ({ answer }) => (answer.runId = '11111111-2222-4333-8444-555555555555')],
  ['the PR is not waiting on an owner blocker', ({ store, blocked }) => store.savePrReport('owner/app', { ...blocked, implementation: { ...blocked.implementation, blockers: ['no simulator'] } })],
  ['the worktree is gone', ({ worktree }) => fs.rmSync(worktree, { recursive: true })],
  ['the build has moved past the blocker and is running', ({ paused, store, blocked }) => (paused.clear(), store.savePrReport('owner/app', { ...blocked, state: 'implemented' }))],
] as [string, (world: ReturnType<typeof setup> & { answer: OwnerAnswer }) => void][]) {
  test(`an answer is not_waiting and changes nothing when ${name}`, () => {
    const world = { ...setup(), answer: { ...ANSWER } }
    change(world)
    const before = fs.existsSync(world.worktree) ? git(world.worktree, 'rev-parse', 'HEAD') : null
    const pausedBefore = [...world.paused]
    world.answerer.receive([world.answer])
    assert.deepEqual(world.answerer.results(), [NOT_WAITING])
    assert.equal(git(world.remote, 'branch', '--list', BRANCH), '')
    if (before) assert.equal(git(world.worktree, 'rev-parse', 'HEAD'), before)
    if (before) assert.equal(fs.existsSync(path.join(world.worktree, ANSWERS)), false)
    assert.deepEqual([...world.paused], pausedBefore)
  })
}

for (const state of ['stopped at round limit', 'fix failed'] as const) {
  test(`an answer for a PR whose review gate ended "${state}" is committed on its branch and un-pauses the repo`, () => {
    const { answerer, store, blocked, paused, clone, remote } = setup()
    const finding = { id: 'B1', severity: 'P1' as const, where: 'links.py:90', problem: 'a link slips past the filter' }
    store.savePrReport('owner/app', { ...blocked, state: 'implemented', problems: [], implementation: { status: 'done', summary: '', checks: [], blockers: [] }, gate: { state, rounds: [{ round: 3, verdict: 'not clean', excessAudited: true, findings: [finding] }], problems: [] } })
    answerer.receive([ANSWER])
    assert.equal(answerer.results()[0].outcome, 'committed')
    assert.equal(paused.has(clone), false)
    assert.match(remoteLog(remote, '%s'), /record the owner's answer/)
  })
}

test('an answer for a PR whose attempts ran out is committed, since a new answer grants another attempt', () => {
  const { answerer, store, blocked } = setup()
  store.savePrReport('owner/app', { ...blocked, attempts: 3, problems: ['Check failed: npm test'], implementation: { status: 'done', summary: '', checks: [], blockers: [] } })
  answerer.receive([ANSWER])
  assert.equal(answerer.results()[0].outcome, 'committed')
})

for (const [name, change] of [
  ['the repo is not paused (the watcher is building it)', ({ paused }) => paused.clear()],
  ['a build holds the lock', ({ worktreesDir }) => fs.writeFileSync(path.join(worktreesDir, 'build.pid'), '999999')],
] as [string, (world: ReturnType<typeof setup>) => void][]) {
  test(`an answer reports nothing and changes nothing while ${name}, so a resend tries again`, () => {
    const world = setup()
    change(world)
    const before = git(world.worktree, 'rev-parse', 'HEAD')
    world.answerer.receive([ANSWER])
    assert.deepEqual(world.answerer.results(), [])
    assert.equal(git(world.worktree, 'rev-parse', 'HEAD'), before)
    assert.equal(fs.existsSync(path.join(world.worktree, ANSWERS)), false)
  })
}

test('a push that fails is logged, keeps the pause and reports nothing, so a resend tries again', () => {
  const { answerer, effects, paused, clone, logs, remote } = setup()
  effects.push = () => {
    throw new Error('network down')
  }
  answerer.receive([ANSWER])
  assert.deepEqual(answerer.results(), [])
  assert.equal(paused.get(clone)?.code, 3)
  assert.match(logs.join('\n'), /network down/)
  effects.push = (cwd, _repoId, branch) => void git(cwd, 'push', '-q', 'origin', branch)
  answerer.receive([ANSWER])
  assert.equal(answerer.results()[0].outcome, 'committed')
  assert.equal(remoteLog(remote, '%H'), answerer.results()[0].commitSha)
})

test('a commit that fails leaves Answers.md as it was, reports nothing, and keeps the pause', () => {
  const { answerer, worktree, paused, clone, logs } = setup({ answers: 'Earlier answer\n' })
  const hook = path.join(git(worktree, 'rev-parse', '--git-path', 'hooks'), 'pre-commit')
  fs.mkdirSync(path.dirname(path.resolve(worktree, hook)), { recursive: true })
  fs.writeFileSync(path.resolve(worktree, hook), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  answerer.receive([ANSWER])
  assert.deepEqual(answerer.results(), [])
  assert.equal(fs.readFileSync(path.join(worktree, ANSWERS), 'utf8'), 'Earlier answer\n')
  assert.equal(git(worktree, 'status', '--porcelain'), '')
  assert.equal(paused.get(clone)?.code, 3)
  assert.match(logs.join('\n'), /Could not commit the owner's answer/)
})

test('multiple answers for the same build in one receive are all committed before un-pausing', () => {
  const { answerer, worktree, remote, clone, paused } = setup()
  const second: OwnerAnswer = { ...ANSWER, id: '7a2e3d9f-1c8b-4d66-8e2f-3b0c4a5d6e7f', text: 'And the bucket is us-east-1', sentAt: '2026-12-03T16:42:00.000Z' }
  answerer.receive([ANSWER, second])
  const results = answerer.results()
  assert.equal(results.length, 2)
  assert.equal(results[0].id, ID)
  assert.equal(results[0].outcome, 'committed')
  assert.equal(results[1].id, second.id)
  assert.equal(results[1].outcome, 'committed')
  assert.equal(remoteLog(remote, '%H'), results[1].commitSha)
  const content = fs.readFileSync(path.join(worktree, ANSWERS), 'utf8')
  assert.match(content, new RegExp(`marge-answer: ${ID}[\\s\\S]*marge-answer: ${second.id}`))
  assert.equal(paused.has(clone), false)
})

test("the report server's token is kept from the watched repo's git hooks", () => {
  const { answerer, worktree } = setup()
  const hook = path.join(git(worktree, 'rev-parse', '--git-path', 'hooks'), 'pre-commit')
  const seen = path.join(worktree, '..', 'seen-token')
  fs.mkdirSync(path.dirname(path.resolve(worktree, hook)), { recursive: true })
  fs.writeFileSync(path.resolve(worktree, hook), `#!/bin/sh\necho "$FACTORY_REPORT_TOKEN" > '${seen}'\n`, { mode: 0o755 })
  const previous = process.env.FACTORY_REPORT_TOKEN
  process.env.FACTORY_REPORT_TOKEN = 'secret-token'
  try {
    answerer.receive([ANSWER])
  } finally {
    if (previous === undefined) delete process.env.FACTORY_REPORT_TOKEN
    else process.env.FACTORY_REPORT_TOKEN = previous
  }
  assert.equal(answerer.results()[0].outcome, 'committed')
  assert.equal(fs.readFileSync(seen, 'utf8'), '\n')
})

test('an ignored Answers.md fails instead of reporting HEAD, and removes the appended file', () => {
  const { answerer, worktree, paused, clone, logs } = setup()
  fs.writeFileSync(path.join(worktree, '.gitignore'), 'Answers.md\n')
  answerer.receive([ANSWER])
  assert.deepEqual(answerer.results(), [])
  assert.equal(fs.existsSync(path.join(worktree, ANSWERS)), false)
  assert.equal(paused.get(clone)?.code, 3)
  assert.match(logs.join('\n'), /ignored by git/)
})

test('a failed push on a later answer in a batch keeps the repo paused', () => {
  const { answerer, effects, paused, clone, logs } = setup()
  const second: OwnerAnswer = { ...ANSWER, id: '7a2e3d9f-1c8b-4d66-8e2f-3b0c4a5d6e7f', text: 'Second answer', sentAt: '2026-12-03T16:42:00.000Z' }
  let pushes = 0
  effects.push = (cwd, _repoId, branch) => {
    pushes += 1
    if (pushes === 2) throw new Error('network down')
    git(cwd, 'push', '-q', 'origin', branch)
  }
  answerer.receive([ANSWER, second])
  assert.equal(answerer.results().length, 1)
  assert.equal(answerer.results()[0].id, ID)
  assert.equal(paused.get(clone)?.code, 3)
  assert.match(logs.join('\n'), /network down/)
})
