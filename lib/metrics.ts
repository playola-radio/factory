import fs from 'node:fs'
import path from 'node:path'

import type { Signature } from './signatures.ts'
import { runTracesDir, sharedTraceDirs } from './sync.ts'
import { loadWatchConfig } from './watch.ts'

// What `factory metrics` reports: gathered from the files the factory already keeps, then summed up and printed. It
// writes nothing. The design is 002-run-metrics.

// UTC days, both inclusive.
export interface Window {
  since: string
  until: string
}

// One PR of a design: (repo, design, place in the plan), whatever run built it.
export interface PrRecord {
  repo: string
  design: string
  pr: number
  // When its first `pr started` was recorded; null when its log holds none.
  firstStartedAt: string | null
  starts: number
  merged: boolean
  incidents: Set<string>
  claude: { ms: number; turns: number; usd: number }
  // Result lines read from its Claude traces; 0 leaves it out of the Claude figures and the verdicts.
  claudeResults: number
  outside: { ms: number; calls: number; failed: number }
  gateRounds: number
  fixed: number
  declined: number
  signatures: Set<string>
}

export interface DesignEvent {
  repo: string
  design: string
  type: string
  at: string
}

export interface Sources {
  // The path of events.jsonl; a missing file counts as empty.
  eventLog: string
  traceFolder: (repo: string, design: string) => string
  // The path of outside-voice's runs.jsonl; a missing file counts as empty.
  outsideLog: string
  worktreesDir: string
  signatures: Signature[]
}

type Json = Record<string, unknown>

export const DAY_MS = 24 * 60 * 60 * 1000
const DEFAULT_DAYS = 30
const PUBLISHED_DAYS = 7
const HEADLINE_SIGNATURES = 3

const DISK_REFUSAL = 'disk refusal'
const ABANDONED = 'design abandoned'
const PUSH_REJECTED = 'push rejected'
const RESTARTED = 'PR started more than once'
const OUTSIDE_FAILED = 'outside-model call failed'

// What an event about one PR is called in the report.
const PR_INCIDENTS: Record<string, string> = {
  'git push failed': PUSH_REJECTED,
  'gate did not run': 'gate did not run',
  'gate stopped at round limit': 'gate stopped at round limit',
  'gate fix failed': 'gate fix failed',
  'pr needs attention': 'PR needs attention',
}
// What an event that names no PR is called.
const DESIGN_INCIDENTS: Record<string, string> = {
  'build refused for space': DISK_REFUSAL,
  'design abandoned': ABANDONED,
  'git push failed': PUSH_REJECTED,
}
const INCIDENTS = [DISK_REFUSAL, ABANDONED, ...Object.values(PR_INCIDENTS), RESTARTED, OUTSIDE_FAILED]

// Commands that show the design, the plan or the signature list, which quote every pattern without hitting any.
const QUOTES_PATTERNS = ['factory/ready/', 'factory/done/', 'known-signatures.json', 'docs/run-scoring-roadmap.md']

export const dayOf = (time: number) => new Date(time).toISOString().slice(0, 10)

function checkedDay(flag: string, day: string): string {
  const time = /^\d{4}-\d{2}-\d{2}$/.test(day) ? Date.parse(`${day}T00:00:00.000Z`) : NaN
  // Date.parse rolls 30 February over into March, so the day must also read back the same.
  if (Number.isNaN(time) || dayOf(time) !== day) throw new Error(`${flag} ${day} is not a real date; write it as YYYY-MM-DD.`)
  return day
}

export function reportWindow(given: { since?: string; until?: string }, today: Date): Window {
  const until = given.until === undefined ? dayOf(today.getTime()) : checkedDay('--until', given.until)
  const since = given.since === undefined ? dayOf(Date.parse(until) - (DEFAULT_DAYS - 1) * DAY_MS) : checkedDay('--since', given.since)
  if (since > until) throw new Error(`--since ${since} is after ${given.until === undefined ? 'today' : '--until'} (${until}).`)
  return { since, until }
}

