import { counted, DAY_MS, dayOf, incidentsSection, reportWindow, startedIn, summarize, table } from './metrics.ts'
import type { DesignEvent, PrRecord, Summary, Window } from './metrics.ts'
import { keyOf, SCORER, SCORER_VERSION, VERSION } from './score.ts'
import type { EligiblePr, ScoreLine } from './score.ts'
import type { Signature } from './signatures.ts'
import type { FrictionInstance } from './store.ts'

// `factory digest`: ranks the friction `factory score` found by the tool calls it cost, beside what the known patterns
// matched. It writes nothing. The design is 003-friction-judge-and-digest.

const DEFAULT_DAYS = '30'
const MAX_EVIDENCE = 2
// Where a candidate's fix goes when its instances are split evenly: the first of these.
const TIE_ORDER = ['factory', 'host', 'repo'] as const

// One instance, with the PR it was found in.
type Hit = FrictionInstance & Pick<ScoreLine, 'repo' | 'design' | 'pr'>

interface Cost {
  id: string
  toolCallsLost: number
  prs: number
  designs: number
}

export interface DigestSummary {
  metrics: Summary
  // Finished PRs of the window: those that can be graded, and those that were.
  eligible: number
  scored: number
  passed: number
  scores: { score: number; prs: number }[]
  known: (Cost & { regexPrs: number; regexDesigns: number; fixLocation: string; fix: string })[]
  candidates: (Cost & { fixLocation: string; fixHint: string; evidence: Hit[]; twoPlus: boolean })[]
}

export function digestOptions({ days = DEFAULT_DAYS, version = SCORER_VERSION }: { days?: string; version?: string }, now: Date): { window: Window; version: string } {
  if (!/^\d+$/.test(days) || Number(days) < 1) throw new Error('--days must be a whole number of at least 1')
  if (!VERSION.test(version)) throw new Error('--version must be 1 to 32 lower-case letters, digits, dots, underscores or hyphens')
  // No further back than 1970, so a huge number of days is still a date.
  const since = dayOf(Math.max(0, now.getTime() - (Number(days) - 1) * DAY_MS))
  return { window: reportWindow({ since }, now), version }
}

function costOf(id: string, hits: Hit[]): Cost {
  return {
    id,
    toolCallsLost: hits.reduce((total, { toolCallsLost }) => total + toolCallsLost, 0),
    prs: new Set(hits.map(keyOf)).size,
    designs: new Set(hits.map(({ repo, design }) => `${repo.toLowerCase()}\n${design}`)).size,
  }
}

const costliestFirst = (a: Cost, b: Cost) => b.toolCallsLost - a.toolCallsLost || b.prs - a.prs || (a.id < b.id ? -1 : 1)

function usualFixLocation(hits: Hit[]): string {
  const count = (place: string) => hits.filter(({ fixLocation }) => fixLocation === place).length
  return TIE_ORDER.reduce((best, place) => (count(place) > count(best) ? place : best))
}

export function digest({ records, designEvents, signatures, lines, window, version, eligible }: {
  records: PrRecord[]
  designEvents: DesignEvent[]
  signatures: Signature[]
  lines: ScoreLine[]
  window: Window
  version: string
  eligible: Pick<EligiblePr, 'repo' | 'design' | 'pr'>[]
}): DigestSummary {
  const metrics = summarize(records, designEvents, signatures, window)
  const inWindow = new Set(records.filter((record) => startedIn(record, window)).map(keyOf))
  const byPr = new Map<string, ScoreLine>()
  for (const line of lines) {
    const key = keyOf(line)
    if (line.scorer === SCORER && line.scorerVersion === version && inWindow.has(key) && !byPr.has(key)) byPr.set(key, line)
  }
  const scored = [...byPr.values()]
  // A graded PR had finished, even if it has since started again and cannot be graded now.
  const finished = new Set([...eligible.map(keyOf).filter((key) => inWindow.has(key)), ...byPr.keys()])

  const hits = Map.groupBy(
    scored.flatMap(({ repo, design, pr, instances }) => instances.map((instance): Hit => ({ ...instance, repo, design, pr }))),
    ({ signature }) => signature,
  )
  const knownIds = new Set(signatures.map(({ id }) => id))
  return {
    metrics,
    eligible: finished.size,
    scored: scored.length,
    passed: scored.filter(({ passed }) => passed).length,
    scores: [1, 0.6, 0.2].map((score) => ({ score, prs: scored.filter((line) => line.score === score).length })),
    known: metrics.signatures
      .map(({ id, prs, designs, fixLocation, fix }) => ({ ...costOf(id, hits.get(id) ?? []), regexPrs: prs, regexDesigns: designs, fixLocation, fix }))
      .sort(costliestFirst),
    candidates: [...hits]
      .filter(([id]) => !knownIds.has(id))
      .map(([id, found]) => {
        const costliest = found.toSorted((a, b) => b.toolCallsLost - a.toolCallsLost)
        const cost = costOf(id, found)
        return { ...cost, fixLocation: usualFixLocation(found), fixHint: costliest[0].fixHint, evidence: costliest.slice(0, MAX_EVIDENCE), twoPlus: cost.designs >= 2 }
      })
      .sort(costliestFirst),
  }
}

export function renderDigest({ metrics, eligible, scored, passed, scores, known, candidates }: DigestSummary, window: Window, version: string): string {
  const { prs, withClaude } = metrics.counts
  const costCells = ({ toolCallsLost, prs, designs }: Cost) => [toolCallsLost, prs, designs].map(String)
  const [header, ...rows] = table([
    ['', 'calls lost', 'PRs', 'designs', 'fix in', 'fix'],
    ...candidates.map((found) => [`${found.id}${found.twoPlus ? ' [2+ designs]' : ''}`, ...costCells(found), found.fixLocation, found.fixHint]),
  ])
  const sections = [
    [
      `Summary (n = ${counted(prs, 'PR')})`,
      `  Scored ${scored} of ${counted(eligible, 'finished PR')}`,
      `  Passed ${passed} of ${counted(scored, 'scored PR')}: ${scores.map(({ score, prs }) => `${prs} at ${score.toFixed(1)}`).join(', ')}`,
    ],
    incidentsSection(metrics),
    [
      `Known friction (n = ${counted(scored, 'scored PR')}; the pattern columns count all ${withClaude} with Claude traces)`,
      ...table([
        ['', 'calls lost', 'PRs', 'designs', 'pattern PRs', 'pattern designs', 'fix in', 'fix'],
        ...known.map((found) => [found.id, ...costCells(found), String(found.regexPrs), String(found.regexDesigns), found.fixLocation, found.fix]),
      ]),
    ],
    [
      `Candidate signatures to promote by PR (n = ${counted(scored, 'scored PR')})`,
      ...(candidates.length === 0 ? ['  none'] : [header]),
      ...candidates.flatMap(({ evidence }, index) => [rows[index], ...evidence.map((hit) => `    "${hit.evidence}" (${hit.repo} ${hit.design} PR ${hit.pr})`)]),
    ],
  ]
  return [`factory digest: PRs first started ${window.since} to ${window.until} (UTC), scorer ${SCORER} version ${version}`, ...sections.map((lines) => lines.join('\n'))].join('\n\n')
}
