import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { gatherRecords, headline, publishWindow, renderReport, reportWindow, summarize, traceFolderFor } from '../lib/metrics.ts'
import type { Window } from '../lib/metrics.ts'
import { readSignatures } from '../lib/signatures.ts'

const SIGNATURES_FILE = path.join(import.meta.dirname, '..', 'known-signatures.json')
const SIGNATURES = readSignatures(SIGNATURES_FILE)
const GLOB_ERROR = 'zsh: no matches found: --include=*.ts'
const DECEMBER: Window = { since: '2026-12-01', until: '2026-12-31' }
const DESIGN = '001-first'

const line = (value: unknown) => `${JSON.stringify(value)}\n`

// Stream-json as Claude Code writes it: the call on an assistant line, its output on a later user line.
let calls = 0
function toolCall(name: string, input: object, content: unknown): string {
  const id = `toolu_${++calls}`
  return (
    line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] }, session_id: 's' }) +
    line({ type: 'system', subtype: 'status', session_id: 's' }) +
    line({ type: 'user', message: { role: 'user', content: [{ tool_use_id: id, type: 'tool_result', content, is_error: false }] }, session_id: 's' })
  )
}
const bash = (command: string, content: unknown) => toolCall('Bash', { command }, content)
const result = (extra: object = {}) => line({ duration_api_ms: 1, type: 'result', subtype: 'success', duration_ms: 60_000, num_turns: 10, total_cost_usd: 1, ...extra })
const dispositions = (...actions: string[]) => result({ structured_output: { summary: '', dispositions: actions.map((action, index) => ({ id: String(index), action, reason: '' })) } })

// A factory home on disk, holding what a real one would.
function factory() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-metrics-'))
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-state-'))
  const eventLog = path.join(home, 'events.jsonl')
  const outsideLog = path.join(state, 'outside-voice', 'runs.jsonl')
  const worktreesDir = path.join(home, 'worktrees')
  const traceFolder = traceFolderFor({ home, watchText: null, homeDir: '/none', repoIdOf: () => '' })
  const event = (type: string, at: string, pr?: number, design = DESIGN, repo = 'owner/app') =>
    fs.appendFileSync(eventLog, line({ id: 'e', runId: 'r', repo, design, ...(pr && { pr }), at, type }))
  return {
    home,
    state,
    eventLog,
    event,
    started: (pr: number, at = '2026-12-10T12:00:00.000Z', design = DESIGN) => event('pr started', at, pr, design),
    merged: (pr: number, design = DESIGN) => event('pr merged', '2026-12-11T12:00:00.000Z', pr, design),
    trace(file: string, text: string, design = DESIGN) {
      const folder = traceFolder('owner/app', design)
      fs.mkdirSync(folder, { recursive: true })
      fs.appendFileSync(path.join(folder, file), text)
    },
    outside(text: string) {
      fs.mkdirSync(path.dirname(outsideLog), { recursive: true })
      fs.appendFileSync(outsideLog, text)
    },
    outsideRow: (pr: number, seconds: number, ok = true) => line({ at: '2026-12-10T12:30:00Z', dir: path.join(worktreesDir, 'owner__app', `factory__${DESIGN}__pr-${pr}`), seconds, ok, error: '' }),
    gather: () => gatherRecords({ eventLog, traceFolder, outsideLog, worktreesDir, signatures: SIGNATURES }),
    summary(window = DECEMBER) {
      const { records, designEvents } = this.gather()
      return summarize(records, designEvents, SIGNATURES, window)
    },
    report(window = DECEMBER) {
      return renderReport(this.summary(window), window)
    },
  }
}

type Summary = ReturnType<typeof summarize>
const incident = (summary: Summary, name: string) => {
  const { prs, designs } = summary.incidents.find((found) => found.name === name)!
  return { prs, designs }
}
const friction = (summary: Summary, id: string) => {
  const { prs, designs } = summary.signatures.find((found) => found.id === id)!
  return { prs, designs }
}
const hits = (summary: Summary) => summary.signatures.filter(({ prs }) => prs > 0).map(({ id }) => id)
const NOTHING = { n: 0, median: null, p90: null }

