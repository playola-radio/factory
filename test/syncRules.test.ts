import assert from 'node:assert/strict'
import test from 'node:test'

import { requirements } from '../lib/requirements.ts'
import type { Check } from '../lib/requirements.ts'
import { answerProblem, answerResultProblem, checkRequirements, cleanRepos, readOwnerAnswers, readRequests } from '../lib/syncRules.ts'
import type { AnswerResult, OnboardResult, RepoEntry } from '../lib/syncRules.ts'

const LIST = requirements('marge-watson')
const ID = '6f1d2c8e-0b7a-4c55-9d1e-2a9b3f4c5d6e'
const STEP = { title: 'Give access', text: 'Do it.', linkLabel: 'Open', url: 'https://github.com/o/n/settings/access' }

const pass = (requirementId: string): Check => ({ requirementId, status: 'pass', detail: null, step: null })
const fail = (requirementId: string, step: Check['step'] = null, detail: string | null = 'Missing.'): Check => ({ requirementId, status: 'fail', detail, step })
const allPass = () => LIST.map((r) => pass(r.id))

function entry(overrides: Partial<RepoEntry> = {}): RepoEntry {
  return { repo: 'o/n', base: 'main', baseSha: 'a'.repeat(40), checkedAt: '2026-12-03T18:39:10.000Z', checks: allPass(), fixPrompt: null, ...overrides }
}

function clean(entries: RepoEntry[]) {
  const logs: string[] = []
  return { kept: cleanRepos(entries, LIST, (m) => logs.push(m)), logs }
}

function withChecks(checks: Check[], fixPrompt: string | null = null) {
  return clean([entry({ checks, fixPrompt })])
}

test('checkRequirements accepts the real list', () => {
  assert.doesNotThrow(() => checkRequirements(requirements('marge-watson')))
})

test('checkRequirements throws on a count outside 1 to 30', () => {
  assert.throws(() => checkRequirements([]))
  const many = Array.from({ length: 31 }, (_, i) => ({ ...LIST[0], id: `r${i}` }))
  assert.throws(() => checkRequirements(many))
})

test('checkRequirements throws on each broken field', () => {
  const first = LIST[0]
  assert.throws(() => checkRequirements([{ ...first, id: 'Bad' }]), /id/)
  assert.throws(() => checkRequirements([first, first]), /twice|duplicate|unique/i)
  assert.throws(() => checkRequirements([{ ...first, title: '' }]), /title/)
  assert.throws(() => checkRequirements([{ ...first, title: 'x'.repeat(41) }]), /title/)
  assert.throws(() => checkRequirements([{ ...first, description: 'x'.repeat(301) }]), /description/)
  assert.throws(() => checkRequirements([{ ...first, scope: 'org' as 'repo' }]), /scope/)
})

test('cleanRepos keeps a valid entry silently', () => {
  const { kept, logs } = clean([entry()])
  assert.equal(kept.length, 1)
  assert.deepEqual(logs, [])
})

test('cleanRepos drops an entry with a bad repo', () => {
  for (const repo of ['no-slash', 'a/b/c', 'o/n$', `${'x'.repeat(101)}/n`, '/n']) {
    const { kept, logs } = clean([entry({ repo })])
    assert.equal(kept.length, 0, repo)
    assert.equal(logs.length, 1)
    assert.match(logs[0], new RegExp(repo.replace(/[$/]/g, '.')))
  }
})

test('cleanRepos drops a repo already listed, ignoring case', () => {
  const { kept, logs } = clean([entry({ repo: 'O/N' }), entry({ repo: 'o/n' })])
  assert.deepEqual(kept.map((e) => e.repo), ['O/N'])
  assert.equal(logs.length, 1)
})

test('cleanRepos drops an empty or over-long base', () => {
  assert.equal(clean([entry({ base: '' })]).kept.length, 0)
  const long = clean([entry({ base: 'b'.repeat(201) })])
  assert.equal(long.kept.length, 0)
  assert.equal(long.logs.length, 1)
  assert.equal(clean([entry({ base: 'b'.repeat(200) })]).kept.length, 1)
})

test('cleanRepos drops a bad baseSha and allows null', () => {
  for (const baseSha of ['abcdef', 'ABCDEF1', 'g'.repeat(7), 'a'.repeat(41)]) {
    const { kept, logs } = clean([entry({ baseSha })])
    assert.equal(kept.length, 0, baseSha)
    assert.equal(logs.length, 1)
  }
  assert.equal(clean([entry({ baseSha: 'abcdef1' })]).kept.length, 1)
  assert.equal(clean([entry({ baseSha: null })]).kept.length, 1)
})

