import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { readDesign } from '../lib/design.ts'
import { recordApprovedPlan } from '../lib/readiness.ts'
import { CATALOG, countDesigns, MAX_QUESTION_CHARS, snapshot } from '../lib/snapshot.ts'
import type { LoggedEvent, WatchedRepo } from '../lib/snapshot.ts'
import type { Claim, PrReport } from '../lib/store.ts'
import type { PlannedPr } from '../lib/types.ts'

const RUN = '98093cbb-16c0-43a9-b026-cc9b1d91c47a'
const NOW = new Date('2026-11-21T18:40:00.000Z')
const NO_COUNTS = { upNext: 0, planNotFinished: 0, done: 0 }

const planned = (number: number) => ({ number, title: `PR ${number}` }) as PlannedPr

const CLAIM: Claim = { repo: 'playola-radio/playola', design: '014-recorded-shows', base: 'develop', startedAt: '2026-11-21T18:00:00.000Z', prs: [planned(1), planned(2)], runId: RUN }

function event(type: LoggedEvent['type'], at: string, pr?: number, runId = RUN): LoggedEvent {
  return { id: '00000000-0000-4000-8000-000000000001', runId, at, repo: CLAIM.repo, design: CLAIM.design, type, ...(pr && { pr }) }
}

function report(number: number, extra: Partial<PrReport> = {}): PrReport {
  return { state: 'implemented', number, attempts: 1, branch: `b${number}`, worktree: '/w', commits: [], problems: [], implementation: { status: 'done', summary: '', checks: [], blockers: [] }, ...extra }
}

function watched(extra: Partial<WatchedRepo> = {}, reports: Record<number, PrReport> = {}): WatchedRepo {
  return { claim: CLAIM, report: (number) => reports[number] ?? null, exitCode: null, building: false, counts: NO_COUNTS, lastProgressAt: null, ...extra }
}

const MERGED_1 = report(1, { pullRequest: { number: 811, url: 'https://github.com/playola-radio/playola/pull/811' }, review: { state: 'merged', rounds: [], answered: [], problems: [] } })
const OPEN_2 = report(2, { pullRequest: { number: 812, url: 'https://github.com/playola-radio/playola/pull/812' } })

test('the status list is the six statuses in the order the page sorts them', () => {
  assert.deepEqual(CATALOG.statuses.map((status) => [status.key, status.label, status.shortLabel, status.role]), [
    ['needs_you', 'Needs you', 'You', 'attention'],
    ['stopped', 'Stopped', 'Stopped', 'failure'],
    ['no_progress', 'No progress', 'Quiet', 'quiet'],
    ['waiting_for_greptile', 'Waiting for Greptile', 'Greptile', 'active'],
    ['running', 'Running', 'Running', 'active'],
    ['done', 'Done', 'Done', 'complete'],
  ])
})

test('a build implementing its first PR is running at the first stage', () => {
  const events = [event('design claimed', '2026-11-21T18:00:00.000Z'), event('pr started', '2026-11-21T18:01:00.000Z', 1)]
  const [build] = snapshot([watched()], events, NOW).builds
  assert.deepEqual(build, {
    runId: RUN,
    repo: 'playola-radio/playola',
    designNumber: '014',
    designName: 'Recorded shows',
    status: 'running',
    stages: ['Implement', 'Review gate', 'PR open', 'Reviewers', 'Merge'],
    currentStage: 0,
    reason: 'Implementing.',
    pr: { position: 1, total: 2, number: null, url: null },
    lastEventAt: '2026-11-21T18:01:00.000Z',
  })
})

test('the current PR is the first one not merged, and its pull request is linked', () => {
  const events = [event('pr merged', '2026-11-21T18:10:00.000Z', 1), event('pr opened', '2026-11-21T18:30:00.000Z', 2)]
  const [build] = snapshot([watched({}, { 1: MERGED_1, 2: OPEN_2 })], events, NOW).builds
  assert.equal(build.currentStage, 2)
  assert.deepEqual(build.pr, { position: 2, total: 2, number: 812, url: 'https://github.com/playola-radio/playola/pull/812' })
})

