import fs from 'node:fs'
import path from 'node:path'

import { ownerDetails, ownerQuestion } from './implement.ts'
import { designStatuses } from './readiness.ts'
import type { Claim, FactoryEvent, PrReport } from './store.ts'
import { DESIGN } from './syncRules.ts'
import { COOLDOWN_MS, WAITING_ON_OWNER_EXIT } from './watch.ts'

// What the report server shows, built from the factory's own state. The contract is docs/reporting.md.

export type LoggedEvent = FactoryEvent & { id: string }

export interface Counts {
  upNext: number
  planNotFinished: number
  done: number
}

export interface WatchedRepo {
  claim: Claim | null
  report: (number: number) => PrReport | null
  // Set when the watcher paused this repo because its build exited non-zero.
  exitCode: number | null
  // A live process holds the repo's build lock right now.
  building: boolean
  // When the active run last wrote to any of its agent traces, or null when it has none.
  lastProgressAt: string | null
  counts: Counts
}

export interface Build {
  runId: string
  repo: string
  designNumber: string
  designName: string
  status: (typeof CATALOG.statuses)[number]['key']
  stages: string[]
  currentStage: number
  reason: string
  pr: { position: number; total: number; number: number | null; url: string | null }
  lastEventAt: string
  // Set only while the build is parked on a question the owner can answer from the report server. `question` is the
  // full write-up in Markdown: the question, the briefing when one was written, then every detail the factory recorded.
  ownerBlocker?: { design: string; pr: number; question: string }
}

export const CATALOG = {
  statuses: [
    { key: 'needs_you', label: 'Needs you', shortLabel: 'You', role: 'attention' },
    { key: 'stopped', label: 'Stopped', shortLabel: 'Stopped', role: 'failure' },
    { key: 'no_progress', label: 'No progress', shortLabel: 'Quiet', role: 'quiet' },
    { key: 'waiting_for_greptile', label: 'Waiting for Greptile', shortLabel: 'Greptile', role: 'active' },
    { key: 'running', label: 'Running', shortLabel: 'Running', role: 'active' },
    { key: 'done', label: 'Done', shortLabel: 'Done', role: 'complete' },
  ],
} as const

const STAGES = ['Implement', 'Review gate', 'PR open', 'Reviewers', 'Merge']
const DOING = ['Implementing', 'In the review gate', 'Pull request open', 'Answering reviewers', 'Merging']
const MAX_BUILDS = 50
const QUIET_MS = 60 * 60 * 1000
// A build still writing its agent trace this recently is working through a long phase, not stalled.
const PROGRESS_FRESH_MS = 5 * 60 * 1000
const DONE_SHOWN_MS = 24 * 60 * 60 * 1000
// The most of a write-up one build sends; the report server takes up to this much (see docs/reporting.md).
export const MAX_QUESTION_CHARS = 100_000

function writeUp(report: PrReport, question: string): string {
  const parts = [`**${question}**`, report.ownerBrief, `# The raw details\n\n${ownerDetails(report)}`].filter((part): part is string => Boolean(part))
  const text = parts.join('\n\n---\n\n')
  const cut = '\n\n_…cut here: the rest is in the PR report on the factory._'
  return text.length <= MAX_QUESTION_CHARS ? text : text.slice(0, MAX_QUESTION_CHARS - cut.length) + cut
}

function stageAfter(type: FactoryEvent['type'] | undefined): number {
  if (type === 'pr implemented' || type?.startsWith('gate ')) return 1
  if (type === 'pr opened') return 2
  if (type === 'review started' || type === 'review round' || type === 'pr waiting on review bot' || type === 'pr closed') return 3
  if (type === 'pr waiting on owner' || type === 'pr merged') return 4
  return 0
}

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim().slice(0, 300)

function hoursAndMinutes(ms: number): string {
  const minutes = Math.floor(ms / 60_000)
  const hours = Math.floor(minutes / 60)
  return minutes % 60 === 0 ? `${hours} h` : `${hours} h ${minutes % 60} min`
}

function named(design: string) {
  const words = design.replace(/^\d{3}-/, '').replaceAll('-', ' ')
  return { designNumber: design.slice(0, 3), designName: (words.charAt(0).toUpperCase() + words.slice(1)).slice(0, 120) || design }
}

