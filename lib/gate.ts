import { createHash } from 'node:crypto'

import { DEFAULT_MODEL } from './agents.ts'
import { ensureDiskSpace } from './build.ts'
import type { World } from './build.ts'
import { readDesign } from './design.ts'
import { designValues, renderPrompt } from './prompts.ts'
import type { Claim, GateFinding, GateReport, GateRound, PrReport } from './store.ts'
import type { PlannedPr } from './types.ts'
import { branchProblems } from './workshop.ts'
import type { Workshop } from './workshop.ts'

const MAX_ROUNDS = 3
const SMALL_FIX_LINES = 30
// Trying again cannot get past a spent outside-model allowance, and would only hide why the pass failed.
const USAGE_LIMIT = /usage limit|rate[ _]limit|too many requests/i

type Failure = { error: string; limited: boolean }
type Pass<T> = { findings: T[] } | Failure

async function twice<T>(run: () => Promise<{ findings: T[] }>): Promise<Pass<T>> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run()
    } catch (error) {
      const message = (error as Error).message
      const limited = USAGE_LIMIT.test(message)
      if (limited || attempt === 2) return { error: message, limited }
    }
  }
}

const failure = (pass: string, round: number, { error, limited }: Failure) =>
  limited ? `The ${pass} hit the outside model's usage limit in round ${round} — try again after it resets: ${error}` : `The ${pass} failed twice in round ${round}: ${error}`