test('a crash loop counts its PR once per incident, however often it repeated', () => {
  const f = factory()
  for (const hour of ['10', '11', '12']) f.started(1, `2026-12-10T${hour}:00:00.000Z`)
  f.outside(f.outsideRow(1, 5, false) + f.outsideRow(1, 5, false))
  const summary = f.summary()
  assert.deepEqual(incident(summary, 'PR started more than once'), { prs: 1, designs: 1 })
  assert.deepEqual(incident(summary, 'outside-model call failed'), { prs: 1, designs: 1 })
})

test('friction counts only from the output of a shell command, once per PR', () => {
  const f = factory()
  f.started(1)
  f.trace('implement-pr-1.jsonl', line({ type: 'assistant', message: { content: [{ type: 'text', text: GLOB_ERROR }] } }) + bash('ls', 'fine') + result())
  f.trace('implement-pr-1.prompt.md', GLOB_ERROR)
  assert.deepEqual(hits(f.summary()), [])

  for (const [pr, content] of [[2, GLOB_ERROR], [3, [{ type: 'text', text: 'searching' }, { type: 'text', text: GLOB_ERROR }]]] as const) {
    f.started(pr)
    f.trace(`implement-pr-${pr}.jsonl`, bash('grep -r x --include=*.ts', content) + bash('grep -r y --include=*.ts', content) + result())
  }
  assert.deepEqual(friction(f.summary(), 'zsh-unquoted-glob'), { prs: 2, designs: 1 })
})

test('friction in a gate fix or a review round counts too', () => {
  const f = factory()
  f.started(1)
  f.trace('gate-pr-1-round-1-fix.jsonl', bash('grep', GLOB_ERROR))
  f.trace('review-pr-1-round-2.jsonl', bash('timeout 5 x', 'zsh: command not found: timeout'))
  assert.deepEqual(hits(f.summary()), ['zsh-unquoted-glob', 'gnu-timeout-missing'])
})

test('reading the documents that quote the patterns is not hitting them', () => {
  const f = factory()
  f.started(1)
  const all = SIGNATURES.map(({ pattern }) => pattern.source).join('\n')
  // The text really would match, so only where it came from keeps it out.
  assert.ok(SIGNATURES.every(({ pattern }) => pattern.test(all)))
  const plan = 'factory/ready/002-run-metrics/ImplementationPlan.md'
  f.trace('implement-pr-1.jsonl', [
    toolCall('Read', { file_path: `/w/${plan}` }, all),
    toolCall('Grep', { pattern: 'x' }, all),
    bash('cat known-signatures.json', all),
    bash(`sed -n 1,80p ${plan}`, all),
    bash('cat factory/done/002-run-metrics/Design.md', all),
    bash('cat docs/run-scoring-roadmap.md', all),
    line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_unknown', content: all }] } }),
  ].join(''))
  assert.deepEqual(hits(f.summary()), [])
})

test('a PR belongs to the window its first start falls in', () => {
  const f = factory()
  f.started(1, '2026-12-03T23:59:59.999Z')
  f.started(2, '2026-12-01T23:59:59Z')
  f.started(2, '2026-12-02T10:00:00.000Z')
  f.event('pr needs attention', '2026-12-02T11:00:00.000Z', 2)
  const summary = f.summary({ since: '2026-12-02', until: '2026-12-03' })
  assert.equal(summary.counts.prs, 1)
  assert.deepEqual(incident(summary, 'PR needs attention'), { prs: 0, designs: 0 })
  assert.equal(f.summary({ since: '2026-12-01', until: '2026-12-01' }).counts.prs, 1)
})

