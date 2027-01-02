import { createHash } from 'node:crypto'

import { branchPrefix, ensureDiskSpace } from './build.ts'
import type { World } from './build.ts'
import { readDesign } from './design.ts'
import { runGate } from './gate.ts'
import { watchPr } from './review.ts'
import { designValues, ownerAnswersValue, renderPrompt } from './prompts.ts'
import type { Claim, GateFinding, GateReport, Implementation, PrReport, PullRequest } from './store.ts'
import type { PlannedPr } from './types.ts'
import { branchProblems, PLAN_CHANGED, planDrift } from './workshop.ts'
import type { Workshop } from './workshop.ts'

export type PrBuildReport =
  | PrReport
  | { state: 'all PRs merged' }
  | { state: 'stopped'; number: number; reason: string; waitingOnOwner?: true }

const MAX_ATTEMPTS = 3
// Gate endings another run cannot get past on its own: the same code under the same reviewers ends the same way. The
// PR waits for the owner's answer, which reaches the reviewers and the fixer through Answers.md, and then gates again.
const GATE_STOPS: ReadonlySet<GateReport['state']> = new Set(['stopped at round limit', 'fix failed'])
// The blocker an implementer reports when the demo env cannot run the feature it must record. Another attempt cannot
// fix that without the owner, so the PR stops at once instead of retrying.
export const DEMO_OFF = 'demo env does not enable this feature:'
// The prefix of a blocker only the owner can clear (a file on their laptop, an out-of-band secret). The build pauses on
// it until the owner's Answers.md changes.
export const NEEDS_OWNER = 'needs owner:'
// The progress suffix a PR was opened under; its total is whatever the plan's length was then, so it is dropped before titles are compared.
const PROGRESS_SUFFIX = / \(PR \d+\/\d+\)$/

// The workshop with every push GitHub refuses recorded as an event, including the push `openPullRequest` makes through
// `this`. The error still reaches the caller, so a failed push stops the build as before.
export function recordingPushFailures(workshop: Workshop, world: World, claim: Claim): Workshop {
  return {
    ...workshop,
    push(worktree, branch) {
      try {
        workshop.push(worktree, branch)
      } catch (error) {
        const pr = branch.match(/\/pr-(\d+)$/)?.[1]
        try {
          world.store.record({ repo: claim.repo, design: claim.design, runId: claim.runId, ...(pr && { pr: Number(pr) }), at: world.now(), type: 'git push failed' })
        } catch {
          // Why the push failed matters more than the event, so an event that cannot be written never hides it.
        }
        throw error
      }
    },
  }
}

// Builds PR after PR, each cut from the base branch once the one before it has merged there.
export async function buildDesign(prs: PlannedPr[], claim: Claim, world: World, workshop: Workshop): Promise<PrBuildReport> {
  for (;;) {
    const report = await buildNextPr(prs, claim, world, workshop)
    if (!('review' in report) || report.review?.state !== 'merged') return report
  }
}