test('cleanRepos drops a checkedAt that is not a UTC time and allows null', () => {
  for (const checkedAt of ['2026-12-03', '2026-12-03T18:39:10+01:00', '2026-13-45T18:39:10Z']) {
    const { kept, logs } = clean([entry({ checkedAt })])
    assert.equal(kept.length, 0, checkedAt)
    assert.equal(logs.length, 1)
  }
  assert.equal(clean([entry({ checkedAt: null })]).kept.length, 1)
})

test('cleanRepos keeps at most 50 entries and logs the rest', () => {
  const entries = Array.from({ length: 51 }, (_, i) => entry({ repo: `o/n${i}` }))
  const { kept, logs } = clean(entries)
  assert.equal(kept.length, 50)
  assert.equal(logs.length, 1)
  assert.match(logs[0], /o\/n50/)
})

test('cleanRepos drops a check for an unknown requirement', () => {
  const { kept, logs } = withChecks([...allPass(), pass('mystery')])
  assert.equal(kept[0].checks.length, LIST.length)
  assert.equal(logs.length, 1)
  assert.match(logs[0], /o\/n/)
  assert.match(logs[0], /mystery/)
})

test('cleanRepos drops a duplicate check, keeping the first', () => {
  const { kept, logs } = withChecks([pass('greptile'), fail('greptile', STEP)])
  assert.deepEqual(kept[0].checks, [pass('greptile')])
  assert.equal(logs.length, 1)
})

test('cleanRepos drops a fail without detail or with a 301-character detail', () => {
  const none = withChecks([fail('qa_section', null, null)])
  assert.equal(none.kept[0].checks.length, 0)
  assert.equal(none.logs.length, 1)
  const long = withChecks([fail('greptile', STEP, 'x'.repeat(301))])
  assert.equal(long.kept[0].checks.length, 0)
  assert.equal(long.logs.length, 1)
})

test('cleanRepos requires a step on a failing github check', () => {
  const { kept, logs } = withChecks([fail('greptile')])
  assert.equal(kept[0].checks.length, 0)
  assert.equal(logs.length, 1)
  assert.equal(withChecks([fail('greptile', STEP)]).kept[0].checks.length, 1)
})

test('cleanRepos drops a step on a repo check or on a pass', () => {
  const onRepo = withChecks([fail('qa_section', STEP)], 'fix it')
  assert.equal(onRepo.kept[0].checks.length, 0)
  assert.equal(onRepo.logs.length, 1)
  const onPass = withChecks([{ ...pass('greptile'), step: STEP }])
  assert.equal(onPass.kept[0].checks.length, 0)
  assert.equal(onPass.logs.length, 1)
})

test('cleanRepos drops a step with a bad url or a bad title, text or label', () => {
  const bad = [
    { ...STEP, url: 'http://github.com/x' },
    { ...STEP, url: `https://${'x'.repeat(493)}` },
    { ...STEP, title: '' },
    { ...STEP, title: 'x'.repeat(81) },
    { ...STEP, text: '' },
    { ...STEP, text: 'x'.repeat(401) },
    { ...STEP, linkLabel: '' },
    { ...STEP, linkLabel: 'x'.repeat(41) },
  ]
  for (const step of bad) {
    const { kept, logs } = withChecks([fail('greptile', step)])
    assert.equal(kept[0].checks.length, 0, JSON.stringify(step))
    assert.equal(logs.length, 1)
  }
  const edge = { title: 'x'.repeat(80), text: 'x'.repeat(400), linkLabel: 'x'.repeat(40), url: `https://${'x'.repeat(492)}` }
  assert.equal(withChecks([fail('greptile', edge)]).kept[0].checks.length, 1)
})

test('cleanRepos makes the fixPrompt null once the only failing repo check is dropped', () => {
  const { kept } = withChecks([fail('qa_section', STEP)], 'fix it')
  assert.equal(kept[0].checks.length, 0)
  assert.equal(kept[0].fixPrompt, null)
})

test('cleanRepos nulls a fixPrompt when no repo check fails', () => {
  const { kept } = withChecks([fail('greptile', STEP), pass('qa_section')], 'fix it')
  assert.equal(kept[0].fixPrompt, null)
})

test('cleanRepos keeps the fixPrompt of a failing repo check', () => {
  const { kept, logs } = withChecks([fail('qa_section')], 'fix it')
  assert.equal(kept[0].fixPrompt, 'fix it')
  assert.deepEqual(logs, [])
})

