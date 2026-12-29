import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { digest, digestOptions, renderDigest } from '../lib/digest.ts'
import { gatherRecords } from '../lib/metrics.ts'
import { eligiblePrs, readScores } from '../lib/score.ts'
import type { ScoreLine } from '../lib/score.ts'
import type { Signature } from '../lib/signatures.ts'
import type { FrictionInstance } from '../lib/store.ts'
import { resolvedEvents, runTracesDir } from '../lib/sync.ts'

const SIGNATURES: Signature[] = [
  { id: 'gnu-timeout-missing', pattern: /command not found: timeout/, fixLocation: 'host', fix: 'Install coreutils.' },
  { id: 'zsh-unquoted-glob', pattern: /no matches found: --include=/, fixLocation: 'factory', fix: 'Quote globs.' },
]
const NOW = new Date('2026-12-30T08:00:00.000Z')
const RUN = '98093cbb-16c0-43a9-b026-cc9b1d91c47a'
const FIRST = '001-first'
const SECOND = '002-second'

const line = (value: unknown) => `${JSON.stringify(value)}\n`
const instance = (signature: string, toolCallsLost: number, extra: Partial<FrictionInstance> = {}): FrictionInstance => ({
  signature, toolCallsLost, evidence: `${signature} cost ${toolCallsLost}`, fixLocation: 'repo', fixHint: `fix ${signature} ${toolCallsLost}`, ...extra,
})

// A factory home on disk whose PRs all merged, each having hit the unquoted glob in its shell.
function factory() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-digest-'))
  const eventLog = path.join(home, 'events.jsonl')
  const scoresFile = path.join(home, 'scores.jsonl')
  const traceFolder = (repo: string, design: string) => runTracesDir(home, repo, design)
  const event = (type: string, at: string, design: string, pr: number) => fs.appendFileSync(eventLog, line({ id: RUN, runId: RUN, repo: 'owner/app', design, pr, at, type }))
  return {
    home,
    event,
    merged(design: string, pr: number, day = '2026-12-10') {
      event('pr started', `${day}T10:00:00.000Z`, design, pr)
      event('pr merged', `${day}T12:00:00.000Z`, design, pr)
      const folder = traceFolder('owner/app', design)
      fs.mkdirSync(folder, { recursive: true })
      fs.writeFileSync(
        path.join(folder, `implement-pr-${pr}.jsonl`),
        line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't', name: 'Bash', input: { command: 'grep' } }] } }) +
          line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't', content: 'zsh: no matches found: --include=*.ts' }] } }) +
          line({ type: 'result' }),
      )
    },
    scored(design: string, pr: number, instances: FrictionInstance[], extra: Partial<ScoreLine> = {}) {
      const score = instances.length === 0 ? 1 : 0.6
      fs.appendFileSync(scoresFile, line({ repo: 'owner/app', design, pr, scorer: 'env_friction', scorerVersion: '1', score, passed: score === 1, grader: 'antigravity/fake', instances, ...extra }))
    },
    summary(options: { days?: string; version?: string } = {}) {
      const { window, version } = digestOptions(options, NOW)
      return digest({
        ...gatherRecords({ eventLog, traceFolder, outsideLog: '/none', worktreesDir: path.join(home, 'worktrees'), signatures: SIGNATURES }),
        signatures: SIGNATURES,
        lines: readScores(scoresFile),
        window,
        version,
        eligible: eligiblePrs(resolvedEvents(fs.readFileSync(eventLog, 'utf8')), traceFolder),
      })
    },
    report(options: { days?: string; version?: string } = {}) {
      const { window, version } = digestOptions(options, NOW)
      return renderDigest(this.summary(options), window, version)
    },
  }
}

// Three PRs in two designs: two graded at version 1, and one only under a draft rubric.
function graded() {
  const f = factory()
  f.merged(FIRST, 1)
  f.merged(FIRST, 2)
  f.merged(SECOND, 1)
  f.scored(FIRST, 1, [instance('small-one', 2), instance('demo-db-stale', 4), instance('gnu-timeout-missing', 3)])
  f.scored(SECOND, 1, [instance('demo-db-stale', 5)])
  f.scored(FIRST, 2, [instance('draft-only', 90)], { scorerVersion: '1-rc1' })
  return f
}