test('a PR whose reviews are all answered needs the owner', () => {
  const events = [event('pr merged', '2026-11-21T18:10:00.000Z', 1), event('pr waiting on owner', '2026-11-21T18:34:04.801Z', 2)]
  const [build] = snapshot([watched({}, { 1: MERGED_1, 2: OPEN_2 })], events, NOW).builds
  assert.deepEqual([build.status, build.currentStage, build.reason], ['needs_you', 4, 'Reviews answered. Ready for you to merge.'])
})

test('a PR waiting for the review bot to review its latest push reads Waiting for Greptile, not Needs you', () => {
  const events = [event('review round', '2026-11-21T18:30:00.000Z', 2), event('pr waiting on review bot', '2026-11-21T18:32:00.000Z', 2)]
  const [build] = snapshot([watched({}, { 1: MERGED_1, 2: OPEN_2 })], events, NOW).builds
  assert.deepEqual([build.status, build.currentStage, build.reason], ['waiting_for_greptile', 3, 'Waiting for Greptile to review the latest push.'])
})

test("a review bot whose check stalls for over an hour shows no progress, not Waiting for Greptile forever", () => {
  const events = [event('review round', '2026-11-21T17:20:00.000Z', 2), event('pr waiting on review bot', '2026-11-21T17:22:00.000Z', 2)]
  const [build] = snapshot([watched({}, { 1: MERGED_1, 2: OPEN_2 })], events, NOW).builds
  assert.deepEqual([build.status, build.currentStage], ['no_progress', 3])
})

test('a PR the bot starts reviewing again no longer needs the owner', () => {
  const events = [event('pr waiting on owner', '2026-11-21T18:34:00.000Z', 2), event('review started', '2026-11-21T18:35:00.000Z', 2)]
  const [build] = snapshot([watched({}, { 1: MERGED_1, 2: OPEN_2 })], events, NOW).builds
  assert.deepEqual([build.status, build.currentStage], ['running', 3])
})

test('a rejected push leaves the build at the stage it was in', () => {
  const events = [event('review round', '2026-11-21T18:34:00.000Z', 2), event('git push failed', '2026-11-21T18:35:00.000Z', 2)]
  const [build] = snapshot([watched({}, { 1: MERGED_1, 2: OPEN_2 })], events, NOW).builds
  assert.equal(build.currentStage, 3)
  assert.equal(build.stages[build.currentStage], 'Reviewers')
})

test('a build with nothing new for over an hour shows no progress and for how long', () => {
  const events = [event('pr started', '2026-11-21T17:30:00.000Z', 1)]
  const [build] = snapshot([watched()], events, NOW).builds
  assert.deepEqual([build.status, build.reason], ['no_progress', 'Implementing. Nothing new for 1 h 10 min.'])
})

test('a whole number of hours reads without minutes', () => {
  const events = [event('pr started', '2026-11-21T16:40:00.000Z', 1)]
  assert.equal(snapshot([watched()], events, NOW).builds[0].reason, 'Implementing. Nothing new for 2 h.')
})

test('a build quiet by event gap but still writing its trace is running, not stalled', () => {
  const events = [event('pr started', '2026-11-21T17:30:00.000Z', 1)]
  const [build] = snapshot([watched({ lastProgressAt: '2026-11-21T18:38:00.000Z' })], events, NOW).builds
  assert.deepEqual([build.status, build.reason], ['running', 'Implementing.'])
})

test('a build quiet by event gap whose trace has also gone silent shows no progress', () => {
  const events = [event('pr started', '2026-11-21T17:30:00.000Z', 1)]
  const [build] = snapshot([watched({ lastProgressAt: '2026-11-21T18:30:00.000Z' })], events, NOW).builds
  assert.deepEqual([build.status, build.reason], ['no_progress', 'Implementing. Nothing new for 1 h 10 min.'])
})