function inFlight(repo: WatchedRepo, claim: Claim, events: LoggedEvent[], now: Date): Build {
  // A score is not a build step and can come while a later PR is building, so it must not move the stage or restart the
  // quiet timer that shows a stalled build.
  const run = events.filter((event) => event.runId === claim.runId && event.type !== 'pr scored')
  const reports = claim.prs.map((pr) => repo.report(pr.number))
  const unmerged = reports.findIndex((report) => report?.review?.state !== 'merged')
  const index = unmerged === -1 ? claim.prs.length - 1 : unmerged
  const report = reports[index]
  // A PR needing attention, or whose push failed, stays at the stage it stopped in, which the event before says.
  const latest = run.filter((event) => event.pr === claim.prs[index].number && event.type !== 'pr needs attention' && event.type !== 'git push failed').at(-1)
  const stage = stageAfter(latest?.type)
  const lastEventAt = run.at(-1)?.at ?? claim.startedAt
  const quietFor = now.getTime() - Date.parse(lastEventAt)
  // A long phase (e.g. implementing) emits no event for a while, so a run still writing its trace is working, not stalled.
  const working = repo.lastProgressAt !== null && now.getTime() - Date.parse(repo.lastProgressAt) < PROGRESS_FRESH_MS
  // A build started while the watcher waits out its cooldown has moved past the exit that paused the repo.
  const exitCode = repo.building ? null : repo.exitCode
  const question = exitCode === WAITING_ON_OWNER_EXIT && report ? ownerQuestion(report) : null
  const [status, reason]: [Build['status'], string] =
    question
      ? ['needs_you', `Needs you — ${question.charAt(0).toLowerCase()}${question.slice(1)}`]
      : exitCode !== null
      ? ['stopped', `factory build exited ${exitCode}; it tries again in ${COOLDOWN_MS / 60_000} min. ${report?.review?.problems[0] ?? report?.gate?.problems[0] ?? report?.problems[0] ?? ''}`]
      : latest?.type === 'pr waiting on owner'
        ? ['needs_you', 'Reviews answered. Ready for you to merge.']
        : quietFor >= QUIET_MS && !working
          ? ['no_progress', `${DOING[stage]}. Nothing new for ${hoursAndMinutes(quietFor)}.`]
          : // Below no_progress: the bot's own check running makes the loop wait on pending checks, past the bounded
            // bot wait, so a stalled check must still read as no progress rather than waiting forever.
            latest?.type === 'pr waiting on review bot'
            ? ['waiting_for_greptile', 'Waiting for Greptile to review the latest push.']
            : ['running', `${DOING[stage]}.`]
  return {
    runId: claim.runId,
    repo: claim.repo,
    ...named(claim.design),
    status,
    stages: STAGES,
    currentStage: stage,
    reason: oneLine(reason),
    pr: { position: index + 1, total: claim.prs.length, number: report?.pullRequest?.number ?? null, url: report?.pullRequest?.url ?? null },
    lastEventAt,
    ...(question && report && DESIGN.test(claim.design) && { ownerBlocker: { design: claim.design, pr: claim.prs[index].number, question: writeUp(report, question) } }),
  }
}

function finished(event: LoggedEvent, events: LoggedEvent[]): Build {
  const total = Math.max(1, ...events.filter((other) => other.runId === event.runId).map((other) => other.pr ?? 0))
  return {
    runId: event.runId,
    repo: event.repo,
    ...named(event.design),
    status: 'done',
    stages: STAGES,
    currentStage: STAGES.length - 1,
    reason: 'Every PR merged.',
    pr: { position: total, total, number: null, url: null },
    lastEventAt: event.at,
  }
}

export function snapshot(repos: WatchedRepo[], events: LoggedEvent[], now: Date): { builds: Build[]; counts: Counts } {
  const active = repos.flatMap((repo) => (repo.claim ? [inFlight(repo, repo.claim, events, now)] : []))
  const done = events
    .filter((event) => event.type === 'design finished' && now.getTime() - Date.parse(event.at) < DONE_SHOWN_MS)
    .reverse()
    .map((event) => finished(event, events))
  const counts = repos.reduce(
    (sum, repo) => ({ upNext: sum.upNext + repo.counts.upNext, planNotFinished: sum.planNotFinished + repo.counts.planNotFinished, done: sum.done + repo.counts.done }),
    { upNext: 0, planNotFinished: 0, done: 0 },
  )
  return { builds: [...active, ...done].slice(0, MAX_BUILDS), counts }
}

// Counts a repo's designs from its base view (the checkout of the base branch every build refreshes).
export function countDesigns(baseView: string, claimed: string | undefined): Counts {
  const waiting = designStatuses(baseView).filter((status) => status.design !== claimed)
  const doneDir = path.join(baseView, 'factory', 'done')
  return {
    upNext: waiting.filter((status) => status.buildable).length,
    planNotFinished: waiting.filter((status) => !status.buildable).length,
    done: fs.existsSync(doneDir) ? fs.readdirSync(doneDir).filter((name) => /^\d{3}-/.test(name)).length : 0,
  }
}