test("traces are found under the watched clone's folder name, and under the GitHub name otherwise", () => {
  const watchText = JSON.stringify({ repos: [{ path: '~/factory/repo', base: 'main' }, { path: '/gone/clone', base: 'main' }] })
  const repoIdOf = (clone: string) => {
    if (clone !== '/home/me/factory/repo') throw new Error('not a git repository')
    return 'Playola-Radio/Factory'
  }
  const folder = traceFolderFor({ home: '/f', watchText, homeDir: '/home/me', repoIdOf })
  assert.equal(folder('playola-radio/factory', DESIGN), '/f/runs/repo-001-first-build/traces')
  assert.equal(folder('owner/gone', DESIGN), '/f/runs/gone-001-first-build/traces')
  assert.equal(folder('owner/app', DESIGN), '/f/runs/app-001-first-build/traces')
  const unwatched = traceFolderFor({ home: '/f', watchText: null, homeDir: '/home/me', repoIdOf })
  assert.equal(unwatched('playola-radio/factory', DESIGN), '/f/runs/factory-001-first-build/traces')
})

test('traces two repos share count for neither, and other designs still count', () => {
  const f = factory()
  f.started(1)
  f.event('pr started', '2026-12-10T12:00:00.000Z', 1, DESIGN, 'fork/app')
  f.trace('implement-pr-1.jsonl', bash('grep', GLOB_ERROR) + result())
  f.trace('gate-pr-1-round-1-excess.last-message.json', '{}')
  for (const pr of [1, 2]) {
    f.started(pr, '2026-12-10T12:00:00.000Z', '002-second')
    f.trace(`implement-pr-${pr}.jsonl`, result(), '002-second')
  }
  const summary = f.summary()
  assert.equal(summary.counts.prs, 4)
  assert.deepEqual(summary.verdicts.map(({ design, pr }) => [design, pr]), [['002-second', 1], ['002-second', 2]])
  assert.equal(summary.efficiency.usd.n, 2)
  assert.equal(summary.efficiency.gateRounds.n, 0)
  assert.deepEqual(hits(summary), [])
})

test('cost is the total over every PR divided by the merged ones', () => {
  const f = factory()
  for (const [pr, duration_ms, total_cost_usd] of [[1, 600_000, 3], [2, 1_800_000, 5]]) {
    f.started(pr)
    f.merged(pr)
    f.trace(`implement-pr-${pr}.jsonl`, result({ duration_ms, total_cost_usd }))
  }
  f.event('build refused for space', '2026-12-10T12:00:00.000Z')
  f.event('build refused for space', '2026-12-10T13:00:00.000Z')
  const report = f.report()
  assert.match(report, /Claude agent-hours +0\.33 /)
  assert.match(report, /Dollars +\$4\.00 +API-equivalent \(flat-rate plans; a measure of plan use, not money spent\)/)
  assert.match(report, /Merged PRs per \$1,000 +250 /)
  assert.deepEqual(incident(f.summary(), 'disk refusal'), { prs: 0, designs: 1 })

  // Work that never merged still counts against what did.
  f.started(3)
  f.trace('implement-pr-3.jsonl', result({ duration_ms: 0, total_cost_usd: 8 }))
  assert.equal(f.summary().perMerged.usd, 8)
})

test('a known signature nobody hit is still listed, with its fix', () => {
  const report = factory().report()
  for (const { id, fixLocation, fix } of SIGNATURES) {
    const row = report.split('\n').find((text) => text.trim().startsWith(id))!
    assert.match(row, new RegExp(`${id} +0 +0 +${fixLocation} `))
    assert.ok(row.endsWith(fix))
  }
})

test('the report gives the share of clean runs and why each other one was not clean', () => {
  const f = factory()
  f.started(1, '2026-12-10T10:00:00.000Z')
  f.trace('implement-pr-1.jsonl', bash('ls', 'fine') + result())
  f.event('build refused for space', '2026-12-10T10:00:00.000Z')
  f.started(2, '2026-12-11T10:00:00.000Z')
  f.trace('implement-pr-2.jsonl', bash('grep', GLOB_ERROR) + result())
  f.started(3, '2026-12-12T10:00:00.000Z')
  f.started(3, '2026-12-12T11:00:00.000Z')
  f.trace('implement-pr-3.jsonl', result())
  f.started(4, '2026-12-13T10:00:00.000Z')
  const lines = f.report().split('\n')
  const at = lines.indexOf('  Clean runs: 1 of 3 (33%)')
  assert.notEqual(at, -1)
  assert.deepEqual(lines.slice(at + 1, at + 4), [
    '  owner/app 001-first PR 3: PR started more than once',
    '  owner/app 001-first PR 2: zsh-unquoted-glob',
    '',
  ])
})