export async function buildNextPr(prs: PlannedPr[], claim: Claim, world: World, workshop: Workshop): Promise<PrBuildReport> {
  const pr = prs.find((planned) => world.store.prReport(claim.repo, planned.number)?.review?.state !== 'merged')
  if (!pr) return { state: 'all PRs merged' }
  const previous = world.store.prReport(claim.repo, pr.number)
  if (previous?.review?.state === 'closed') {
    return { state: 'stopped', number: pr.number, reason: `PR ${pr.number} (${previous.pullRequest?.url}) was closed without being merged.` }
  }
  const last = pr === prs.at(-1)
  if (previous?.pullRequest) {
    if (last && workshop.markDesignBuilt(previous.worktree, claim.design)) workshop.push(previous.worktree, previous.branch)
    return watchPr(pr, claim, previous, world, workshop)
  }
  const openPr = (gated: PrReport): Promise<PrReport> => {
    if (last) workshop.markDesignBuilt(gated.worktree, claim.design)
    const body = pullRequestBody(gated, claim.design, pr.number, prs.length)
    const pullRequest = workshop.openPullRequest(gated.worktree, gated.branch, claim.base, pullRequestTitle(pr.title, pr.number, prs.length), body)
    // Posted while the scratch folder holding the recordings still exists; it goes with the worktree once the PR merges.
    const evidence = workshop.publishEvidence(gated.worktree, pullRequest.number, pr.screenshots.length > 0)
    const opened = { ...gated, pullRequest, ...(evidence && { evidence }) }
    world.store.savePrReport(claim.repo, opened)
    world.store.record({ repo: claim.repo, design: claim.design, runId: claim.runId, pr: pr.number, at: world.now(), type: 'pr opened' }, opened)
    return watchPr(pr, claim, opened, world, workshop)
  }
  const answersIn = (report: PrReport) => answersHash(workshop.ownerAnswers(claim.design, report.worktree))
  // Stops for the owner with a briefing on why, written once per stop; a briefing that cannot be written leaves the
  // owner the raw details (see ownerDetails) and is tried again the next time the stop is checked.
  const askOwner = async (report: PrReport, question: string): Promise<PrBuildReport> => {
    if (report.ownerBrief !== undefined) return ownerStop(report, question)
    try {
      let changed: string[] = []
      try {
        changed = workshop.changedPaths(report.worktree, claim.base)
      } catch {
        // The briefing can still read the plan section and the findings without the list.
      }
      const prompt = renderPrompt('owner-brief', {
        ...designValues(readDesign(report.worktree, claim.design.slice(0, 3))),
        pr_number: String(pr.number),
        pr_title: pr.title,
        base: claim.base,
        branch: report.branch,
        changed_files: changed.length === 0 ? 'not known' : changed.map((file) => `\`${file}\``).join(', '),
        details: ownerDetails(report),
        no_delegation: renderPrompt('parts/no-delegation-claude', {}),
      })
      const { brief } = await workshop.briefOwner(report.worktree, prompt, `brief-owner-pr-${pr.number}`)
      if (brief.trim() === '') return ownerStop(report, question)
      const briefed = { ...report, ownerBrief: brief.trim() }
      world.store.savePrReport(claim.repo, briefed)
      return ownerStop(briefed, question)
    } catch (error) {
      console.error(`Could not write the owner's briefing for PR ${pr.number}: ${(error as Error).message.split('\n')[0]}`)
      return ownerStop(report, question)
    }
  }
  const gate = async (implemented: PrReport, answered = false): Promise<PrBuildReport> => {
    const { ownerBrief: _, ...fresh } = implemented
    const gated = { ...fresh, gate: await runGate(pr, claim, implemented, world, workshop, { answered, answersHash: answersIn(implemented) }) }
    world.store.savePrReport(claim.repo, gated)
    if (gated.gate.state === 'clean') return openPr(gated)
    const question = ownerQuestion(gated)
    return question ? askOwner(gated, question) : gated
  }
  if (previous?.state === 'implemented') {
    if (previous.gate?.state === 'clean') return openPr(previous)
    if (!previous.gate || previous.gate.state === 'did not run') return gate(previous)
    // A gate stopped before this field existed ran with the answers the implementer saw.
    const answered = answersIn(previous) !== (previous.gate.answersHash !== undefined ? previous.gate.answersHash : (previous.answersHash ?? null))
    return answered ? gate(previous, true) : askOwner(previous, ownerQuestion(previous) ?? previous.gate.state)
  }
  let attempts = previous?.attempts ?? (previous ? 1 : 0)
  // A new answer grants a fresh run, even once the attempts ran out; the same answers (or none) leave the build
  // waiting on the owner without spending an attempt.
  const question = previous && ownerQuestion({ ...previous, attempts })
  if (previous && question) {
    if (answersIn(previous) === (previous.answersHash ?? null)) return askOwner(previous, question)
    attempts = 0
  }

  ensureDiskSpace(world, claim)
  const branch = `${branchPrefix(claim.design)}pr-${pr.number}`
  // A PR with no local record may still be merged into the base on GitHub — e.g. the design was abandoned (which
  // wipes the store) and rebuilt, or the store was lost or moved. Its head branch is deleted on merge, so neither the
  // store nor the remote branch list signals it; only the merged PR GitHub keeps by head ref does. Record the
  // discovery so the next pass reads it from the store instead of asking GitHub again, then move on to the next PR.
  if (!previous) {
    const merged = workshop.mergedPullRequest(branch, claim.base)
    if (merged) {
      // The branch name carries only the design and PR number, so a merged PR from an earlier plan can match a
      // rewritten PR that reuses the number for different work. Its title is the plan title it was opened under; when
      // that no longer matches this PR's title the plan was rewritten after the merge — stop rather than skip new work.
      if (merged.title.replace(PROGRESS_SUFFIX, '') !== pr.title) {
        return { state: 'stopped', number: pr.number, reason: `${branch} is already merged on GitHub as PR ${merged.number} (${merged.url}) titled "${merged.title}", but PR ${pr.number} in the plan is now "${pr.title}". The plan was rewritten after that PR merged; reconcile it before rebuilding.` }
      }
      // The last PR's build is what moves the design into factory/done; a last PR already merged means that move never
      // rode a PR (the plan was shortened to end on an already-merged PR). Finishing while the design is still in
      // factory/ready would let the build loop re-claim it forever, so stop for the owner to move it. Once they have —
      // the design is in factory/done — fall through and finish, which releases the claim so the repo can advance.
      if (pr === prs.at(-1) && workshop.designAwaitingDone(claim.design)) {
        return { state: 'stopped', number: pr.number, reason: `Every PR for ${claim.design} is already merged on GitHub (PR ${pr.number}, ${merged.url}), but the design is still in factory/ready. Move it to factory/done on ${claim.base} to finish it.` }
      }
      const recovered = mergedReport(pr.number, branch, merged)
      world.store.savePrReport(claim.repo, recovered)
      world.store.record({ repo: claim.repo, design: claim.design, runId: claim.runId, pr: pr.number, at: world.now(), type: 'pr merged' }, recovered)
      return buildNextPr(prs, claim, world, workshop)
    }
  }
  const worktree = workshop.prepareWorktree(claim.base, branch)
  const merge = previous ? workshop.mergeBase(worktree, claim.base) : null
  const number = claim.design.slice(0, 3)
  const stale = planDrift(worktree, claim.design, prs)
  if (stale.length > 0) {
    // A new branch is cut from the base, so it is the base that lacks the plan.
    if (!previous) throw new Error(`${claim.base} does not hold the finished plan for ${claim.design} that this checkout has (${stale.join(' ')}). Merge the design there, or abandon and build with the right --base.`)
    // A PR already under way reuses its branch, and the watcher has already checked the base's plan against the claim,
    // so the change is on the PR's branch. Every run checks this first, so another run cannot get past it: ask the owner.
    const { ownerBrief: _, ...rest } = previous
    const drifted: PrReport = { ...rest, state: 'needs attention', attempts, answersHash: answersHash(workshop.ownerAnswers(claim.design, worktree)), problems: [`${PLAN_CHANGED} ${stale.join(' ')}`] }
    world.store.savePrReport(claim.repo, drifted)
    world.store.record({ repo: claim.repo, design: claim.design, runId: claim.runId, pr: pr.number, at: world.now(), type: 'pr needs attention' }, drifted)
    return askOwner(drifted, ownerQuestion(drifted) ?? PLAN_CHANGED)
  }

  const event = { repo: claim.repo, design: claim.design, runId: claim.runId, pr: pr.number }
  world.store.record({ ...event, at: world.now(), type: 'pr started' })
  const answers = workshop.ownerAnswers(claim.design, worktree)
  const values = { ...designValues(readDesign(worktree, number)), owner_answers: ownerAnswersValue(answers), pr_number: String(pr.number), pr_title: pr.title, base: claim.base, branch }
  // A PR whose plan lists no screenshots changes no screen, so it lists its interface changes instead of recording.
  const evidence = renderPrompt(pr.screenshots.length > 0 ? 'parts/evidence-screens' : 'parts/evidence-no-screens', {})
  const prompt = previous && merge
    ? renderPrompt('finish', {
        ...values,
        evidence,
        merge_note: renderPrompt(`parts/merge-${merge}`, { base: claim.base }),
        last_summary: previous.implementation.summary,
        problems: previous.problems.map((problem) => `- ${problem}`).join('\n'),
      })
    : renderPrompt('implement', { ...values, evidence })
  const implementation = await workshop.implement(worktree, prompt, `implement-pr-${pr.number}`)

  const commits = workshop.commitMessages(worktree, claim.base)
  const problems = [
    ...implementation.blockers.map((blocker) => `Blocked: ${blocker}`),
    ...implementation.checks.filter((check) => !check.passed).map((check) => `Check failed: ${check.command}`),
    ...(implementation.status === 'blocked' && implementation.blockers.length === 0 ? ['The implementer stopped without saying what blocked it.'] : []),
    ...branchProblems(workshop, worktree, claim.base, claim.design),
  ]
  const report: PrReport = {
    state: problems.length === 0 ? 'implemented' : 'needs attention',
    number: pr.number,
    attempts: attempts + 1,
    answersHash: answersHash(answers),
    branch,
    worktree,
    commits: commits.map((message) => message.split('\n')[0]),
    problems,
    implementation,
  }
  world.store.savePrReport(claim.repo, report)
  world.store.record({ ...event, at: world.now(), type: `pr ${report.state}` }, report)
  if (report.state === 'implemented') return gate(report)
  const asked = ownerQuestion(report)
  return asked ? askOwner(report, asked) : report
}

