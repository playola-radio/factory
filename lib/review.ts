import { ensureDiskSpace } from './build.ts'
import type { World } from './build.ts'
import { readDesign } from './design.ts'
import { designValues, ownerAnswersValue, renderPrompt } from './prompts.ts'
import { riskFactorsTripped } from './risk.ts'
import type { Claim, PrReport, ReviewReport } from './store.ts'
import type { PlannedPr } from './types.ts'
import { branchProblems } from './workshop.ts'
import type { ReviewItem, Workshop } from './workshop.ts'

const MAX_BOT_ROUNDS = 3
const RE_REVIEW_BELOW = 4
// How many polls (2 min each) to wait for the review bot to review a new head before handing the PR to the owner
// anyway. Bounds the wait when the bot is down, not installed, or skips that push.
export const MAX_BOT_WAIT_POLLS = 10

// Stays with one open PR until it is merged or closed: fixes or answers what reviewers say, and merges once the owner approves.
export async function watchPr(pr: PlannedPr, claim: Claim, report: PrReport, world: World, workshop: Workshop): Promise<PrReport> {
  const { worktree, branch } = report
  if (!report.pullRequest) throw new Error(`PR ${pr.number} has not been opened`)
  const { number, url } = report.pullRequest
  const record = (type: Parameters<World['store']['record']>[0]['type'], saved?: PrReport) =>
    world.store.record({ repo: claim.repo, design: claim.design, runId: claim.runId, pr: pr.number, at: world.now(), type }, saved)
  let review: ReviewReport = { rounds: report.review?.rounds ?? [], answered: report.review?.answered ?? [], problems: [] }
  const save = (): PrReport => {
    const saved = { ...report, review }
    world.store.savePrReport(claim.repo, saved)
    return saved
  }
  const end = (state: NonNullable<ReviewReport['state']>, problems: string[] = []): PrReport => {
    review = { ...review, state, problems }
    const saved = save()
    record(state === 'fix failed' ? 'pr needs attention' : `pr ${state}`, saved)
    return saved
  }
  const ask = async (items: ReviewItem[], failedChecks: string[], situation: 'open' | 'conflicts' | 'merged', head: string) => {
    for (const item of items) if (item.fromOwner) workshop.acknowledge(item)
    const labelled = items.map((item, index) => ({ label: `R${index + 1}`, item }))
    const wave = await workshop.answerReview(
      worktree,
      renderPrompt('review-fix', {
        ...designValues(readDesign(worktree, claim.design.slice(0, 3))),
        owner_answers: ownerAnswersValue(workshop.ownerAnswers(claim.design, worktree)),
        pr_number: String(pr.number),
        pr_title: pr.title,
        pr_url: url,
        base: claim.base,
        branch,
        situation: renderPrompt(`parts/situation-${situation}`, { base: claim.base }),
        items: labelled.map(({ label, item }) => `- **${label}** [${item.fromOwner ? 'owner' : 'bot'}]${item.where ? ` \`${item.where}\`` : ''}\n${item.text.replace(/^/gm, '  > ')}`).join('\n\n') || 'none',
        failed_checks: failedChecks.join(', ') || 'none',
      }),
      `review-pr-${pr.number}-round-${review.rounds.length + 1}`,
    )
    review = { ...review, rounds: [...review.rounds, { ...wave, head, forBots: failedChecks.length > 0 || items.some((item) => !item.fromOwner) }] }
    return labelled.map(({ label, item }) => ({ label, item, reply: wave.replies.find((candidate) => candidate.id === label) }))
  }
  let toldOwner = false
  // Heads this process asked the review bot to look at, and the head it is waiting on with how many polls so far.
  const reReviewRequested = new Set<string>()
  let botWait: { head: string; polls: number } | null = null

  for (;;) {
    const github = workshop.pullRequestState(number)
    if (github.state !== 'open') {
      // Merged already (the owner merged on GitHub, or a run resumed after merging but before cleanup): still reclaim
      // the worktree. A closed-without-merging PR is left for the owner to look at.
      if (github.state === 'merged') workshop.discardWorktree(worktree, branch, claim.base)
      return end(github.state)
    }
    if (github.checks === 'pending') {
      await workshop.wait()
      continue
    }
    const unanswered = github.items.filter((item) => !review.answered.includes(item.id))
    if (github.approved && github.checks === 'passed' && !github.conflicts) {
      workshop.merge(number, github.head)
      const questions = unanswered.filter((item) => item.fromOwner)
      if (questions.length > 0) {
        // The wait for the owner is over: this is the build at work again, which `factory score` gives way to.
        record('review started')
        for (const { item, reply } of await ask(questions, [], 'merged', github.head)) if (reply) workshop.reply(number, item, reply.reply, false)
      }
      workshop.discardWorktree(worktree, branch, claim.base)
      return end('merged')
    }
    const conflicts = github.conflicts && workshop.mergeBase(worktree, claim.base) === 'conflicts'
    if (github.conflicts && !conflicts) {
      workshop.push(worktree, branch)
      await workshop.wait()
      continue
    }
    const botsToo = review.rounds.filter((round) => round.forBots).length < MAX_BOT_ROUNDS
    const items = unanswered.filter((item) => item.fromOwner || botsToo)
    const handledHeads = review.rounds.filter((round) => round.blockers.length === 0 && round.checks.every((check) => check.passed)).map((round) => round.head)
    const failedChecks = botsToo && !handledHeads.includes(github.head) ? github.failedChecks : []
    if (items.length === 0 && failedChecks.length === 0 && !conflicts) {
      // Nothing left to address. With auto-merge on, a PR the review bot rates well, whose checks pass, that the owner
      // has not engaged with, and that touches no risk factor is merged without waiting for the owner.
      if (
        workshop.autoMergeEnabled() &&
        unanswered.length === 0 && // constraint 6: no comment from anyone left unanswered (items hides bot ones after MAX_BOT_ROUNDS)
        github.reviewBotScore !== null &&
        github.reviewBotScore >= RE_REVIEW_BELOW &&
        github.reviewBotReviewedHead && // constraints 3, 8: the score is the bot's verdict on the head being merged, not a stale one
        github.checks === 'passed' &&
        !github.conflicts &&
        github.mergeKnown && // constraint 10: mergeability is settled, not UNKNOWN
        !github.draft && // constraint 10
        github.base === claim.base && // constraint 9: not retargeted to a different base on GitHub
        !github.ownerEngaged &&
        !github.humanChangesRequested && // constraint 11: no human has requested changes
        workshop.head(worktree) === github.head && // constraint 3: the risk verdict is about the commit that will merge
        workshop.remoteBaseOid(claim.base) === github.baseOid && // constraint 9: refresh origin/<base> and confirm it is the commit GitHub will merge into
        riskFactorsTripped(workshop.changedPaths(worktree, claim.base), workshop.riskFactors()).length === 0
      ) {
        workshop.merge(number, github.head)
        workshop.discardWorktree(worktree, branch, claim.base)
        return end('merged')
      }
      // A review the bot will post for this head may bring more to fix, so the owner is not told yet. The bot is
      // expected on a PR it has never scored (its first review) and on a head the factory asked it to re-review.
      const botExpected = github.reviewBotPending && botsToo && (github.reviewBotScore === null || reReviewRequested.has(github.head))
      if (botExpected && (botWait?.head !== github.head || botWait.polls < MAX_BOT_WAIT_POLLS)) {
        if (botWait?.head !== github.head) {
          botWait = { head: github.head, polls: 0 }
          record('pr waiting on review bot')
        }
        botWait.polls += 1
        toldOwner = false
        await workshop.wait()
        continue
      }
      if (!toldOwner) record('pr waiting on owner')
      toldOwner = true
      await workshop.wait()
      continue
    }
    toldOwner = false

    // Before a review round, which may push commits and churn the worktree. The post-merge answering of owner
    // questions below is deliberately not guarded: the merge has happened, so refusing there would only strand
    // those questions unanswered (on restart the merged PR returns at once) without saving any build work.
    ensureDiskSpace(world, claim)
    record('review started')
    const recorded = workshop.evidenceStamp(worktree)
    const answers = await ask(items, failedChecks, conflicts ? 'conflicts' : 'open', github.head)
    const wave = review.rounds.at(-1)!
    // Preserve recordings even when this round fails and stops before pushing its changes.
    const evidence = workshop.evidenceStamp(worktree) !== recorded ? workshop.publishEvidence(worktree, number, pr.screenshots.length > 0) : null
    if (evidence) {
      report = { ...report, evidence }
      save()
    }
    const problems = [
      ...wave.blockers.map((blocker) => `Blocked: ${blocker}`),
      ...wave.checks.filter((check) => !check.passed).map((check) => `Check failed: ${check.command}`),
      ...answers.filter(({ reply }) => !reply).map(({ label, item }) => `No reply was written for ${item.where ?? 'a comment'} (${label}).`),
      ...branchProblems(workshop, worktree, claim.base, claim.design),
    ]
    if (problems.length > 0) return end('fix failed', problems)

    const pushed = workshop.head(worktree) !== github.head
    if (pushed) workshop.push(worktree, branch)
    for (const { item, reply } of answers) workshop.reply(number, item, reply!.reply, reply!.action === 'fixed' && !item.fromOwner)
    // A non-null score means the repo has a review bot (so requestReview has something to ask). Re-request when the
    // score is below the bar (to lift it) or — with auto-merge on — whenever the push moved the head, so the new head
    // gets a fresh bot verdict rather than carrying a stale score the gate's reviewBotReviewedHead would reject forever.
    if (pushed && github.reviewBotScore !== null && (github.reviewBotScore < RE_REVIEW_BELOW || workshop.autoMergeEnabled())) {
      workshop.requestReview(number)
      reReviewRequested.add(workshop.head(worktree))
    }
    review = { ...review, answered: [...review.answered, ...items.filter((item) => item.kind === 'comment').map((item) => item.id)] }
    record('review round', save())
    // After pushing a fix, give GitHub a tick before the next poll so checks (and any re-review) can register —
    // otherwise `checks === 'passed'` could be read in the instant before CI reports on the new commit (constraint 5).
    if (pushed) await workshop.wait()
  }
}