test('gate rounds are the rounds an outside pass answered in', () => {
  const f = factory()
  for (const pr of [1, 2, 3]) f.started(pr)
  f.trace('gate-pr-1-round-1-break-it.last-message.json', '{}')
  f.trace('gate-pr-1-round-1-excess.last-message.json', '{}')
  for (const round of [1, 2, 3]) f.trace(`gate-pr-2-round-${round}-break-it.last-message.json`, '{}')
  for (const round of [1, 2]) f.trace(`gate-pr-2-round-${round}-fix.jsonl`, dispositions('fixed'))
  f.trace('gate-pr-3-round-1-break-it.jsonl', '')
  f.trace('gate-pr-3-round-1-break-it.prompt.md', 'prompt')
  assert.deepEqual(f.gather().records.map(({ pr, gateRounds }) => [pr, gateRounds]), [[1, 1], [2, 3], [3, 0]])
  assert.equal(f.summary().efficiency.gateRounds.n, 2)
})

test("PR 1 never takes PR 10's traces", () => {
  const f = factory()
  for (const pr of [1, 10]) {
    f.started(pr)
    f.trace(`implement-pr-${pr}.jsonl`, result({ num_turns: pr }))
    f.trace(`gate-pr-${pr}-round-${pr}-excess.last-message.json`, '{}')
  }
  assert.deepEqual(f.gather().records.map(({ claude, claudeResults, gateRounds }) => [claude.turns, claudeResults, gateRounds]), [[1, 1, 1], [10, 1, 10]])
})

test('retries of a step add up, and the fixer\'s answers are counted', () => {
  const f = factory()
  f.started(1)
  f.trace('implement-pr-1.jsonl', result() + result({ total_cost_usd: 2 }))
  f.trace('gate-pr-1-round-1-fix.jsonl', dispositions('fixed', 'fixed', 'declined'))
  const [record] = f.gather().records
  assert.deepEqual(record.claude, { ms: 180_000, turns: 30, usd: 4 })
  assert.deepEqual([record.fixed, record.declined], [2, 1])
})

test('the median and p90 are values some PR really had', () => {
  const f = factory()
  for (const [index, turns] of [10, 3, 1, 4, 2].entries()) {
    f.started(index + 1)
    f.trace(`implement-pr-${index + 1}.jsonl`, result({ num_turns: turns }))
  }
  assert.deepEqual(f.summary().efficiency.claudeTurns, { n: 5, median: 3, p90: 10 })
})

test('missing history is left out of a figure, but a real zero counts', () => {
  const f = factory()
  f.started(1)
  f.trace('gate-pr-1-round-1-excess.last-message.json', '{}')
  f.trace('gate-pr-1-round-1-fix.jsonl', dispositions('fixed'))
  f.started(1, '2026-12-10T12:00:00.000Z', '002-no-traces')
  const { counts, efficiency } = f.summary()
  assert.equal(counts.prs, 2)
  assert.equal(efficiency.claudeMinutes.n, 1)
  assert.deepEqual(efficiency.declined, { n: 1, median: 0, p90: 0 })
  assert.deepEqual(efficiency.outsideCalls, NOTHING)
})

// The four rows of the cost section, without the notes beside them.
const costs = (report: string) => [...report.matchAll(/^ {2}(?:Claude agent-hours|Outside-model agent-hours|Dollars|Merged PRs per \$1,000) +(\S+) +(?:from|API)/gm)].map((match) => match[1])