test('a repo the watcher paused is stopped, with the exit code and the first problem, even while waiting on the owner', () => {
  const events = [event('pr needs attention', '2026-11-21T18:30:00.000Z', 1), event('pr waiting on owner', '2026-11-21T18:31:00.000Z', 1)]
  const stuck = report(1, { state: 'needs attention', problems: ['Check failed: npm test', 'Blocked: no access'] })
  const [build] = snapshot([watched({ exitCode: 2 }, { 1: stuck })], events, NOW).builds
  assert.deepEqual([build.status, build.reason], ['stopped', 'factory build exited 2; it tries again in 30 min. Check failed: npm test'])
})

test('an owner blocker on a paused repo needs you, pointing at marge or the PR branch, never the base; other exits stay stopped', () => {
  const events = [event('pr needs attention', '2026-11-21T18:30:00.000Z', 1)]
  const blocked = report(1, { state: 'needs attention', problems: ['Blocked: x'], implementation: { status: 'blocked', summary: '', checks: [], blockers: ['needs owner: the voice model file'] } })
  const [needs] = snapshot([watched({ exitCode: 3 }, { 1: blocked })], events, NOW).builds
  assert.deepEqual([needs.status, needs.currentStage, needs.reason], ['needs_you', 0, `Needs you — once it is handled, answer on marge saying what was done (or commit the design's Answers.md in the factory's worktree for b1): needs owner: the voice model file`])
  assert.deepEqual([needs.ownerBlocker?.design, needs.ownerBlocker?.pr], [CLAIM.design, 1])
  assert.match(needs.ownerBlocker?.question ?? '', /^\*\*Once it is handled, answer on marge .*needs owner: the voice model file\*\*\n\n---\n\n# The raw details\n\n## What stopped it\n\n- Blocked: x/)
  for (const exitCode of [1, 2]) {
    const [stopped] = snapshot([watched({ exitCode }, { 1: blocked })], events, NOW).builds
    assert.equal(stopped.status, 'stopped')
    assert.equal('ownerBlocker' in stopped, false)
  }
})

test('a gate stopped at its round limit needs you, asks how to go on, and can be answered on marge', () => {
  const events = [event('gate stopped at round limit', '2026-11-21T18:30:00.000Z', 1)]
  const finding = (severity: 'P1' | 'P3', where: string) => ({ id: 'B1', severity, where, problem: 'a link slips past the filter' })
  const rounds = [1, 2, 3].map((round) => ({ round, verdict: 'not clean' as const, excessAudited: true, findings: [finding('P1', 'links.py:90'), finding('P3', 'links.py:50')] }))
  const stuck = report(1, { gate: { state: 'stopped at round limit', rounds, problems: [] } })
  const [build] = snapshot([watched({ exitCode: 3 }, { 1: stuck })], events, NOW).builds
  assert.equal(build.status, 'needs_you')
  assert.equal(build.currentStage, 1)
  assert.equal(build.reason, 'Needs you — the review gate is stuck after 3 rounds with 1 blocking finding (links.py:90). Read the briefing and answer on marge with how to go on: ship it as is, take a different approach, or say what to focus on.')
  assert.deepEqual([build.ownerBlocker?.design, build.ownerBlocker?.pr], [CLAIM.design, 1])
  const question = build.ownerBlocker?.question ?? ''
  assert.match(question, /^\*\*The review gate is stuck/)
  assert.match(question, /## Open findings \(round 3\)\n\n#### B1 \[P1\] `links\.py:90`\n\na link slips past the filter/)
  assert.match(question, /## Minor findings from the same round, which do not block\n\n#### B1 \[P3\] `links\.py:50`/)
  assert.match(question, /### Round 1: not clean/)
})

test("the write-up carries the PR's briefing ahead of the raw details, and is cut at the report server's limit", () => {
  const finding = { id: 'B1', severity: 'P1' as const, where: 'links.py:90', problem: 'x'.repeat(MAX_QUESTION_CHARS) }
  const rounds = [{ round: 1, verdict: 'not clean' as const, excessAudited: true, findings: [finding] }]
  const stuck = report(1, { ownerBrief: '## Recommendation\n\nShip it.', gate: { state: 'stopped at round limit', rounds, problems: [] } })
  const question = snapshot([watched({ exitCode: 3 }, { 1: stuck })], [], NOW).builds[0].ownerBlocker?.question ?? ''
  assert.match(question, /\*\*\n\n---\n\n## Recommendation\n\nShip it\.\n\n---\n\n# The raw details/)
  assert.equal(question.length, MAX_QUESTION_CHARS)
  assert.match(question, /cut here: the rest is in the PR report on the factory\._$/)
})

test('the owner blocker names the current PR of the plan', () => {
  const blocked = report(2, { state: 'needs attention', implementation: { status: 'blocked', summary: '', checks: [], blockers: ['needs owner: a key'] } })
  const [build] = snapshot([watched({ exitCode: 3 }, { 1: MERGED_1, 2: blocked })], [], NOW).builds
  assert.deepEqual([build.ownerBlocker?.design, build.ownerBlocker?.pr], [CLAIM.design, 2])
})

test('only a build parked on an owner blocker carries one', () => {
  const waiting = [event('pr waiting on owner', '2026-11-21T18:34:04.801Z', 2)]
  const [reviewed] = snapshot([watched({}, { 1: MERGED_1, 2: OPEN_2 })], waiting, NOW).builds
  assert.equal(reviewed.status, 'needs_you')
  assert.equal('ownerBlocker' in reviewed, false)
})

test('a build running on a paused repo shows its stage, not the exit that paused it', () => {
  const events = [event('pr needs attention', '2026-11-21T18:20:00.000Z', 1), event('pr implemented', '2026-11-21T18:35:00.000Z', 1)]
  const [build] = snapshot([watched({ exitCode: 2, building: true }, { 1: report(1) })], events, NOW).builds
  assert.deepEqual([build.status, build.currentStage, build.reason], ['running', 1, 'In the review gate.'])
})

test('a build running on a paused repo is not held as needing you by the owner blocker it is answering', () => {
  const events = [event('pr needs attention', '2026-11-21T18:30:00.000Z', 1)]
  const blocked = report(1, { state: 'needs attention', implementation: { status: 'blocked', summary: '', checks: [], blockers: ['needs owner: the voice model file'] } })
  assert.equal(snapshot([watched({ exitCode: 3, building: true }, { 1: blocked })], events, NOW).builds[0].status, 'running')
})

test('a paused repo whose report moved on but has no build running is still stopped', () => {
  const events = [event('pr implemented', '2026-11-21T18:35:00.000Z', 1)]
  assert.equal(snapshot([watched({ exitCode: 2 }, { 1: report(1) })], events, NOW).builds[0].status, 'stopped')
})

test('a review fix that failed stays at the reviewers stage', () => {
  const events = [event('review round', '2026-11-21T18:30:00.000Z', 1), event('pr needs attention', '2026-11-21T18:31:00.000Z', 1)]
  assert.equal(snapshot([watched({ exitCode: 1 })], events, NOW).builds[0].currentStage, 3)
})

test('a reason is one line of at most 300 characters', () => {
  const stuck = report(1, { problems: [`line one\nline two ${'x'.repeat(400)}`] })
  const { reason } = snapshot([watched({ exitCode: 1 }, { 1: stuck })], [], NOW).builds[0]
  assert.equal(reason.length, 300)
  assert.doesNotMatch(reason, /\n/)
})

test('a paused repo with nothing claimed has no row', () => {
  assert.deepEqual(snapshot([watched({ claim: null, exitCode: 1 })], [], NOW).builds, [])
})

test('a design finished in the last day stays on the page as done, with every PR counted', () => {
  const other = '3f0e2a51-7b8c-4d2e-9a61-0c5d8e7f1b24'
  const events = [
    event('pr merged', '2026-11-20T20:00:00.000Z', 3, other),
    event('design finished', '2026-11-20T20:00:01.000Z', undefined, other),
    event('design finished', '2026-11-20T18:00:00.000Z', undefined, '11111111-2222-4333-8444-555555555555'),
  ]
  const { builds } = snapshot([watched({ claim: null })], events, NOW)
  assert.deepEqual(builds, [{
    runId: other,
    repo: 'playola-radio/playola',
    designNumber: '014',
    designName: 'Recorded shows',
    status: 'done',
    stages: ['Implement', 'Review gate', 'PR open', 'Reviewers', 'Merge'],
    currentStage: 4,
    reason: 'Every PR merged.',
    pr: { position: 3, total: 3, number: null, url: null },
    lastEventAt: '2026-11-20T20:00:01.000Z',
  }])
})

test('the design counts are added up across repos', () => {
  const repos = [watched({ counts: { upNext: 1, planNotFinished: 2, done: 3 } }), watched({ claim: null, counts: { upNext: 4, planNotFinished: 0, done: 5 } })]
  assert.deepEqual(snapshot(repos, [], NOW).counts, { upNext: 5, planNotFinished: 2, done: 8 })
})

test("a repo's designs are counted from its base view, leaving out the one being built", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-counts-'))
  for (const name of ['001-first', '002-second', '003-third']) {
    const dir = path.join(repo, 'factory', 'ready', name)
    fs.mkdirSync(path.join(dir, 'screenshots'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'screenshots', 'a--default.png'), 'png')
    fs.writeFileSync(path.join(dir, 'Design.md'), '![a](screenshots/a--default.png)\n\n## Done when\n\n- [ ] it works\n')
  }
  const pr = { number: 1, title: 'feature: it', goal: 'g', changes: ['c'], tests: ['t'], dependsOn: [], screenshots: ['a--default.png'], doneWhen: [1], hard: false }
  for (const number of ['001', '002']) recordApprovedPlan(repo, readDesign(repo, number), { summary: 's', prs: [pr] })
  fs.mkdirSync(path.join(repo, 'factory', 'done', '000-zero'), { recursive: true })
  fs.writeFileSync(path.join(repo, 'factory', 'done', 'README.md'), 'not a design')
  assert.deepEqual(countDesigns(repo, '001-first'), { upNext: 1, planNotFinished: 1, done: 1 })
})

test('a repo with no base view yet counts nothing', () => {
  assert.deepEqual(countDesigns(path.join(os.tmpdir(), 'factory-no-such-view'), undefined), NO_COUNTS)
})

test("scoring an earlier PR neither moves the build nor hides that it is stalled", () => {
  const events = [event('pr merged', '2026-11-21T17:00:00.000Z', 1), event('gate started', '2026-11-21T17:30:00.000Z', 2)]
  const build = (log: LoggedEvent[]) => snapshot([watched({}, { 1: MERGED_1, 2: OPEN_2 })], log, NOW).builds[0]
  const scored = build([...events, event('pr scored', '2026-11-21T18:35:00.000Z', 1)])
  assert.deepEqual([scored.status, scored.currentStage, scored.lastEventAt], ['no_progress', 1, '2026-11-21T17:30:00.000Z'])
  assert.deepEqual(scored, build(events))
})

test('scoring the PR a build is on leaves it at its stage', () => {
  const events = [event('pr merged', '2026-11-21T18:30:00.000Z', 2), event('pr scored', '2026-11-21T18:35:00.000Z', 2)]
  assert.equal(snapshot([watched({}, { 1: MERGED_1, 2: OPEN_2 })], events, NOW).builds[0].currentStage, 4)
})

test('a finished design scored later is still done, as of when it finished', () => {
  const events = [event('pr merged', '2026-11-21T18:10:00.000Z', 1), event('design finished', '2026-11-21T18:11:00.000Z'), event('pr scored', '2026-11-21T18:35:00.000Z', 1)]
  const { builds } = snapshot([watched({ claim: null })], events, NOW)
  assert.deepEqual(builds.map(({ status, lastEventAt }) => [status, lastEventAt]), [['done', '2026-11-21T18:11:00.000Z']])
})