test('cleanRepos drops an entry with a failing repo check but no usable prompt', () => {
  for (const fixPrompt of [null, '', 'x'.repeat(16385)]) {
    const { kept, logs } = withChecks([fail('qa_section')], fixPrompt)
    assert.equal(kept.length, 0)
    assert.equal(logs.length, 1)
  }
  assert.equal(withChecks([fail('qa_section')], 'x'.repeat(16384)).kept.length, 1)
})

function result(overrides: Record<string, unknown> = {}): OnboardResult {
  return { id: ID, outcome: 'added', base: 'main', baseSha: 'a'.repeat(7), checkedAt: '2026-12-03T16:41:52.000Z', checks: allPass(), fixPrompt: null, ...overrides } as OnboardResult
}

const notAdded = (overrides: Record<string, unknown> = {}) =>
  result({ outcome: 'not_added', checks: [...LIST.slice(0, -1).map((r) => pass(r.id)), fail('design_canvas')], fixPrompt: 'fix it', ...overrides })

const cannotOpen = (overrides: Record<string, unknown> = {}) =>
  result({ outcome: 'cannot_open', base: null, baseSha: null, checkedAt: null, checks: [], fixPrompt: null, ...overrides })

test('answerProblem accepts a valid answer of each outcome', () => {
  assert.equal(answerProblem(result(), LIST), null)
  assert.equal(answerProblem(notAdded(), LIST), null)
  assert.equal(answerProblem(cannotOpen(), LIST), null)
})

test('answerProblem rejects an id that is not a lower-case uuid', () => {
  assert.match(answerProblem(result({ id: 'nope' }), LIST)!, /id/)
  assert.ok(answerProblem(result({ id: ID.toUpperCase() }), LIST))
})

test('answerProblem rejects added with a fail or a fixPrompt', () => {
  assert.ok(answerProblem(result({ checks: [...allPass().slice(1), fail('design_canvas')] }), LIST))
  assert.ok(answerProblem(result({ fixPrompt: 'fix it' }), LIST))
})

test('answerProblem rejects not_added with no fail', () => {
  assert.ok(answerProblem(notAdded({ checks: allPass(), fixPrompt: null }), LIST))
})

test('answerProblem rejects a check count other than one per requirement', () => {
  assert.ok(answerProblem(result({ checks: allPass().slice(1) }), LIST))
  assert.ok(answerProblem(result({ checks: [...allPass(), pass('greptile')] }), LIST))
  assert.ok(answerProblem(result({ checks: [...allPass().slice(1), pass('greptile')] }), LIST))
})

test('answerProblem applies the per-check rules', () => {
  assert.ok(answerProblem(notAdded({ checks: [...allPass().slice(0, -1), fail('design_canvas', null, null)] }), LIST))
  assert.ok(answerProblem(notAdded({ checks: [...allPass().slice(0, -1), fail('design_canvas', STEP)] }), LIST))
})

test('answerProblem rejects a bad base, baseSha or checkedAt on added and not_added', () => {
  assert.ok(answerProblem(result({ base: '' }), LIST))
  assert.ok(answerProblem(result({ baseSha: 'ABCDEF1' }), LIST))
  assert.ok(answerProblem(result({ checkedAt: 'yesterday' }), LIST))
})

test('answerProblem requires a fixPrompt exactly when a repo check fails', () => {
  assert.ok(answerProblem(notAdded({ fixPrompt: null }), LIST))
  const githubOnly = notAdded({ checks: [pass('marge_watson_push'), fail('greptile', STEP), ...LIST.slice(2).map((r) => pass(r.id))], fixPrompt: 'x' })
  assert.ok(answerProblem(githubOnly, LIST))
})

test('answerProblem rejects cannot_open with a base or a check', () => {
  assert.ok(answerProblem(cannotOpen({ base: 'main' }), LIST))
  assert.ok(answerProblem(cannotOpen({ checks: [pass('greptile')] }), LIST))
  assert.ok(answerProblem(cannotOpen({ fixPrompt: 'x' }), LIST))
})

test('answerProblem rejects an unknown outcome', () => {
  assert.ok(answerProblem(result({ outcome: 'maybe' }), LIST))
})

test('readRequests throws when the body is not { onboardRequests: [] }', () => {
  const log = () => {}
  for (const raw of [null, 'text', {}, { onboardRequests: {} }, []]) assert.throws(() => readRequests(raw, log))
})