// What the owner is asked when a PR cannot go on without them, or null when another run can still get it further. It
// is a one-line headline; ownerDetails and the PR's ownerBrief say the rest. One answer on marge (or a commit of the
// design's Answers.md on the PR's branch) is the reply to any of them.
export function ownerQuestion(report: PrReport): string | null {
  if (report.state === 'needs attention') {
    if (report.problems.some((problem) => problem.startsWith(PLAN_CHANGED))) {
      return `The design folder or finished plan on ${report.branch} no longer matches the plan this build started from, and every run checks that first, so another run cannot get past it. Undo that change on ${report.branch}, or abandon the build and start again from a finished new plan; then answer on marge saying what was done.`
    }
    const blocker = ownerBlocker(report)
    if (blocker) return `Once it is handled, answer on marge saying what was done (or commit the design's Answers.md in the factory's worktree for ${report.branch}): ${blocker}`
    if (report.attempts < MAX_ATTEMPTS) return null
    return `Implementing it failed ${report.attempts} times. Read the briefing and answer on marge with what to change, and it is tried again.`
  }
  const gate = report.gate
  if (!gate || !GATE_STOPS.has(gate.state)) return null
  const ask = 'Read the briefing and answer on marge with how to go on: ship it as is, take a different approach, or say what to focus on.'
  if (gate.state === 'fix failed') return `The review gate's fix pass stopped (${gate.problems[0] ?? 'no reason given'}). ${ask}`
  const open = blocking(gate.rounds.at(-1)?.findings ?? [])
  const where = [...new Set(open.map((finding) => finding.where))].join(', ')
  return `The review gate is stuck after ${gate.rounds.length} rounds with ${open.length} blocking finding${open.length === 1 ? '' : 's'} (${where}). ${ask}`
}