test('an empty window prints a dash for everything it cannot work out', () => {
  const f = factory()
  const report = f.report()
  assert.deepEqual(costs(report), ['—', '—', '—', '—'])
  assert.match(report, /Clean runs: 0 of 0 \(—\)/)
  assert.doesNotMatch(report, /NaN|Infinity|null|undefined/)
  for (const figure of Object.values(f.summary().efficiency)) assert.deepEqual(figure, NOTHING)
  assert.match(report, /Claude minutes +— +— +0/)
})

test('a PR that has not merged has figures of its own but no cost per merged PR', () => {
  const f = factory()
  f.started(1)
  f.trace('implement-pr-1.jsonl', result())
  f.trace('gate-pr-1-round-1-excess.last-message.json', '{}')
  f.outside(`not json\n${f.outsideRow(1, 90)}`)
  const report = f.report()
  assert.deepEqual(costs(report), ['—', '—', '—', '—'])
  assert.doesNotMatch(report, /NaN|Infinity|null|undefined/)
  const { efficiency } = f.summary()
  assert.deepEqual(efficiency.claudeMinutes, { n: 1, median: 1, p90: 1 })
  assert.deepEqual(efficiency.outsideMinutes, { n: 1, median: 1.5, p90: 1.5 })
  assert.deepEqual(efficiency.gateRounds, { n: 1, median: 1, p90: 1 })
})

test('a rejected push counts its PR, or its design when the event names no PR', () => {
  const f = factory()
  f.event('git push failed', '2026-12-10T12:00:00.000Z')
  f.event('git push failed', '2026-12-10T13:00:00.000Z')
  assert.deepEqual(incident(f.summary(), 'push rejected'), { prs: 0, designs: 1 })
  f.started(1)
  f.event('git push failed', '2026-12-10T14:00:00.000Z', 1)
  assert.deepEqual(incident(f.summary(), 'push rejected'), { prs: 1, designs: 1 })
})

test('a cost with no data behind it is a dash even when PRs merged', () => {
  const noOutside = factory()
  noOutside.started(1)
  noOutside.merged(1)
  noOutside.trace('implement-pr-1.jsonl', result({ duration_ms: 3_600_000, total_cost_usd: 2 }))
  assert.deepEqual(costs(noOutside.report()), ['1.00', '—', '$2.00', '500'])

  const noClaude = factory()
  noClaude.started(1)
  noClaude.merged(1)
  noClaude.outside(noClaude.outsideRow(1, 1800))
  assert.deepEqual(costs(noClaude.report()), ['—', '0.50', '—', '—'])
})

test('lines that are not JSON are skipped in every file', () => {
  const f = factory()
  f.started(1)
  fs.appendFileSync(f.eventLog, 'half a li\nnull\n')
  f.started(2)
  f.trace('implement-pr-1.jsonl', `{"type":"result", broken\n${result()}`)
  assert.deepEqual(f.gather().records.map(({ claudeResults }) => claudeResults), [1, 0])
})

test('a date that is malformed, not real, or out of order is refused', () => {
  const today = new Date('2026-12-24T23:30:00.000Z')
  assert.throws(() => reportWindow({ until: '2026-02-30' }, today), /--until 2026-02-30 is not a real date/)
  assert.throws(() => reportWindow({ since: '12/01/2026' }, today), /--since 12\/01\/2026 is not a real date/)
  assert.throws(() => reportWindow({ since: '2026-12-03', until: '2026-12-02' }, today), /--since 2026-12-03 is after --until \(2026-12-02\)/)
  assert.deepEqual(reportWindow({}, today), { since: '2026-11-25', until: '2026-12-24' })
})

test('the published week is the 7 days ending yesterday', () => {
  assert.deepEqual(publishWindow(new Date('2026-12-28T14:00:00.000Z')), { since: '2026-12-21', until: '2026-12-27' })
  assert.deepEqual(publishWindow(new Date('2027-01-01T00:00:00.000Z')), { since: '2026-12-25', until: '2026-12-31' })
})