// The week a publish reports on: the 7 UTC days ending the day before.
export function publishWindow(today: Date): Window {
  return { since: dayOf(today.getTime() - PUBLISHED_DAYS * DAY_MS), until: dayOf(today.getTime() - DAY_MS) }
}

// Where a design's Claude traces are. They sit under the clone's folder name, which watch.json gives; a repo it does not
// name (or whose clone cannot be read) falls back to its GitHub name.
export function traceFolderFor({ home, watchText, homeDir, repoIdOf }: { home: string; watchText: string | null; homeDir: string; repoIdOf: (repoPath: string) => string }): Sources['traceFolder'] {
  const clones = new Map<string, string>()
  const watched = watchText === null ? [] : loadWatchConfig(watchText, () => true, homeDir).repos
  for (const { path: clone } of watched) {
    try {
      clones.set(repoIdOf(clone).toLowerCase(), clone)
    } catch {
      // A clone that is gone or has no origin: its repo falls back like one that is not watched.
    }
  }
  return (repo, design) => runTracesDir(home, clones.get(repo.toLowerCase()) ?? repo, design)
}

function readLines(file: string): string[] {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n') : []
}

export function parseObject(line: string): Json | null {
  try {
    const parsed = JSON.parse(line)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

const numberOr0 = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : 0)

function outputText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('\n')
}

function readTrace(file: string, record: PrRecord, signatures: Signature[], isGateFix: boolean) {
  // The `Bash` calls whose output is the agent's own, by tool_use id.
  const ownCommands = new Set<unknown>()
  for (const line of readLines(file)) {
    if (!line.includes('"type":"result"') && !line.includes('"tool_use"') && !line.includes('"tool_result"')) continue
    const entry = parseObject(line)
    if (!entry) continue
    if (entry.type === 'result') {
      record.claudeResults += 1
      record.claude.ms += numberOr0(entry.duration_ms)
      record.claude.turns += numberOr0(entry.num_turns)
      record.claude.usd += numberOr0(entry.total_cost_usd)
      const dispositions = isGateFix ? (entry.structured_output as Json | null | undefined)?.dispositions : undefined
      for (const disposition of Array.isArray(dispositions) ? dispositions : []) {
        if (disposition?.action === 'fixed') record.fixed += 1
        if (disposition?.action === 'declined') record.declined += 1
      }
      continue
    }
    const content = (entry.message as Json | null | undefined)?.content
    for (const block of Array.isArray(content) ? content : []) {
      if (block?.type === 'tool_use' && block.name === 'Bash') {
        const command = String(block.input?.command ?? '')
        if (!QUOTES_PATTERNS.some((name) => command.includes(name))) ownCommands.add(block.id)
      } else if (block?.type === 'tool_result' && ownCommands.has(block.tool_use_id)) {
        const text = outputText(block.content)
        for (const { id, pattern } of signatures) if (!record.signatures.has(id) && pattern.test(text)) record.signatures.add(id)
      }
    }
  }
}

function readTraces(folder: string, files: string[], record: PrRecord, signatures: Signature[]) {
  const n = record.pr
  const gateFix = new RegExp(`^gate-pr-${n}-round-\\d+-fix\\.jsonl$`)
  const review = new RegExp(`^review-pr-${n}-round-\\d+\\.jsonl$`)
  // An outside pass writes its last message only when it answered, so a round counts even when it was clean.
  const answered = new RegExp(`^gate-pr-${n}-round-(\\d+)-.+\\.last-message\\.json$`)
  for (const file of files) {
    const round = file.match(answered)
    if (round) record.gateRounds = Math.max(record.gateRounds, Number(round[1]))
    const isGateFix = gateFix.test(file)
    if (isGateFix || file === `implement-pr-${n}.jsonl` || review.test(file)) readTrace(path.join(folder, file), record, signatures, isGateFix)
  }
}