const blocking = (findings: GateFinding[]) => findings.filter((finding) => finding.severity === 'P0' || finding.severity === 'P1')
const bullets = (lines: string[]) => (lines.length === 0 ? '_None._' : lines.map((line) => `- ${line}`).join('\n'))

// Everything the factory recorded about why a PR stopped for the owner, in full and in Markdown: what the owner reads
// after the briefing, and what the briefing is written from.
export function ownerDetails(report: PrReport): string {
  const sections: string[] = []
  const where = `## Where the work is\n\nBranch \`${report.branch}\`, in the worktree \`${report.worktree}\` on the factory's machine.`
  if (report.state === 'needs attention') {
    sections.push(`## What stopped it\n\n${bullets(report.problems)}`)
    sections.push(`## What the implementer said\n\n${report.implementation.summary.trim() || '_Nothing._'}`)
    return [...sections, where].join('\n\n')
  }
  const gate = report.gate
  if (!gate) return where
  const finding = (item: GateFinding) => `#### ${item.id} [${item.severity}] \`${item.where}\`\n\n${item.problem}`
  if (gate.problems.length > 0) sections.push(`## What stopped the fix pass\n\n${bullets(gate.problems)}`)
  const last = gate.rounds.at(-1)
  if (last) {
    const open = gate.state === 'fix failed' ? last.findings : blocking(last.findings)
    const rest = gate.state === 'fix failed' ? [] : last.findings.filter((item) => !open.includes(item))
    sections.push(`## Open findings (round ${last.round})\n\n${open.map(finding).join('\n\n') || '_None._'}`)
    if (rest.length > 0) sections.push(`## Minor findings from the same round, which do not block\n\n${rest.map(finding).join('\n\n')}`)
  }
  const history = gate.rounds.map((round) => {
    const heading = `### Round ${round.round}${round.answered ? ': the findings above it settled again with your answer' : `: ${round.verdict}`}`
    const found = round.answered ? '' : `\n\nFound:\n\n${bullets(round.findings.map((item) => `${item.id} [${item.severity}] \`${item.where}\`: ${item.problem}`))}`
    const fix = round.fix
      ? `\n\nThe fix (${round.fix.added} lines added, ${round.fix.deleted} deleted): ${round.fix.summary.trim()}\n\n${bullets(round.fix.dispositions.map((item) => `${item.id} ${item.action}${item.reason ? `: ${item.reason}` : ''}`))}`
      : ''
    return `${heading}${found}${fix}`
  })
  sections.push(`## Every round\n\n${history.join('\n\n')}`)
  return [...sections, where].join('\n\n')
}