test('the headline names the three signatures that hit the most PRs, ties by id', () => {
  const errors = { glob: GLOB_ERROR, playwright: 'playwright-cli not found', socket: 'Error: listen EINVAL', timeout: 'command not found: timeout' }
  const f = factory()
  for (const [index, found] of [[errors.glob, errors.timeout, errors.socket, errors.playwright], [errors.glob, errors.timeout], []].entries()) {
    f.started(index + 1)
    f.merged(index + 1)
    f.trace(`implement-pr-${index + 1}.jsonl`, found.map((error) => bash('x', error)).join('') + result())
  }
  assert.equal(
    headline(f.summary(), DECEMBER),
    '**2026-12-01 to 2026-12-31:** clean runs 1 of 3 (33%) · 3 PRs merged · top friction: gnu-timeout-missing (2 PRs), zsh-unquoted-glob (2), long-tmpdir-socket (1)',
  )
})

test('the headline leaves out signatures nobody hit', () => {
  const f = factory()
  f.started(1)
  f.trace('implement-pr-1.jsonl', bash('grep', GLOB_ERROR) + result())
  assert.match(headline(f.summary(), DECEMBER), / · top friction: zsh-unquoted-glob \(1 PR\)$/)
})

test('the headline of a week with no PRs says so', () => {
  assert.equal(headline(factory().summary(), DECEMBER), '**2026-12-01 to 2026-12-31:** clean runs 0 of 0 (—) · 0 PRs merged · top friction: none')
})

// Runs the real command against a home of its own, never this machine's history.
function cli(f: { home: string; state: string }, ...args: string[]) {
  const bin = path.resolve(import.meta.dirname, '..', 'bin', 'factory.ts')
  return spawnSync('node', [bin, 'metrics', ...args], { encoding: 'utf8', timeout: 30_000, env: { ...process.env, FACTORY_HOME: f.home, XDG_STATE_HOME: f.state } })
}

test('factory metrics refuses a bad date by name', () => {
  const run = cli(factory(), '--since', '2026-13-01')
  assert.equal(run.status, 1)
  assert.match(run.stderr, /--since 2026-13-01 is not a real date/)
  assert.equal(run.stdout, '')
})

test('factory metrics fills in the end of the window it was not given', () => {
  const f = factory()
  assert.match(cli(f, '--until', '2026-01-31').stdout, /^factory metrics: PRs first started 2026-01-02 to 2026-01-31 /)
  const days = [new Date().toISOString().slice(0, 10)]
  const { stdout } = cli(f, '--since', '2026-12-20')
  days.push(new Date().toISOString().slice(0, 10))
  assert.ok(days.some((day) => stdout.startsWith(`factory metrics: PRs first started 2026-12-20 to ${day} `)), stdout)
})

test('factory metrics reports on the factory home it is given', () => {
  const f = factory()
  f.started(1)
  f.merged(1)
  f.trace('implement-pr-1.jsonl', bash('grep', GLOB_ERROR) + result())
  f.outside(f.outsideRow(1, 60))
  const run = cli(f, '--since', '2026-12-01', '--until', '2026-12-31')
  assert.equal(run.status, 0, run.stderr)
  assert.deepEqual(run.stdout.split('\n').filter((text) => /^\S/.test(text)), [
    'factory metrics: PRs first started 2026-12-01 to 2026-12-31 (UTC)',
    'Totals (n = 1 PR)',
    'Clean runs (n = 1 PR with Claude traces)',
    'Cost per merged PR (n = 1 PR, 1 merged; the cost of unmerged PRs is included)',
    'Efficiency per PR (n = 1 PR; each figure counts only the PRs that have it)',
    'Incidents (n = 1 PR; disk refusal and design abandoned name no PR, so they count designs only)',
    'Known friction (n = 1 PR, 1 with Claude traces)',
  ])
  assert.match(run.stdout, /owner\/app 001-first PR 1: zsh-unquoted-glob/)
  assert.match(run.stdout, /Outside-model calls +1 /)
})