test('readRequests returns the valid requests in order and logs the rest', () => {
  const logs: string[] = []
  const other = '7a1d2c8e-0b7a-4c55-9d1e-2a9b3f4c5d6e'
  const raw = {
    onboardRequests: [
      { id: ID, repo: 'o/n', greptileInstalled: true, sentAt: '2026-12-03T16:41:20.000Z' },
      { id: ID.toUpperCase(), repo: 'o/n', greptileInstalled: true },
      { id: other, repo: 'no-slash', greptileInstalled: true },
      { id: other, repo: 'o/n', greptileInstalled: 'yes' },
      null,
      { id: other, repo: 'p/q', greptileInstalled: false },
    ],
  }
  assert.deepEqual(readRequests(raw, (m) => logs.push(m)), [
    { id: ID, repo: 'o/n', greptileInstalled: true },
    { id: other, repo: 'p/q', greptileInstalled: false },
  ])
  assert.equal(logs.length, 4)
})

test('answerProblem rejects added and not_added with no base commit or no check time', () => {
  assert.match(answerProblem(result({ baseSha: null }), LIST)!, /base commit/)
  assert.match(answerProblem(notAdded({ baseSha: null }), LIST)!, /base commit/)
  assert.match(answerProblem(result({ checkedAt: null }), LIST)!, /check time/)
})

const RUN = '98093cbb-16c0-43a9-b026-cc9b1d91c47a'
const ANSWER = { id: ID, runId: RUN, design: '014-recorded-shows', pr: 2, text: 'The model is at s3://b/v.bin', author: { name: 'Brian', email: 'b@example.com' }, sentAt: '2026-12-03T16:41:20.000Z' }

test('readOwnerAnswers reads a missing list as no answers', () => {
  const logs: string[] = []
  assert.deepEqual(readOwnerAnswers({ onboardRequests: [] }, (m) => logs.push(m)), [])
  assert.deepEqual(logs, [])
})

test('readOwnerAnswers returns the valid answers in order and logs the rest', () => {
  const logs: string[] = []
  const bad = [
    { ...ANSWER, id: ID.toUpperCase() },
    { ...ANSWER, runId: 'run' },
    { ...ANSWER, design: '14-short' },
    { ...ANSWER, pr: 0 },
    { ...ANSWER, pr: 1.5 },
    { ...ANSWER, text: '' },
    { ...ANSWER, text: 'x'.repeat(16001) },
    { ...ANSWER, author: { name: '', email: 'b@example.com' } },
    { ...ANSWER, author: { name: 'Brian', email: 'e'.repeat(201) } },
    { ...ANSWER, author: null },
    { ...ANSWER, sentAt: '2026-12-03 16:41' },
    null,
  ]
  const other = { ...ANSWER, id: '7a1d2c8e-0b7a-4c55-9d1e-2a9b3f4c5d6e', text: 'x'.repeat(16000) }
  assert.deepEqual(readOwnerAnswers({ onboardRequests: [], ownerAnswers: [ANSWER, ...bad, { ...other, extra: 1 }] }, (m) => logs.push(m)), [ANSWER, other])
  assert.equal(logs.length, bad.length)
})

test('readOwnerAnswers logs a list that is not a list and reads it as none', () => {
  const logs: string[] = []
  assert.deepEqual(readOwnerAnswers({ onboardRequests: [], ownerAnswers: {} }, (m) => logs.push(m)), [])
  assert.equal(logs.length, 1)
})

const COMMITTED: AnswerResult = { id: ID, outcome: 'committed', branch: 'factory/014-recorded-shows/pr-2', commitSha: 'a'.repeat(40), committedAt: '2026-12-03T16:42:00.000Z' }
const NOT_WAITING: AnswerResult = { id: ID, outcome: 'not_waiting', branch: null, commitSha: null, committedAt: null }

test('answerResultProblem accepts a committed and a not_waiting result', () => {
  assert.equal(answerResultProblem(COMMITTED), null)
  assert.equal(answerResultProblem(NOT_WAITING), null)
})

test('answerResultProblem rejects results the report server would refuse', () => {
  const bad = [
    { ...COMMITTED, id: 'x' },
    { ...COMMITTED, branch: '' },
    { ...COMMITTED, branch: 'b'.repeat(201) },
    { ...COMMITTED, commitSha: 'a'.repeat(7) },
    { ...COMMITTED, commitSha: 'A'.repeat(40) },
    { ...COMMITTED, committedAt: '2026-12-03T16:42:00+01:00' },
    { ...NOT_WAITING, branch: 'b' },
    { ...COMMITTED, outcome: 'other' },
  ] as AnswerResult[]
  for (const result of bad) assert.notEqual(answerResultProblem(result), null, JSON.stringify(result))
})