export function ownerBlocker(report: PrReport): string | null {
  const owner = report.implementation.blockers.map((blocker) => blocker.trim()).filter((text) => {
    const lower = text.toLowerCase()
    return lower.startsWith(NEEDS_OWNER) || lower.startsWith(DEMO_OFF)
  })
  return owner.length > 0 ? owner.join('; ') : null
}

export function answersHash(text: string | null): string | null {
  return text === null ? null : createHash('sha256').update(text).digest('hex')
}

function ownerStop(report: PrReport, question: string): PrBuildReport {
  return { state: 'stopped', number: report.number, reason: `PR ${report.number} is waiting on the owner. ${question} Its work is in ${report.worktree}.`, waitingOnOwner: true }
}

// Whether a build's result waits on the owner's answer, so the watcher holds the repo until one arrives.
export function waitsOnOwner(result: PrBuildReport): boolean {
  if (result.state === 'stopped') return result.waitingOnOwner === true
  return 'implementation' in result && ownerQuestion(result) !== null
}

// A stand-in report for a PR found already merged on GitHub with no local record, so the store treats it as done
// (and does not re-query GitHub) from here on. Its worktree is gone with the merged branch, so it carries none.
function mergedReport(number: number, branch: string, pullRequest: PullRequest): PrReport {
  return {
    state: 'implemented',
    number,
    attempts: 0,
    branch,
    worktree: '',
    commits: [],
    problems: [],
    implementation: { status: 'done', summary: 'Already merged on GitHub before this build; its branch is gone.', checks: [], blockers: [] },
    pullRequest,
    review: { state: 'merged', rounds: [], answered: [], problems: [] },
  }
}

// Shows a multi-PR design's progress in the title the PR is opened under; the plan's own title is left alone.
export function pullRequestTitle(planTitle: string, position: number, total: number): string {
  return total > 1 ? `${planTitle} (PR ${position}/${total})` : planTitle
}

function pullRequestBody(report: PrReport, design: string, number: number, total: number): string {
  const rounds = report.gate?.rounds ?? []
  const settled = rounds.flatMap((round) => round.fix?.dispositions ?? [])
  const declined = settled.filter((disposition) => disposition.action === 'declined')
  return [
    '# What & why',
    report.implementation.summary,
    `Built by the factory from \`factory/ready/${design}/\` (PR ${number} of ${total} in its plan).`,
    '## Review gate',
    `Clean after ${rounds.length} round${rounds.length === 1 ? '' : 's'}: ${settled.length - declined.length} findings fixed, ${declined.length} declined.`,
    ...declined.map((disposition) => `- ${disposition.id} declined: ${disposition.reason}`),
  ].join('\n\n')
}