export function gatherRecords({ eventLog, traceFolder, outsideLog, worktreesDir, signatures }: Sources): { records: PrRecord[]; designEvents: DesignEvent[] } {
  // Keyed by the PR's worktree, which is also how outside-voice's log names it.
  const records = new Map<string, PrRecord>()
  const designEvents: DesignEvent[] = []
  for (const line of readLines(eventLog)) {
    const event = parseObject(line)
    if (!event) continue
    const { repo, design, type, at, pr } = event
    if (typeof repo !== 'string' || typeof design !== 'string' || typeof type !== 'string' || typeof at !== 'string') continue
    if (typeof pr !== 'number') {
      if (Object.hasOwn(DESIGN_INCIDENTS, type)) designEvents.push({ repo, design, type, at })
      continue
    }
    const worktree = path.join(worktreesDir, repo.replaceAll('/', '__'), `factory__${design}__pr-${pr}`)
    let record = records.get(worktree)
    if (!record) {
      record = {
        repo, design, pr, firstStartedAt: null, starts: 0, merged: false, incidents: new Set(),
        claude: { ms: 0, turns: 0, usd: 0 }, claudeResults: 0, outside: { ms: 0, calls: 0, failed: 0 },
        gateRounds: 0, fixed: 0, declined: 0, signatures: new Set(),
      }
      records.set(worktree, record)
    }
    if (type === 'pr started') {
      record.firstStartedAt ??= at
      record.starts += 1
    }
    if (type === 'pr merged') record.merged = true
    if (Object.hasOwn(PR_INCIDENTS, type)) record.incidents.add(PR_INCIDENTS[type])
  }

  const folders = new Map<string, string>()
  const keyOf = ({ repo, design }: PrRecord) => `${repo.toLowerCase()}\n${design}`
  for (const record of records.values()) folders.set(keyOf(record), traceFolder(record.repo, record.design))
  // Two repos whose clones have the same folder name mix their traces, so neither one's figures can be known.
  const shared = sharedTraceDirs([...folders.values()])
  const listings = new Map<string, string[]>()
  for (const record of records.values()) {
    const folder = folders.get(keyOf(record))!
    if (shared.has(folder)) continue
    let files = listings.get(folder)
    if (!files) {
      files = fs.existsSync(folder) ? fs.readdirSync(folder) : []
      listings.set(folder, files)
    }
    readTraces(folder, files, record, signatures)
  }

  for (const line of readLines(outsideLog)) {
    const row = parseObject(line)
    const record = typeof row?.dir === 'string' ? records.get(row.dir) : undefined
    if (!row || !record) continue
    record.outside.ms += numberOr0(row.seconds) * 1000
    record.outside.calls += 1
    if (row.ok === false) record.outside.failed += 1
  }
  return { records: [...records.values()], designEvents }
}

export interface Spread {
  n: number
  median: number | null
  p90: number | null
}

export interface Summary {
  counts: { prs: number; designs: number; merged: number; withClaude: number; withOutside: number }
  incidents: { name: string; prs: number; designs: number }[]
  signatures: { id: string; prs: number; designs: number; fixLocation: string; fix: string }[]
  efficiency: Record<'claudeMinutes' | 'claudeTurns' | 'usd' | 'outsideMinutes' | 'outsideCalls' | 'gateRounds' | 'fixed' | 'declined', Spread>
  verdicts: { repo: string; design: string; pr: number; startedAt: string; reasons: string[] }[]
  clean: number
  perMerged: { claudeHours: number | null; outsideHours: number | null; usd: number | null; mergedPer1000Usd: number | null }
}

// Nearest-rank: the value at position ceil(percent of n) of the sorted list.
function spread(values: number[]): Spread {
  const sorted = [...values].sort((a, b) => a - b)
  const at = (percent: number) => sorted[Math.ceil((percent * sorted.length) / 100) - 1] ?? null
  return { n: sorted.length, median: at(50), p90: at(90) }
}

const minutes = (ms: number) => ms / 60_000
const hours = (ms: number) => ms / 3_600_000
const sum = (values: number[]) => values.reduce((total, value) => total + value, 0)
const designsOf = (items: { repo: string; design: string }[]) => new Set(items.map(({ repo, design }) => `${repo}\n${design}`)).size

function incidentsOf(record: PrRecord): Set<string> {
  return new Set([...record.incidents, ...(record.starts > 1 ? [RESTARTED] : []), ...(record.outside.failed > 0 ? [OUTSIDE_FAILED] : [])])
}