// `answered` resumes a gate that stopped for the owner, who has since answered: the stopped round's findings are settled
// again first, with the answer in hand, and then the gate has its full rounds again. Earlier rounds stay on the report.
// A gate that did not run after such an answer keeps its rounds through the one that settled it, so the findings the
// owner accepted stay on the report and in the PR description, and is not settled again.
export async function runGate(pr: PlannedPr, claim: Claim, report: PrReport, world: World, workshop: Workshop, options: { answered?: boolean; answersHash?: string | null } = {}): Promise<GateReport> {
  const { worktree } = report
  const event = { repo: claim.repo, design: claim.design, runId: claim.runId, pr: pr.number }
  const values = {
    ...designValues(readDesign(worktree, claim.design.slice(0, 3))),
    pr_number: String(pr.number),
    pr_title: pr.title,
    base: claim.base,
    branch: report.branch,
    no_delegation: renderPrompt('parts/no-delegation-outside', {}),
  }
  const kept = report.gate?.rounds ?? []
  const earlier = options.answered ? kept : kept.slice(0, kept.findLastIndex((round) => round.answered) + 1)
  const rounds: GateRound[] = [...earlier]
  const end = (state: GateReport['state'], problems: string[] = []): GateReport => {
    const gate = { state, rounds, problems, answersHash: options.answersHash ?? null }
    world.store.record({ ...event, at: world.now(), type: `gate ${state}` }, { ...report, gate })
    return gate
  }
  world.store.record({ ...event, at: world.now(), type: 'gate started' })
  // Findings the fixer declined earlier this run, carried into later rounds' review prompts so neither pass raises an
  // item already adjudicated against the spec. Without this the excess audit re-flags the same dead-code candidates
  // every round, re-declined every round, padding the gate until it stops at the round limit over settled questions.
  // Seeded from the saved report so a gate resumed after `did not run` keeps the declines its earlier rounds made:
  // otherwise a cached excess pass, keyed by a prompt that carried those declines, would miss and be paid for again.
  const declined: { where: string; problem: string; reason: string }[] = []
  const seen = new Set<string>()
  const noteDeclined = (finding: GateFinding, reason: string) => {
    const key = `${finding.where}\n${finding.problem}\n${reason}`
    if (seen.has(key)) return
    seen.add(key)
    declined.push({ where: finding.where, problem: finding.problem, reason })
  }
  for (const round of report.gate?.rounds ?? []) {
    for (const disposition of round.fix?.dispositions ?? []) {
      if (disposition.action !== 'declined') continue
      const finding = round.findings.find((candidate) => candidate.id === disposition.id)
      if (finding) noteDeclined(finding, disposition.reason)
    }
  }
  // Empty until the first decline, and then rendered with its own surrounding blank lines, so a run with nothing
  // declined leaves both review prompts — and their cache keys — byte-for-byte what they were before this block existed.
  const priorDeclined = () =>
    declined.length === 0
      ? ''
      : `\n\n${renderPrompt('parts/gate-declined', {
          declined: declined.map((finding) => `- \`${finding.where}\`: ${finding.problem}\n  Declined earlier this review because: ${finding.reason}`).join('\n'),
        })}\n`
  // A pass is kept by the exact commit, prompt and model it reviewed, so a gate resumed after an interruption reviews
  // each code state once, as an uninterrupted gate would, instead of paying again for reviews it already has. Within
  // one run, a round on a commit already reviewed (every finding declined, nothing committed) reviews it afresh.
  const reviewedThisRun = new Set<string>()
  const review = async <T>(head: string, template: string, run: (prompt: string) => Promise<{ findings: T[] }>): Promise<Pass<T>> => {
    const prompt = renderPrompt(template, { ...values, prior_declined: priorDeclined() })
    const key = createHash('sha256').update([head, template, DEFAULT_MODEL.outside, prompt].join('\n')).digest('hex')
    const kept = reviewedThisRun.has(key) ? null : world.store.gatePass<T>(claim.repo, key)
    reviewedThisRun.add(key)
    if (kept) {
      world.store.record({ ...event, at: world.now(), type: 'gate pass cached' })
      return kept
    }
    const pass = await twice(() => run(prompt))
    if ('findings' in pass) world.store.saveGatePass(claim.repo, key, pass)
    return pass
  }

  // Fixes one round's findings and says what stopped the fix, if anything.
  const settle = async (current: GateRound, step: string, before: string, note = ''): Promise<{ problems: string[]; lines: { added: number; deleted: number } }> => {
    const { findings } = current
    const fix = await workshop.fix(
      worktree,
      renderPrompt('gate-fix', {
        ...values,
        findings: note + findings.map((finding) => `- **${finding.id}** [${finding.severity}] \`${finding.where}\`: ${finding.problem}`).join('\n'),
      }),
      `${step}-fix`,
    )
    const lines = workshop.linesChanged(worktree, before)
    current.fix = { ...fix, ...lines }
    const settled = new Set(fix.dispositions.map((disposition) => disposition.id))
    for (const disposition of fix.dispositions) {
      if (disposition.action !== 'declined') continue
      const finding = findings.find((candidate) => candidate.id === disposition.id)
      if (finding) noteDeclined(finding, disposition.reason)
    }
    const problems = [
      ...fix.blockers.map((blocker) => `Blocked: ${blocker}`),
      ...fix.checks.filter((check) => !check.passed).map((check) => `Check failed: ${check.command}`),
      ...findings.filter((finding) => !settled.has(finding.id)).map((finding) => `Finding ${finding.id} was neither fixed nor declined.`),
      ...branchProblems(workshop, worktree, claim.base, claim.design),
    ]
    return { problems, lines }
  }

  const first = earlier.length + 1
  const stopped = options.answered ? earlier.at(-1) : undefined
  if (stopped) {
    ensureDiskSpace(world, claim)
    const current: GateRound = { round: first, verdict: 'not clean', excessAudited: false, findings: stopped.findings, answered: true }
    rounds.push(current)
    const lastProblems = report.gate?.problems ?? []
    const note = renderPrompt('parts/gate-answered', {
      ...values,
      stopped_problems: lastProblems.length === 0 ? '' : `\n\nThe last fix pass stopped on: ${lastProblems.join('; ')}`,
    })
    const { problems } = await settle(current, `gate-pr-${pr.number}-round-${first}`, workshop.head(worktree), `${note}\n\n`)
    if (problems.length > 0) return end('fix failed', problems)
  }

  let auditExcess = true
  const start = stopped ? first + 1 : first
  const last = start + MAX_ROUNDS - 1
  for (let round = start; round <= last; round++) {
    ensureDiskSpace(world, claim)
    const step = `gate-pr-${pr.number}-round-${round}`
    const before = workshop.head(worktree)
    const [broken, excess] = await Promise.all([
      review(before, 'gate-break', (prompt) => workshop.breakIt(worktree, prompt, `${step}-break-it`)),
      auditExcess ? review(before, 'gate-excess', (prompt) => workshop.auditExcess(worktree, prompt, `${step}-excess`)) : { findings: [] },
    ])
    if ('error' in broken) return end('did not run', [failure('break-it pass', round, broken)])
    if ('error' in excess) return end('did not run', [failure('excess audit', round, excess)])

    const findings: GateFinding[] = [
      ...broken.findings.map((finding, index) => ({ id: `B${index + 1}`, severity: finding.severity, where: finding.where, problem: finding.problem })),
      ...excess.findings.map((finding, index) => ({
        id: `E${index + 1}`,
        severity: 'excess' as const,
        where: finding.where,
        problem: `Delete: ${finding.delete} What breaks if deleted: ${finding.breaks}`,
      })),
    ]
    const clean = !findings.some((finding) => finding.severity === 'P0' || finding.severity === 'P1')
    const current: GateRound = { round, verdict: clean ? 'clean' : 'not clean', excessAudited: auditExcess, findings }
    rounds.push(current)
    if (findings.length === 0) return end('clean')
    if (!clean && round === last) return end('stopped at round limit')

    const { problems, lines } = await settle(current, step, before)
    if (problems.length > 0) return end('fix failed', problems)
    if (clean && (round === last || lines.added + lines.deleted <= SMALL_FIX_LINES)) return end('clean')
    auditExcess = lines.added > lines.deleted
  }
  throw new Error('unreachable: the last round always ends the gate')
}