test('a digest counts only the scores of its own version', () => {
  const f = graded()
  assert.match(f.report(), /Scored 2 of 3 finished PRs/)
  assert.doesNotMatch(f.report(), /draft-only/)
  const draft = f.report({ version: '1-rc1' })
  assert.match(draft, /Scored 1 of 3 finished PRs/)
  assert.match(draft, /draft-only/)
  assert.doesNotMatch(draft, /demo-db-stale/)
})

test('another scorer\'s lines are not counted', () => {
  const f = graded()
  f.scored(FIRST, 2, [instance('elsewhere', 9)], { scorer: 'other' })
  assert.match(f.report(), /Scored 2 of 3 finished PRs/)
})

test('the digest says how many graded PRs passed, and at which score', () => {
  const f = graded()
  f.merged(SECOND, 2)
  f.merged(SECOND, 3)
  f.scored(SECOND, 2, [])
  f.scored(SECOND, 3, [instance('small-one', 1)], { score: 0.2 })
  assert.match(f.report(), /Passed 1 of 4 scored PRs: 1 at 1\.0, 2 at 0\.6, 1 at 0\.2/)
})

test('known friction ranks by the tool calls it cost, and keeps one only the patterns found', () => {
  const { known } = graded().summary()
  assert.deepEqual(known, [
    { id: 'gnu-timeout-missing', toolCallsLost: 3, prs: 1, designs: 1, regexPrs: 0, regexDesigns: 0, fixLocation: 'host', fix: 'Install coreutils.' },
    { id: 'zsh-unquoted-glob', toolCallsLost: 0, prs: 0, designs: 0, regexPrs: 3, regexDesigns: 2, fixLocation: 'factory', fix: 'Quote globs.' },
  ])
})

test('a candidate seen in two designs is marked, above one that cost less', () => {
  const lines = graded().report().split('\n')
  const at = lines.findIndex((text) => /^ {2}demo-db-stale \[2\+ designs\] +9 +2 +2 +repo +fix demo-db-stale 5$/.test(text))
  assert.notEqual(at, -1)
  assert.deepEqual(lines.slice(at + 1, at + 3), [
    '    "demo-db-stale cost 5" (owner/app 002-second PR 1)',
    '    "demo-db-stale cost 4" (owner/app 001-first PR 1)',
  ])
  assert.match(lines[at + 3], /^ {2}small-one +2 +1 +1 +repo /)
})

test('candidates that cost the same rank by PRs, then by id', () => {
  const f = factory()
  f.merged(FIRST, 1)
  f.merged(FIRST, 2)
  f.scored(FIRST, 1, [instance('bb', 4), instance('aa', 4), instance('two-prs', 2)])
  f.scored(FIRST, 2, [instance('two-prs', 2)])
  assert.deepEqual(f.summary().candidates.map(({ id }) => id), ['two-prs', 'aa', 'bb'])
})

test('a candidate shows its two costliest pieces of evidence, costliest first', () => {
  const f = factory()
  for (const [pr, lost] of [[1, 2], [2, 9], [3, 5]]) {
    f.merged(FIRST, pr)
    f.scored(FIRST, pr, [instance('demo-db-stale', lost)])
  }
  const [candidate] = f.summary().candidates
  assert.equal(candidate.toolCallsLost, 16)
  assert.equal(candidate.fixHint, 'fix demo-db-stale 9')
  assert.equal(candidate.twoPlus, false)
  assert.deepEqual(f.report().split('\n').filter((text) => text.startsWith('    "')), [
    '    "demo-db-stale cost 9" (owner/app 001-first PR 2)',
    '    "demo-db-stale cost 5" (owner/app 001-first PR 3)',
  ])
})

test('a candidate\'s fix goes where most PRs put it, and a tie goes to factory, then host', () => {
  const f = factory()
  const places = { tied: ['repo', 'host', 'factory'], 'host-tied': ['repo', 'host'], 'mostly-repo': ['factory', 'repo', 'repo'] } as const
  for (const pr of [1, 2, 3]) {
    f.merged(FIRST, pr)
    f.scored(FIRST, pr, Object.entries(places).flatMap(([id, where]) => (where[pr - 1] ? [instance(id, 1, { fixLocation: where[pr - 1] })] : [])))
  }
  assert.deepEqual(Object.fromEntries(f.summary().candidates.map(({ id, fixLocation }) => [id, fixLocation])), { tied: 'factory', 'host-tied': 'host', 'mostly-repo': 'repo' })
})