const inWindow = (at: string | null, { since, until }: Window) => at !== null && at.slice(0, 10) >= since && at.slice(0, 10) <= until

// A PR belongs to the window its first start falls in.
export const startedIn = ({ firstStartedAt }: PrRecord, window: Window) => inWindow(firstStartedAt, window)

export function summarize(records: PrRecord[], designEvents: DesignEvent[], signatures: Signature[], window: Window): Summary {
  const prs = records.filter((record) => startedIn(record, window))
  const events = designEvents.filter((event) => inWindow(event.at, window))
  const merged = prs.filter((record) => record.merged).length
  const withClaude = prs.filter((record) => record.claudeResults > 0)
  const withOutside = prs.filter((record) => record.outside.calls > 0)
  const withGate = prs.filter((record) => record.gateRounds > 0)

  const verdicts = withClaude.map((record) => {
    const own = incidentsOf(record)
    const reasons = [...INCIDENTS.filter((name) => own.has(name)), ...signatures.map(({ id }) => id).filter((id) => record.signatures.has(id))]
    return { repo: record.repo, design: record.design, pr: record.pr, startedAt: record.firstStartedAt!, reasons }
  })

  const perMerged = (total: number, counted: PrRecord[]) => (merged === 0 || counted.length === 0 ? null : total / merged)
  const usd = sum(withClaude.map((record) => record.claude.usd))
  const usdPerMerged = perMerged(usd, withClaude)
  return {
    counts: { prs: prs.length, designs: designsOf(prs), merged, withClaude: withClaude.length, withOutside: withOutside.length },
    incidents: INCIDENTS.map((name) => {
      const hit = prs.filter((record) => incidentsOf(record).has(name))
      return { name, prs: hit.length, designs: designsOf([...hit, ...events.filter((event) => DESIGN_INCIDENTS[event.type] === name)]) }
    }),
    signatures: signatures.map(({ id, fixLocation, fix }) => {
      const hit = prs.filter((record) => record.signatures.has(id))
      return { id, prs: hit.length, designs: designsOf(hit), fixLocation, fix }
    }),
    efficiency: {
      claudeMinutes: spread(withClaude.map((record) => minutes(record.claude.ms))),
      claudeTurns: spread(withClaude.map((record) => record.claude.turns)),
      usd: spread(withClaude.map((record) => record.claude.usd)),
      outsideMinutes: spread(withOutside.map((record) => minutes(record.outside.ms))),
      outsideCalls: spread(withOutside.map((record) => record.outside.calls)),
      gateRounds: spread(withGate.map((record) => record.gateRounds)),
      fixed: spread(withGate.map((record) => record.fixed)),
      declined: spread(withGate.map((record) => record.declined)),
    },
    verdicts,
    clean: verdicts.filter(({ reasons }) => reasons.length === 0).length,
    perMerged: {
      claudeHours: perMerged(hours(sum(withClaude.map((record) => record.claude.ms))), withClaude),
      outsideHours: perMerged(hours(sum(withOutside.map((record) => record.outside.ms))), withOutside),
      usd: usdPerMerged,
      mergedPer1000Usd: usdPerMerged === null || usd === 0 ? null : (merged * 1000) / usd,
    },
  }
}

const DOLLARS = 'API-equivalent (flat-rate plans; a measure of plan use, not money spent)'

export const counted = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`
const show = (value: number | null, digits = 0) => (value === null ? '—' : value.toFixed(digits))
const showUsd = (value: number | null) => (value === null ? '—' : `$${value.toFixed(2)}`)

function cleanRate({ clean, verdicts }: Summary): string {
  const percent = verdicts.length === 0 ? '—' : `${Math.round((100 * clean) / verdicts.length)}%`
  return `${clean} of ${verdicts.length} (${percent})`
}

// The one line that opens a published report.
export function headline(summary: Summary, window: Window): string {
  const top = summary.signatures
    .filter(({ prs }) => prs > 0)
    .sort((a, b) => b.prs - a.prs || (a.id < b.id ? -1 : 1))
    .slice(0, HEADLINE_SIGNATURES)
    .map(({ id, prs }, index) => `${id} (${index === 0 ? counted(prs, 'PR') : prs})`)
  return `**${window.since} to ${window.until}:** clean runs ${cleanRate(summary)} · ${counted(summary.counts.merged, 'PR')} merged · top friction: ${top.join(', ') || 'none'}`
}

// Lines up every column but the last, which may be long.
export function table(rows: string[][]): string[] {
  const widths = rows[0].map((_, column) => Math.max(...rows.map((row) => row[column].length)))
  return rows.map((row) => `  ${row.map((cell, column) => (column === row.length - 1 ? cell : cell.padEnd(widths[column]))).join('  ')}`.trimEnd())
}

export function incidentsSection({ counts, incidents }: Summary): string[] {
  return [
    `Incidents (n = ${counted(counts.prs, 'PR')}; ${DISK_REFUSAL} and ${ABANDONED} name no PR, so they count designs only)`,
    ...table([['', 'PRs', 'designs'], ...incidents.map(({ name, prs, designs }) => [name, String(prs), String(designs)])]),
  ]
}

export function renderReport(summary: Summary, window: Window): string {
  const { counts, efficiency, perMerged, verdicts } = summary
  const prs = counted(counts.prs, 'PR')
  const notClean = verdicts.filter(({ reasons }) => reasons.length > 0).sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))
  const row = (label: string, { n, median, p90 }: Spread, format: (value: number | null) => string, note = '') => [label, format(median), format(p90), String(n), note]
  const whole = (value: number | null) => show(value)
  const tenths = (value: number | null) => show(value, 1)
  const sections = [
    [
      `Totals (n = ${prs})`,
      ...table([['PRs', String(counts.prs)], ['Designs', String(counts.designs)], ['Merged PRs', String(counts.merged)]]),
    ],
    [
      `Clean runs (n = ${counted(counts.withClaude, 'PR')} with Claude traces)`,
      `  Clean runs: ${cleanRate(summary)}`,
      ...notClean.map(({ repo, design, pr, reasons }) => `  ${repo} ${design} PR ${pr}: ${reasons.join(', ')}`),
    ],
    [
      `Cost per merged PR (n = ${prs}, ${counts.merged} merged; the cost of unmerged PRs is included)`,
      ...table([
        ['Claude agent-hours', show(perMerged.claudeHours, 2), `from ${counted(counts.withClaude, 'PR')}`],
        ['Outside-model agent-hours', show(perMerged.outsideHours, 2), `from ${counted(counts.withOutside, 'PR')}`],
        ['Dollars', showUsd(perMerged.usd), DOLLARS],
        ['Merged PRs per $1,000', show(perMerged.mergedPer1000Usd, 1).replace(/\.0$/, ''), DOLLARS],
      ]),
    ],
    [
      `Efficiency per PR (n = ${prs}; each figure counts only the PRs that have it)`,
      ...table([
        ['', 'median', 'p90', 'n', ''],
        row('Claude minutes', efficiency.claudeMinutes, tenths),
        row('Claude turns', efficiency.claudeTurns, whole),
        row('Dollars', efficiency.usd, showUsd, DOLLARS),
        row('Outside-model minutes', efficiency.outsideMinutes, tenths),
        row('Outside-model calls', efficiency.outsideCalls, whole),
        row('Gate rounds', efficiency.gateRounds, whole),
        row('Gate findings fixed', efficiency.fixed, whole),
        row('Gate findings declined', efficiency.declined, whole),
      ]),
    ],
    incidentsSection(summary),
    [
      `Known friction (n = ${prs}, ${counts.withClaude} with Claude traces)`,
      ...table([['', 'PRs', 'designs', 'fix in', 'fix'], ...summary.signatures.map((hit) => [hit.id, String(hit.prs), String(hit.designs), hit.fixLocation, hit.fix])]),
    ],
  ]
  return [`factory metrics: PRs first started ${window.since} to ${window.until} (UTC)`, ...sections.map((lines) => lines.join('\n'))].join('\n\n')
}