test('with no candidates the digest says none', () => {
  const f = factory()
  f.merged(FIRST, 1)
  f.scored(FIRST, 1, [instance('zsh-unquoted-glob', 1)])
  assert.match(f.report(), /\nCandidate signatures to promote by PR .*\n {2}none$/)
})

test('a PR first started outside the window is counted nowhere', () => {
  const f = graded()
  f.merged(SECOND, 9, '2026-11-30')
  f.scored(SECOND, 9, [instance('too-old', 50), instance('zsh-unquoted-glob', 50)])
  assert.deepEqual(f.summary(), graded().summary())
  assert.match(f.report({ days: '31' }), /too-old/)
})

test('a PR graded twice at one version counts once, by its first line', () => {
  const f = graded()
  f.scored(SECOND, 1, [instance('demo-db-stale', 50)], { repo: 'Owner/App' })
  assert.deepEqual(f.summary(), graded().summary())
})

test('a PR started again after it was graded still counts as a finished one', () => {
  const f = graded()
  f.event('pr started', '2026-12-12T10:00:00.000Z', FIRST, 1)
  assert.match(f.report(), /Scored 2 of 3 finished PRs/)
})

test('the window is that many UTC days, ending today', () => {
  assert.deepEqual(digestOptions({}, NOW), { window: { since: '2026-12-01', until: '2026-12-30' }, version: '1' })
  assert.deepEqual(digestOptions({ days: '1' }, NOW).window, { since: '2026-12-30', until: '2026-12-30' })
  assert.deepEqual(digestOptions({ days: '99999999999' }, NOW).window, { since: '1970-01-01', until: '2026-12-30' })
  for (const days of ['0', '-1', '1.5', 'ten', '']) assert.throws(() => digestOptions({ days }, NOW), /--days must be a whole number of at least 1/)
})

// Runs the real command against a home of its own, never this machine's history.
function cli(home: string, ...args: string[]) {
  const bin = path.resolve(import.meta.dirname, '..', 'bin', 'factory.ts')
  return spawnSync('node', [bin, 'digest', ...args], { encoding: 'utf8', timeout: 30_000, env: { ...process.env, FACTORY_HOME: home, XDG_STATE_HOME: home } })
}

test('factory digest reports on the factory home it is given, and changes nothing there', () => {
  const f = factory()
  const today = new Date().toISOString().slice(0, 10)
  f.merged(FIRST, 1, today)
  f.scored(FIRST, 1, [instance('demo-db-stale', 4)])
  const before = fs.readdirSync(f.home, { recursive: true })
  const run = cli(f.home, '--days', '30')
  assert.equal(run.status, 0, run.stderr)
  assert.match(run.stdout, /^factory digest: PRs first started \d{4}-\d\d-\d\d to \d{4}-\d\d-\d\d \(UTC\), scorer env_friction version 1\n/)
  assert.deepEqual(run.stdout.split('\n').filter((text) => /^\S/.test(text)).slice(1).map((text) => text.replace(/ \(n = .*/, '')), ['Summary', 'Incidents', 'Known friction', 'Candidate signatures to promote by PR'])
  assert.match(run.stdout, /"demo-db-stale cost 4" \(owner\/app 001-first PR 1\)/)
  assert.deepEqual(fs.readdirSync(f.home, { recursive: true }), before)
})

test('factory digest reads the version it is asked for', () => {
  const run = cli(factory().home, '--version', '1-rc1')
  assert.equal(run.status, 0, run.stderr)
  assert.match(run.stdout, /^factory digest: .*, scorer env_friction version 1-rc1\n/)
})

test('factory digest refuses a bad flag by name', () => {
  for (const [flag, value] of [['--days', '0'], ['--version', 'Bad/Version']]) {
    const run = cli(factory().home, flag, value)
    assert.deepEqual([run.status, run.stdout], [1, ''])
    assert.match(run.stderr, new RegExp(`^${flag} must be `))
  }
})
