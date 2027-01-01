import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { abandon, acquireLock, finish, lockHeld, LowDiskError, repoIdFromRemote, startOrResume } from '../lib/build.ts'
import type { World } from '../lib/build.ts'
import { readDesign } from '../lib/design.ts'
import { runGate } from '../lib/gate.ts'
import { MAX_BOT_WAIT_POLLS, watchPr } from '../lib/review.ts'
import { recordApprovedPlan } from '../lib/readiness.ts'
import { answersHash, buildDesign, buildNextPr, DEMO_OFF, NEEDS_OWNER, ownerBlocker, pullRequestTitle, recordingPushFailures, waitsOnOwner } from '../lib/implement.ts'
import { DEFAULT_MODEL } from '../lib/agents.ts'
import { REVIEW_BOTS } from '../lib/repoConfig.ts'
import type { RepoConfig, RiskFactor } from '../lib/repoConfig.ts'
import { DEFAULT_ACTOR } from '../lib/settings.ts'
import type { GithubActor } from '../lib/settings.ts'
import { BUILTIN_MIGRATION_FACTOR, BUILTIN_RISK_FACTORS, riskFactorsTripped } from '../lib/risk.ts'
import { realWorkshop } from '../lib/workshop.ts'
import type { BreakFinding, ExcessFinding, MergedPullRequest, PullRequestState, ReviewItem, Workshop } from '../lib/workshop.ts'
import { diskStore } from '../lib/store.ts'
import type { Claim, FixWave, Implementation, PrReport, PublishedEvidence, ReviewWave } from '../lib/store.ts'
import type { PlannedPr } from '../lib/types.ts'

const GB = 1024 ** 3

// A workshop that fails any call, to prove a disk-space guard refuses before it reaches any agent step.
const neverUsed = new Proxy({}, { get: () => () => { throw new Error('the workshop was used despite a full disk') } }) as Workshop

// Pins the free-space floor for a test so an inherited FACTORY_MIN_FREE_GB cannot change its result.
function pinFloor(t: import('node:test').TestContext, gb: string) {
  const previous = process.env.FACTORY_MIN_FREE_GB
  process.env.FACTORY_MIN_FREE_GB = gb
  t.after(() => {
    if (previous === undefined) delete process.env.FACTORY_MIN_FREE_GB
    else process.env.FACTORY_MIN_FREE_GB = previous
  })
}

const ONE_PR: PlannedPr[] = [{ number: 1, title: 'feature: do the thing', goal: 'goal', changes: ['c'], tests: ['t'], dependsOn: [], screenshots: ['a--default.png'], doneWhen: [1], hard: false }]

// A two-PR plan over a design with two checklist items and two screenshots, one assigned to each PR.
const TWO_PRS: DesignOptions = {
  screenshots: ['a--default.png', 'b--default.png'],
  doneWhen: ['first outcome', 'second outcome'],
  prs: [
    { number: 1, title: 'feature: do the thing', goal: 'goal', changes: ['c'], tests: ['t'], dependsOn: [], screenshots: ['a--default.png'], doneWhen: [1], hard: false },
    { number: 2, title: 'feature: do the next thing', goal: 'goal', changes: ['c'], tests: ['t'], dependsOn: [1], screenshots: ['b--default.png'], doneWhen: [2], hard: false },
  ],
}

interface DesignOptions {
  screenshots?: string[]
  doneWhen?: string[]
  prs?: PlannedPr[]
}

function addDesign(repo: string, name: string, planned: boolean, design: DesignOptions = {}) {
  const screenshots = design.screenshots ?? ['a--default.png']
  const doneWhen = design.doneWhen ?? ['first outcome']
  const dir = path.join(repo, 'factory', 'ready', name)
  fs.mkdirSync(path.join(dir, 'screenshots'), { recursive: true })
  for (const shot of screenshots) fs.writeFileSync(path.join(dir, 'screenshots', shot), 'png')
  const images = screenshots.map((shot) => `![${shot}](screenshots/${shot})`).join('\n')
  const checklist = doneWhen.map((item) => `- [ ] ${item}`).join('\n')
  fs.writeFileSync(path.join(dir, 'Design.md'), `${images}\n\n## Done when\n\n${checklist}\n`)
  if (!planned) return
  recordApprovedPlan(repo, readDesign(repo, name.slice(0, 3)), { summary: 'summary', prs: design.prs ?? ONE_PR })
}

function setup(designs: [string, boolean][], branches: string[] = [], design: DesignOptions = {}) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-build-'))
  fs.mkdirSync(path.join(repo, 'factory', 'ready'), { recursive: true })
  for (const [name, planned] of designs) addDesign(repo, name, planned, design)
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-home-'))
  const world: World = {
    store: diskStore(home),
    repoId: 'owner/app',
    remoteBranches: (prefix) => branches.filter((branch) => branch.startsWith(prefix)),
    now: () => '2026-11-17T00:00:00.000Z',
    freeSpace: () => Number.POSITIVE_INFINITY,
  }
  const eventLines = () => fs.readFileSync(path.join(home, 'events.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  const events = () => eventLines().map((event) => event.type)
  return { repo, world, events, eventLines }
}

test('starts the lowest-numbered design and lists its PRs', () => {
  const { repo, world, events } = setup([['002-second', true], ['001-first', true]])
  const report = startOrResume(repo, world, 'develop')
  assert.equal(report.state, 'started')
  assert.equal(report.state === 'started' && report.design, '001-first')
  assert.equal(report.state === 'started' && report.claim.prs.length, 1)
  assert.deepEqual(events(), ['design claimed'])
})

test('running it again reports the same design instead of starting another', () => {
  const { repo, world, events } = setup([['001-first', true], ['002-second', true]])
  startOrResume(repo, world, 'develop')
  const again = startOrResume(path.join(repo, '.'), { ...world }, 'develop')
  assert.equal(again.state, 'already in progress')
  assert.equal(again.state === 'already in progress' && again.design, '001-first')
  assert.deepEqual(events(), ['design claimed'])
})

test('does not skip past a design that has no finished plan', () => {
  const { repo, world } = setup([['001-first', false], ['002-second', true]])
  const report = startOrResume(repo, world, 'develop')
  assert.equal(report.state, 'not buildable')
  assert.equal(report.state === 'not buildable' && report.design, '001-first')
  assert.equal(world.store.claimFor('owner/app'), null)
})

test('refuses when GitHub already has factory branches for the design', () => {
  const { repo, world } = setup([['001-first', true]], ['factory/001-first/pr-1'])
  const report = startOrResume(repo, world, 'develop')
  assert.equal(report.state, 'refused')
  assert.equal(world.store.claimFor('owner/app'), null)
})

test('reports nothing to build when factory/ready is empty', () => {
  const { repo, world } = setup([])
  assert.deepEqual(startOrResume(repo, world, 'develop'), { state: 'nothing to build' })
})

test('refuses to claim a design when the disk is nearly full, in a run of its own', (t) => {
  pinFloor(t, '20')
  const { repo, world, events, eventLines } = setup([['001-first', true]])
  world.freeSpace = () => 2 * GB
  assert.throws(() => startOrResume(repo, world, 'develop'), LowDiskError)
  assert.equal(world.store.claimFor('owner/app'), null)
  assert.deepEqual(events(), ['build refused for space'])
  assert.match(eventLines()[0].runId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
})

test('a design claimed again after abandoning starts a new run', () => {
  const { repo, world, eventLines } = setup([['001-first', true]])
  startOrResume(repo, world, 'develop')
  abandon(world)
  startOrResume(repo, world, 'develop')
  const [claimed, abandoned, claimedAgain] = eventLines()
  assert.equal(abandoned.runId, claimed.runId)
  assert.notEqual(claimedAgain.runId, claimed.runId)
})

test('a full disk does not stop a build that has nothing to build', () => {
  const { repo, world } = setup([])
  world.freeSpace = () => 1 * GB
  assert.deepEqual(startOrResume(repo, world, 'develop'), { state: 'nothing to build' })
})

test('abandoning frees the repo for the next build', () => {
  const { repo, world, events } = setup([['001-first', true]])
  startOrResume(repo, world, 'develop')
  assert.deepEqual(abandon(world), { state: 'abandoned', design: '001-first', deleteBeforeBuildingAgain: [] })
  assert.equal(startOrResume(repo, world, 'develop').state, 'started')
  assert.deepEqual(events(), ['design claimed', 'design abandoned', 'design claimed'])
})

test('abandoning names the branches left on GitHub', () => {
  const { repo, world } = setup([['001-first', true]])
  startOrResume(repo, world, 'develop')
  const report = abandon({ ...world, remoteBranches: () => ['factory/001-first/pr-1'] })
  assert.deepEqual(report, { state: 'abandoned', design: '001-first', deleteBeforeBuildingAgain: ['factory/001-first/pr-1'] })
})

test('a build is not resumed once its plan has changed', () => {
  const { repo, world } = setup([['001-first', true]])
  const started = startOrResume(repo, world, 'develop')
  assert.equal(started.state, 'started')
  world.store.release('owner/app')
  world.store.claim({ ...(started as { claim: Claim }).claim, prs: [] })
  const again = startOrResume(repo, world, 'develop')
  assert.match(again.state === 'refused' ? again.reasons[0] : '', /plan changed after this build started/)
})

test('a second claim on the same repo is rejected', () => {
  const { world } = setup([])
  const claim = { repo: 'owner/app', design: '001-first', base: 'develop', startedAt: 'now', prs: [] }
  world.store.claim(claim)
  assert.throws(() => world.store.claim({ ...claim, design: '002-second' }), /already has a design in progress: 001-first/)
})

test('the repository is identified the same way from either kind of address', () => {
  assert.equal(repoIdFromRemote('git@github.com:owner/app.git'), 'owner/app')
  assert.equal(repoIdFromRemote('https://github.com/owner/app'), 'owner/app')
})

const DEFAULT_CONFIG: RepoConfig = { approver: 'briankeane', reviewBot: REVIEW_BOTS.greptile, skills: [], autoMerge: false, riskFactors: [] }

function workshopWithGitHubResponse(response: object, config = DEFAULT_CONFIG, actor = DEFAULT_ACTOR) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-gh-'))
  const gh = path.join(bin, 'gh')
  fs.writeFileSync(gh, `#!/usr/bin/env node
require('node:fs').appendFileSync(require('node:path').join(__dirname, 'calls'), JSON.stringify({ args: process.argv.slice(2), token: process.env.GH_TOKEN }) + '\\n')
if (process.argv[2] === 'auth') process.stdout.write('token-of-' + process.argv[process.argv.indexOf('--user') + 1])
else process.stdout.write(process.env.FACTORY_GH_RESPONSE)
`)
  fs.chmodSync(gh, 0o755)
  const previousPath = process.env.PATH
  const previousResponse = process.env.FACTORY_GH_RESPONSE
  process.env.PATH = `${bin}:${previousPath}`
  process.env.FACTORY_GH_RESPONSE = JSON.stringify(response)
  const workshop = realWorkshop('/tmp/repo', 'owner/app', '/tmp/worktrees', '/tmp/runs', 'model', config, actor)
  const calls = () => fs.readFileSync(path.join(bin, 'calls'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { args: string[]; token?: string })
  return {
    workshop,
    posted: () => calls().map(({ args }) => args).filter((args) => args[0] === 'pr'),
    // The accounts gh was asked for a token of.
    usersAsked: () => [...new Set(calls().filter(({ args }) => args[0] === 'auth').map(({ args }) => args[args.indexOf('--user') + 1]))],
    // The tokens every other gh call was made with.
    tokensUsed: () => [...new Set(calls().filter(({ args }) => args[0] !== 'auth').map(({ token }) => token))],
    restore() {
      process.env.PATH = previousPath
      if (previousResponse === undefined) delete process.env.FACTORY_GH_RESPONSE
      else process.env.FACTORY_GH_RESPONSE = previousResponse
    },
  }
}

function githubResponse(overrides: Record<string, unknown> = {}) {
  return { data: { repository: { pullRequest: {
    state: 'OPEN', headRefOid: 'abc', mergeable: 'MERGEABLE',
    reviews: { nodes: [] }, comments: { nodes: [] }, reviewThreads: { nodes: [] },
    commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [] } } } }] },
    ...overrides,
  } } } }
}

test('startup failures and stale checks fail the pull request', { concurrency: false }, () => {
  const { workshop, restore } = workshopWithGitHubResponse(githubResponse({
    commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [
      { name: 'boot', status: 'COMPLETED', conclusion: 'STARTUP_FAILURE' },
      { name: 'old', status: 'COMPLETED', conclusion: 'STALE' },
    ] } } } }] },
  }))
  try {
    const state = workshop.pullRequestState(8)
    assert.equal(state.checks, 'failed')
    assert.deepEqual(state.failedChecks, ['boot', 'old'])
  } finally {
    restore()
  }
})

test('owner reviews and comments keep their globally unique IDs', { concurrency: false }, () => {
  const owner = { login: 'briankeane' }
  const { workshop, restore } = workshopWithGitHubResponse(githubResponse({
    reviews: { nodes: [{ id: 'review-id', databaseId: 5, author: owner, state: 'COMMENTED', body: 'review', commit: { oid: 'abc' } }] },
    comments: { nodes: [{ id: 'comment-id', databaseId: 5, author: owner, body: 'comment' }] },
  }))
  try {
    assert.deepEqual(workshop.pullRequestState(8).items.map((item) => item.id), ['comment-id', 'review-id'])
  } finally {
    restore()
  }
})

// What the factory makes of one pull request on GitHub, in a repo with this config.
function stateOf(overrides: Record<string, unknown>, config?: RepoConfig, actor?: GithubActor): PullRequestState {
  const { workshop, restore } = workshopWithGitHubResponse(githubResponse(overrides), config, actor)
  try {
    return workshop.pullRequestState(8)
  } finally {
    restore()
  }
}
const by = (login: string) => ({ author: { login } })
const SOMEONE: RepoConfig = { ...DEFAULT_CONFIG, approver: 'someone' }
const NO_BOT: RepoConfig = { ...DEFAULT_CONFIG, reviewBot: null }

for (const [config, login, approved] of [[SOMEONE, 'someone', true], [SOMEONE, 'SomeOne', true], [SOMEONE, 'briankeane', false], [DEFAULT_CONFIG, 'briankeane', true], [DEFAULT_CONFIG, 'someone', false]] as const) {
  test(`with approver ${config.approver}, an approval by ${login} ${approved ? 'approves' : 'does not approve'} the PR`, { concurrency: false }, () => {
    const review = { id: 'r', ...by(login), state: 'APPROVED', body: '', commit: { oid: 'abc' } }
    assert.equal(stateOf({ reviews: { nodes: [review] } }, config).approved, approved)
  })
}

test("the repo's approver's threads, comments and reviews are the owner's, and nobody else's are", { concurrency: false }, () => {
  const thread = (login: string) => ({ id: `thread by ${login}`, isResolved: false, path: 'a.ts', line: 1, comments: { nodes: [{ id: 'c', ...by(login), body: 'why?' }] } })
  const comment = (login: string) => ({ id: `comment by ${login}`, ...by(login), body: 'rename it' })
  const review = (login: string) => ({ id: `review by ${login}`, ...by(login), state: 'COMMENTED', body: 'see below', commit: { oid: 'abc' } })
  const byEach = (make: (login: string) => object) => ({ nodes: [make('someone'), make('SomeOne'), make('briankeane')] })
  const { items } = stateOf({ reviewThreads: byEach(thread), comments: byEach(comment), reviews: byEach(review) }, SOMEONE)
  assert.deepEqual(items.map((item) => [item.id, item.fromOwner]), [
    ['thread by someone', true],
    ['thread by SomeOne', true],
    ['thread by briankeane', false],
    ['comment by someone', true],
    ['comment by SomeOne', true],
    ['review by someone', true],
    ['review by SomeOne', true],
  ])
})

const engagedThread = (comments: [string, string][], isResolved = false) => ({
  id: 'T', isResolved, path: 'a.ts', line: 1, comments: { nodes: comments.map(([login, body], index) => ({ id: `c${index}`, ...by(login), body })) },
})

test('the owner has engaged once they commented, reviewed, or spoke in any thread, however it ended up', { concurrency: false }, () => {
  const engaged = (overrides: Record<string, unknown>) => stateOf(overrides).ownerEngaged
  assert.equal(engaged({ comments: { nodes: [{ id: 'c', ...by('briankeane'), body: 'rename it' }] } }), true)
  assert.equal(engaged({ reviews: { nodes: [{ id: 'r', ...by('briankeane'), state: 'CHANGES_REQUESTED', body: '', commit: { oid: 'abc' } }] } }), true)
  assert.equal(engaged({ reviewThreads: { nodes: [engagedThread([['briankeane', 'why?']], true)] } }), true)
  assert.equal(engaged({ reviewThreads: { nodes: [engagedThread([['briankeane', 'why?'], ['marge-watson', 'because']])] } }), true)
  assert.deepEqual(stateOf({ reviewThreads: { nodes: [engagedThread([['briankeane', 'why?'], ['marge-watson', 'because']])] } }).items, [])
})

test('the owner has not engaged when only the bot and the author have spoken', { concurrency: false }, () => {
  assert.equal(stateOf({
    comments: { nodes: [{ id: 'c', ...by('greptile-apps'), body: 'Confidence Score: 5/5' }, { id: 'd', ...by('marge-watson'), body: 'done' }] },
    reviewThreads: { nodes: [engagedThread([['greptile-apps', 'nit'], ['marge-watson', 'fixed']], true)] },
  }).ownerEngaged, false)
  assert.equal(stateOf({}).ownerEngaged, false)
})

test('a truncated review history is treated as possible owner engagement (constraint 4)', { concurrency: false }, () => {
  assert.equal(stateOf({ reviews: { pageInfo: { hasPreviousPage: true }, nodes: [] } }).ownerEngaged, true)
  assert.equal(stateOf({ comments: { pageInfo: { hasPreviousPage: true }, nodes: [] } }).ownerEngaged, true)
  assert.equal(stateOf({ reviewThreads: { pageInfo: { hasNextPage: true }, nodes: [] } }).ownerEngaged, true)
  assert.equal(stateOf({ reviewThreads: { nodes: [{ id: 'T', isResolved: true, path: 'a', line: 1, comments: { pageInfo: { hasNextPage: true }, nodes: [{ id: 'c', ...by('greptile-apps'), body: 'nit' }] } }] } }).ownerEngaged, true)
})

test('the PR base, base commit, and draft flag are reported', { concurrency: false }, () => {
  assert.equal(stateOf({ baseRefName: 'develop' }).base, 'develop')
  assert.equal(stateOf({ baseRefOid: 'deadbeef' }).baseOid, 'deadbeef')
  assert.equal(stateOf({ isDraft: true }).draft, true)
  assert.equal(stateOf({}).draft, false)
})

test('mergeability is unknown until GitHub has computed it (constraint 10)', { concurrency: false }, () => {
  assert.equal(stateOf({ mergeable: 'UNKNOWN' }).mergeKnown, false)
  assert.equal(stateOf({ mergeable: 'MERGEABLE' }).mergeKnown, true)
})

test('a change-request from any human is reported, but not one from the bot (constraint 11)', { concurrency: false }, () => {
  const changes = (login: string) => ({ reviews: { nodes: [{ id: 'r', ...by(login), state: 'CHANGES_REQUESTED', body: '', commit: { oid: 'abc' } }] } })
  assert.equal(stateOf(changes('someone')).humanChangesRequested, true)
  assert.equal(stateOf(changes('briankeane')).humanChangesRequested, true)
  assert.equal(stateOf(changes('greptile-apps')).humanChangesRequested, false)
  assert.equal(stateOf({}).humanChangesRequested, false)
})

test("reviewBotReviewedHead is true only when the bot's own check has finished and passed on the head (constraints 3, 8)", { concurrency: false }, () => {
  const greptileCheck = (conclusion: string | null, status = 'COMPLETED') => ({
    commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [{ name: 'Greptile Review', status, conclusion }] } } } }] },
  })
  assert.equal(stateOf(greptileCheck('SUCCESS')).reviewBotReviewedHead, true)
  assert.equal(stateOf(greptileCheck('NEUTRAL')).reviewBotReviewedHead, true)
  assert.equal(stateOf(greptileCheck('FAILURE')).reviewBotReviewedHead, false)
  assert.equal(stateOf(greptileCheck('SKIPPED')).reviewBotReviewedHead, false) // a skipped check is not a completed review
  assert.equal(stateOf(greptileCheck(null, 'IN_PROGRESS')).reviewBotReviewedHead, false)
  assert.equal(stateOf({}).reviewBotReviewedHead, false) // no bot check present
  assert.equal(stateOf(greptileCheck('SUCCESS'), NO_BOT).reviewBotReviewedHead, false) // repo has no bot
})

test('reviewBotPending is true until the bot has a finished check on the head', { concurrency: false }, () => {
  const greptileCheck = (conclusion: string | null, status = 'COMPLETED') => ({
    commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [{ name: 'Greptile Review', status, conclusion }] } } } }] },
  })
  assert.equal(stateOf({}).reviewBotPending, true) // the bot's check has not appeared on the head yet
  assert.equal(stateOf(greptileCheck(null, 'IN_PROGRESS')).reviewBotPending, true)
  assert.equal(stateOf(greptileCheck('SUCCESS')).reviewBotPending, false)
  assert.equal(stateOf(greptileCheck('SKIPPED')).reviewBotPending, false) // finished without a review: none is coming
  assert.equal(stateOf({}, NO_BOT).reviewBotPending, false) // repo has no bot
})

test('a completed check with no conclusion counts as failed, not passed (constraint 8 allowlist)', { concurrency: false }, () => {
  const { checks, failedChecks } = stateOf({
    commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [{ name: 'mystery', status: 'COMPLETED', conclusion: null }] } } } }] },
  })
  assert.equal(checks, 'failed')
  assert.deepEqual(failedChecks, ['mystery'])
})

test('changedPaths lists only the PR own changes against origin/<base>', () => {
  const { clone } = cliSetup(['develop'], (repo) => addDesign(repo, '001-first', true))
  const git = (...args: string[]) => execFileSync('git', ['-C', clone, ...args])
  git('checkout', '-qb', 'feature')
  fs.mkdirSync(path.join(clone, 'db', 'migrations'), { recursive: true })
  fs.writeFileSync(path.join(clone, 'db', 'migrations', '001.sql'), 'x')
  fs.writeFileSync(path.join(clone, 'b.txt'), 'b')
  git('add', '-A')
  git('-c', 'user.name=T', '-c', 'user.email=t@example', 'commit', '-qm', 'change')
  // The base moves on after the branch was cut, and only origin has the new commit
  git('checkout', '-q', 'develop')
  fs.writeFileSync(path.join(clone, 'base-only.txt'), 'x')
  git('add', '-A')
  git('-c', 'user.name=T', '-c', 'user.email=t@example', 'commit', '-qm', 'base moves on')
  git('push', '-q', 'origin', 'develop')
  git('checkout', '-q', 'feature')
  git('branch', '-qD', 'develop')
  const workshop = realWorkshop(clone, 'owner/app', '/tmp/worktrees', '/tmp/runs', 'model', DEFAULT_CONFIG, OTHER_BOT)
  assert.deepEqual(workshop.changedPaths(clone, 'develop').sort(), ['b.txt', 'db/migrations/001.sql'])
})

test('remoteBaseOid fetches the base branch and returns its current tip on origin', () => {
  const { clone } = cliSetup(['develop'], (repo) => addDesign(repo, '001-first', true))
  const git = (...args: string[]) => execFileSync('git', ['-C', clone, ...args], { encoding: 'utf8' })
  // The base moves on at origin after the local checkout last saw it.
  git('checkout', '-q', 'develop')
  fs.writeFileSync(path.join(clone, 'base-moved.txt'), 'x')
  git('add', '-A')
  git('-c', 'user.name=T', '-c', 'user.email=t@example', 'commit', '-qm', 'base moves on')
  const newTip = git('rev-parse', 'HEAD').trim()
  git('push', '-q', 'origin', 'develop')
  // Make the local origin/develop ref stale so only a fetch can see the new tip.
  git('update-ref', 'refs/remotes/origin/develop', 'HEAD~1')
  const workshop = realWorkshop(clone, 'owner/app', '/tmp/worktrees', '/tmp/runs', 'model', DEFAULT_CONFIG, OTHER_BOT)
  assert.equal(workshop.remoteBaseOid('develop'), newTip)
})

test('changedPaths returns a non-ASCII filename unquoted, so a risk glob still matches it', () => {
  const { clone } = cliSetup(['develop'], (repo) => addDesign(repo, '001-first', true))
  const git = (...args: string[]) => execFileSync('git', ['-C', clone, ...args])
  git('checkout', '-qb', 'feature')
  fs.mkdirSync(path.join(clone, 'migrations'), { recursive: true })
  fs.writeFileSync(path.join(clone, 'migrations', 'é.sql'), 'x')
  git('add', '-A')
  git('-c', 'user.name=T', '-c', 'user.email=t@example', 'commit', '-qm', 'migration with accent')
  const workshop = realWorkshop(clone, 'owner/app', '/tmp/worktrees', '/tmp/runs', 'model', DEFAULT_CONFIG, OTHER_BOT)
  const paths = workshop.changedPaths(clone, 'develop')
  assert.deepEqual(paths, ['migrations/é.sql'])
  assert.equal(riskFactorsTripped(paths, workshop.riskFactors()).length, 1)
})

test('changedPaths lists a rename by both source and destination, so moving a file out of a risk area is seen', () => {
  const { clone } = cliSetup(['develop'], (repo) => addDesign(repo, '001-first', true))
  const git = (...args: string[]) => execFileSync('git', ['-C', clone, ...args])
  fs.mkdirSync(path.join(clone, 'db', 'migrations'), { recursive: true })
  fs.writeFileSync(path.join(clone, 'db', 'migrations', '001.sql'), 'a\nb\nc\nd\n')
  git('add', '-A')
  git('-c', 'user.name=T', '-c', 'user.email=t@example', 'commit', '-qm', 'add migration')
  git('push', '-q', 'origin', 'develop')
  git('checkout', '-qb', 'feature')
  git('mv', path.join('db', 'migrations', '001.sql'), path.join('db', '001.sql'))
  git('add', '-A')
  git('-c', 'user.name=T', '-c', 'user.email=t@example', 'commit', '-qm', 'move migration out')
  const workshop = realWorkshop(clone, 'owner/app', '/tmp/worktrees', '/tmp/runs', 'model', DEFAULT_CONFIG, OTHER_BOT)
  const paths = workshop.changedPaths(clone, 'develop')
  assert.ok(paths.includes('db/migrations/001.sql'), `expected the source path, got ${JSON.stringify(paths)}`)
  assert.equal(riskFactorsTripped(paths, workshop.riskFactors()).length, 1)
})

test('autoMergeEnabled and riskFactors come from config', () => {
  const factor = { name: 'billing', paths: ['billing/**'] }
  const workshop = realWorkshop('/tmp/repo', 'owner/app', '/tmp/worktrees', '/tmp/runs', 'model', { ...DEFAULT_CONFIG, autoMerge: false, riskFactors: [factor] }, OTHER_BOT)
  assert.equal(workshop.autoMergeEnabled(), false)
  assert.deepEqual(workshop.riskFactors(), [...BUILTIN_RISK_FACTORS, factor])
  assert.equal(realWorkshop('/tmp/repo', 'owner/app', '/tmp/worktrees', '/tmp/runs', 'model', { ...DEFAULT_CONFIG, autoMerge: true }, OTHER_BOT).autoMergeEnabled(), true)
})

const GREPTILE_FAILED = {
  comments: { nodes: [{ id: 'old', ...by('greptile-apps'), body: 'Confidence Score: 5/5' }, { id: 'new', ...by('greptile-apps'), body: 'Confidence Score: 2/5' }, { id: 'other', ...by('someone'), body: 'Confidence Score: 4/5' }] },
  commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [{ name: 'Greptile Review', status: 'COMPLETED', conclusion: 'FAILURE' }] } } } }] },
}

test("by default Greptile's failed check is not counted and its latest score is read", { concurrency: false }, () => {
  const { checks, failedChecks, reviewBotScore } = stateOf(GREPTILE_FAILED)
  assert.deepEqual([checks, failedChecks, reviewBotScore], ['passed', [], 2])
})

test('in a repo with no review bot every failed check is counted and no score is read', { concurrency: false }, () => {
  const { checks, failedChecks, reviewBotScore } = stateOf(GREPTILE_FAILED, NO_BOT)
  assert.deepEqual([checks, failedChecks, reviewBotScore], ['failed', ['Greptile Review'], null])
})

test('a PR the review bot has not scored has no score', { concurrency: false }, () => {
  assert.equal(stateOf({}).reviewBotScore, null)
  assert.equal(stateOf({ comments: { nodes: [{ id: 'c', ...by('greptile-apps'), body: 'Looking at this now.' }] } }).reviewBotScore, null)
})

test("another review is asked for with the review bot's own comment", { concurrency: false }, () => {
  const { workshop, posted, restore } = workshopWithGitHubResponse({})
  try {
    workshop.requestReview(8)
    assert.deepEqual(posted(), [['pr', 'comment', '8', '-R', 'owner/app', '--body', '@greptile review this']])
  } finally {
    restore()
  }
})

test('a repo with no review bot cannot be asked to review again', { concurrency: false }, () => {
  const { workshop, restore } = workshopWithGitHubResponse({}, NO_BOT)
  try {
    assert.throws(() => workshop.requestReview(8), /no review bot/)
  } finally {
    restore()
  }
})

const OTHER_BOT: GithubActor = { login: 'other-bot', name: 'Other Bot', email: 'bot@example.com' }

for (const [actor, waiting] of [[undefined, 'other-bot'], [OTHER_BOT, 'marge-watson']] as const) {
  test(`acting as ${actor?.login ?? 'marge-watson'}, only a thread whose last comment is by someone else is an item`, { concurrency: false }, () => {
    const thread = (login: string) => ({ id: login, isResolved: false, path: 'a.ts', line: 1, comments: { nodes: [{ id: 'q', ...by('greptile-apps'), body: 'why?' }, { id: 'a', ...by(login), body: 'because' }] } })
    const { items } = stateOf({ reviewThreads: { nodes: [thread('other-bot'), thread('marge-watson')] } }, undefined, actor)
    assert.deepEqual(items.map((item) => item.id), [waiting])
  })
}

test("a login's case does not matter when the factory looks for its own comments", { concurrency: false }, () => {
  const thread = { id: 'T', isResolved: false, path: 'a.ts', line: 1, comments: { nodes: [{ id: 'a', ...by('Other-Bot'), body: 'because' }] } }
  assert.deepEqual(stateOf({ reviewThreads: { nodes: [thread] } }, undefined, OTHER_BOT).items, [])
})

for (const actor of [DEFAULT_ACTOR, OTHER_BOT]) {
  test(`acting as ${actor.login}, every gh call uses that account's token`, { concurrency: false }, () => {
    const { workshop, usersAsked, tokensUsed, restore } = workshopWithGitHubResponse(githubResponse(), DEFAULT_CONFIG, actor)
    try {
      workshop.pullRequestState(8)
      workshop.requestReview(8)
      assert.deepEqual(usersAsked(), [actor.login])
      assert.deepEqual(tokensUsed(), [`token-of-${actor.login}`])
    } finally {
      restore()
    }
  })
}

test('not being signed in as the bot account says which account', { concurrency: false }, () => {
  const workshop = realWorkshop('/tmp/repo', 'owner/app', '/tmp/worktrees', '/tmp/runs', 'model', DEFAULT_CONFIG, OTHER_BOT)
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-no-gh-'))
  const withGh = process.env.PATH
  process.env.PATH = empty
  try {
    assert.throws(() => workshop.pullRequestState(8), /gh is not signed in as other-bot\. .*sign in as other-bot/)
  } finally {
    process.env.PATH = withGh
  }
})

// A workshop acting as other-bot over a real checkout one commit ahead of origin/main, which moved on by one too.
function divergedCheckout() {
  const { clone } = cliSetup(['main'], (repo) => addDesign(repo, '001-first', true))
  const commit = (file: string) => {
    fs.writeFileSync(path.join(clone, file), file)
    execFileSync('git', ['-C', clone, 'add', '-A'])
    execFileSync('git', ['-C', clone, '-c', 'user.name=T', '-c', 'user.email=t@example', 'commit', '-qm', file])
  }
  commit('theirs')
  execFileSync('git', ['-C', clone, 'push', '-q', 'origin', 'HEAD:main'])
  execFileSync('git', ['-C', clone, 'reset', '-q', '--hard', 'HEAD~1'])
  commit('ours')
  const workshop = realWorkshop(clone, 'owner/app', '/tmp/worktrees', '/tmp/runs', 'model', DEFAULT_CONFIG, OTHER_BOT)
  return { clone, workshop, log: (format: string) => execFileSync('git', ['-C', clone, 'log', '-1', `--format=${format}`], { encoding: 'utf8' }).trim() }
}
const OTHER_BOT_WROTE = 'Other Bot <bot@example.com> / Other Bot <bot@example.com>'

test("a clean merge of the base branch is the bot account's commit", () => {
  const { clone, workshop, log } = divergedCheckout()
  assert.equal(workshop.mergeBase(clone, 'main'), 'merged')
  assert.equal(log('%P').split(' ').length, 2)
  assert.equal(log('%an <%ae> / %cn <%ce>'), OTHER_BOT_WROTE)
})

test("an agent's commits are the bot account's", { concurrency: false }, async () => {
  const { clone, log } = divergedCheckout()
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-agent-'))
  const bin = path.join(tmp, 'bin')
  fs.mkdirSync(bin)
  fs.writeFileSync(path.join(bin, 'claude'), `#!/usr/bin/env node
require('node:child_process').execFileSync('git', ['commit', '--allow-empty', '-qm', 'built'])
console.log(JSON.stringify({ type: 'result', structured_output: {} }))
`, { mode: 0o755 })
  const workshop = realWorkshop(clone, 'owner/app', path.join(tmp, 'worktrees'), path.join(tmp, 'run'), 'model', DEFAULT_CONFIG, OTHER_BOT)
  const home = path.join(tmp, 'home')
  fs.mkdirSync(path.join(home, '.claude', 'hooks'), { recursive: true })
  fs.writeFileSync(path.join(home, '.claude', 'hooks', 'destructive-guard'), '#!/bin/sh\n', { mode: 0o755 })
  const { PATH: previousPath, HOME: previousHome } = process.env
  process.env.PATH = `${bin}:${previousPath}`
  process.env.HOME = home
  try {
    await workshop.implement(clone, 'prompt', 'implement')
  } finally {
    process.env.PATH = previousPath
    process.env.HOME = previousHome
  }
  assert.equal(log('%s / %an <%ae> / %cn <%ce>'), `built / ${OTHER_BOT_WROTE}`)
})

test("moving a design to done is the bot account's commit", () => {
  const { clone, workshop, log } = divergedCheckout()
  assert.equal(workshop.markDesignBuilt(clone, '001-first'), true)
  assert.equal(log('%an <%ae> / %cn <%ce>'), OTHER_BOT_WROTE)
})

test('install preserves an existing factory command', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-install-'))
  const command = path.join(home, '.local', 'bin', 'factory')
  fs.mkdirSync(path.dirname(command), { recursive: true })
  fs.writeFileSync(command, 'mine')
  const output = execFileSync('bash', [path.resolve(import.meta.dirname, '..', 'install.sh')], { encoding: 'utf8', env: { ...process.env, HOME: home } })
  assert.equal(fs.readFileSync(command, 'utf8'), 'mine')
  assert.match(output, /SKIP \(not a symlink\).*factory/)
})

test('uninstall removes the factory command linked into this repository', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-uninstall-'))
  const command = path.join(home, '.local', 'bin', 'factory')
  fs.mkdirSync(path.dirname(command), { recursive: true })
  fs.symlinkSync(path.resolve(import.meta.dirname, '..', 'bin', 'factory.ts'), command)
  execFileSync('bash', [path.resolve(import.meta.dirname, '..', 'uninstall.sh')], { env: { ...process.env, HOME: home } })
  assert.equal(fs.existsSync(command), false)
})

const DONE: Implementation = { status: 'done', summary: 'built', checks: [{ command: 'make lint', passed: true }], blockers: [] }

async function buildPr(options: { result?: Implementation; uncommitted?: string[]; commits?: string[]; worktree?: string; whileImplementing?: (worktree: string) => void; merge?: 'merged' | 'conflicts'; breaks?: (BreakFinding[] | 'fails' | 'limited' | 'throttled')[]; excess?: ExcessFinding[][]; fix?: Partial<FixWave>; lines?: { added: number; deleted: number }; github?: Partial<PullRequestState>[]; answer?: Partial<ReviewWave>; answerAction?: 'fixed' | 'declined' | 'answered'; reRecords?: boolean; evidence?: (PublishedEvidence | null)[]; publish?: Workshop['publishEvidence']; design?: DesignOptions; merged?: Record<string, MergedPullRequest | null>; changedPaths?: string[]; autoMerge?: boolean; riskFactors?: RiskFactor[]; answers?: string; brief?: string | 'fails' } = {}) {
  const { repo, world, events, eventLines } = setup([['001-first', true]], [], options.design)
  const started = startOrResume(repo, world, 'feature/x')
  assert.equal(started.state, 'started')
  if (started.state !== 'started') throw new Error('not started')
  const prompts: string[] = []
  const merges: string[] = []
  const reviews: string[] = []
  const auditPrompts: string[] = []
  const fixPrompts: string[] = []
  const briefPrompts: string[] = []
  const opened: { branch: string; base: string; title: string; body: string }[] = []
  const mergedLookups: string[] = []
  // Each look at GitHub sees the next state; the last one repeats. With none given, the owner has approved.
  const github = [...(options.github ?? [{ approved: true }])]
  const reviewPrompts: string[] = []
  const replies: { id: string; body: string; resolved: boolean }[] = []
  const did = { pushed: 0, reReviews: 0, merged: 0, mergedHeads: [] as (string | undefined)[], waits: 0, evidencePosts: 0, changesScreens: [] as boolean[], discarded: null as null | { worktree: string; branch: string; base: string } }
  const steps: string[] = []
  // Each publish finds the next recording; with none left, the PR has no evidence.
  const evidence = [...(options.evidence ?? [])]
  let head = 'abc'
  const workshop: Workshop = {
    prepareWorktree: () => options.worktree ?? repo,
    mergeBase: (_worktree, base) => {
      merges.push(base)
      return options.merge ?? 'merged'
    },
    implement: async (worktree, prompt) => {
      prompts.push(prompt)
      options.whileImplementing?.(worktree)
      return options.result ?? DONE
    },
    breakIt: async (_worktree, prompt) => {
      const round = reviews.push(prompt)
      const findings = options.breaks?.[round - 1] ?? []
      if (findings === 'fails') throw new Error('outside-voice died')
      if (findings === 'limited') throw new Error("outside-voice ended with 1:  You've hit your usage limit. Try again at 3:05 PM.")
      if (findings === 'throttled') throw new Error('outside-voice ended with 1:  429 Too Many Requests')
      return { findings }
    },
    auditExcess: async (_worktree, prompt) => {
      const round = auditPrompts.push(prompt)
      return { findings: options.excess?.[round - 1] ?? [] }
    },
    fix: async (_worktree, prompt) => {
      fixPrompts.push(prompt)
      const ids = [...prompt.matchAll(/\*\*([BE]\d+)\*\*/g)].map((match) => match[1])
      const wave = { summary: 'fixed', dispositions: ids.map((id) => ({ id, action: 'fixed' as const, reason: '' })), checks: [], blockers: [], ...options.fix }
      if (wave.dispositions.some((disposition) => disposition.action === 'fixed')) head = `gate-fix-${fixPrompts.length}`
      return wave
    },
    briefOwner: async (_worktree, prompt) => {
      briefPrompts.push(prompt)
      if (options.brief === 'fails') throw new Error('claude died')
      return { brief: options.brief ?? '## What this PR does\n\nThe thing.' }
    },
    head: () => head,
    changedPaths: () => options.changedPaths ?? [],
    remoteBaseOid: () => 'base-sha',
    autoMergeEnabled: () => options.autoMerge ?? false,
    riskFactors: () => options.riskFactors ?? [BUILTIN_MIGRATION_FACTOR],
    linesChanged: () => options.lines ?? { added: 5, deleted: 5 },
    commitMessages: () => options.commits ?? ['add the thing'],
    uncommittedFiles: () => options.uncommitted ?? [],
    markDesignBuilt: () => steps.push('design marked built') === 1,
    designAwaitingDone: (design) => fs.existsSync(path.join(repo, 'factory', 'ready', design)),
    // Answers are read through the PR's worktree, so a call without one sees none.
    ownerAnswers: (_design, worktree) => (worktree ? options.answers ?? null : null),
    openPullRequest: (_worktree, branch, base, title, body) => {
      steps.push('opened')
      opened.push({ branch, base, title, body })
      return { number: 7, url: 'https://github.com/owner/app/pull/7' }
    },
    mergedPullRequest: (branch) => {
      mergedLookups.push(branch)
      return options.merged?.[branch] ?? null
    },
    evidenceStamp: () => (options.reRecords ? String(reviewPrompts.length) : 'same'),
    publishEvidence: (worktree, number, changesScreens) => {
      did.evidencePosts += 1
      did.changesScreens.push(changesScreens)
      steps.push('evidence published')
      if (options.publish) return options.publish(worktree, number, changesScreens)
      return evidence.shift() ?? null
    },
    pullRequestState: () => ({ state: 'open', head, base: started.claim.base, baseOid: 'base-sha', approved: false, conflicts: false, mergeKnown: true, draft: false, checks: 'passed', failedChecks: [], reviewBotScore: null, reviewBotReviewedHead: true, reviewBotPending: false, humanChangesRequested: false, items: [], ownerEngaged: false, ...(github.length > 1 ? github.shift() : github[0]) }),
    answerReview: async (_worktree, prompt) => {
      reviewPrompts.push(prompt)
      const action = options.answerAction ?? 'fixed'
      if (action === 'fixed') head = `fix-${reviewPrompts.length}`
      const ids = [...prompt.matchAll(/\*\*(R\d+)\*\*/g)].map((match) => match[1])
      return { summary: 'answered', replies: ids.map((id) => ({ id, action, reply: `reply to ${id}` })), checks: [], blockers: [], ...options.answer }
    },
    push: () => void (did.pushed += 1),
    acknowledge: (item) => void steps.push(`eyes on ${item.id}`),
    reply: (_number, item, body, resolved) => void replies.push({ id: item.id, body, resolved }),
    requestReview: () => void (did.reReviews += 1),
    merge: (_number, observedHead?: string) => {
      did.merged += 1
      did.mergedHeads.push(observedHead)
    },
    discardWorktree: (worktree, branch, base) => {
      did.discarded = { worktree, branch, base }
      steps.push('discarded')
    },
    wait: async () => void (did.waits += 1),
  }
  const build = () => buildNextPr(started.claim.prs, started.claim, world, workshop)
  return { repo, report: await build(), build, prompts, merges, events, eventLines, claim: started.claim, world, workshop, mergedLookups, reviews, auditPrompts, fixPrompts, briefPrompts, opened, audited: () => auditPrompts.length, reviewPrompts, replies, did, steps, design: () => buildDesign(started.claim.prs, started.claim, world, workshop) }
}

test('the first PR is implemented on its own branch from the plan section', async () => {
  const { report, prompts, events } = await buildPr()
  assert.equal(report.state, 'implemented')
  assert.equal(report.state === 'implemented' && report.branch, 'factory/001-first/pr-1')
  assert.match(prompts[0], /PR 1, "feature: do the thing"/)
  assert.match(prompts[0], /cut from `feature\/x`/)
  assert.deepEqual(events(), ['design claimed', 'pr started', 'pr implemented', 'gate started', 'gate clean', 'pr opened', 'pr merged'])
})

test('every event of a build carries its run id, through to finishing', async () => {
  const { eventLines, claim, world } = await buildPr()
  finish(world)
  assert.match(claim.runId, /^[0-9a-f-]{36}$/)
  assert.deepEqual(new Set(eventLines().map((event) => event.runId)), new Set([claim.runId]))
})

test('each step that ends with a PR report keeps a copy of the report as it was then', async () => {
  const { eventLines, world } = await buildPr()
  const withReports = eventLines().filter((event) => event.artifactId)
  assert.deepEqual(withReports.map((event) => event.type), ['pr implemented', 'gate clean', 'pr opened', 'pr merged'])
  const body = (type: string) => world.store.artifact(withReports.find((event) => event.type === type).artifactId) as PrReport
  assert.equal(body('pr implemented').gate, undefined)
  assert.equal(body('gate clean').gate?.state, 'clean')
  assert.equal(body('pr opened').pullRequest?.number, 7)
  assert.equal(body('pr merged').review?.state, 'merged')
})

test('once every PR is merged nothing more is run', async () => {
  const { build, prompts, reviews, opened } = await buildPr()
  assert.deepEqual(await build(), { state: 'all PRs merged' })
  assert.deepEqual([prompts.length, reviews.length, opened.length], [1, 1, 1])
})

// The merged PR carries the title the factory opened it under — PR 1's planned title in the two-PR plan.
const MERGED_1: MergedPullRequest = { number: 16, url: 'https://github.com/owner/app/pull/16', title: 'feature: do the thing' }

test('a PR already merged on GitHub with no local record is skipped for the next one', async () => {
  const { report, prompts, world, mergedLookups } = await buildPr({ design: TWO_PRS, merged: { 'factory/001-first/pr-1': MERGED_1 } })
  assert.equal('branch' in report && report.branch, 'factory/001-first/pr-2')
  assert.match(prompts[0], /PR 2, "feature: do the next thing"/)
  // The implementer only ran for PR 2; PR 1 was never rebuilt.
  assert.equal(prompts.length, 1)
  // GitHub was asked about PR 1's deleted branch, and the merge was written back so the store now knows it.
  assert.ok(mergedLookups.includes('factory/001-first/pr-1'))
  const recorded = world.store.prReport('owner/app', 1)
  assert.equal(recorded?.review?.state, 'merged')
  assert.equal(recorded?.pullRequest?.number, 16)
})

test('rebuilding an abandoned partially-merged design skips the PR already merged on GitHub', async () => {
  const merged: Record<string, MergedPullRequest | null> = {}
  const { repo, report, world, workshop } = await buildPr({ design: TWO_PRS, merged })
  // PR 1 was built and merged in this first pass.
  assert.equal('branch' in report && report.branch, 'factory/001-first/pr-1')
  assert.equal('review' in report && report.review?.state, 'merged')
  // The owner rewrote the plan and abandoned the design, wiping the store; PR 1 stays merged on GitHub, branch gone.
  assert.equal(abandon(world).state, 'abandoned')
  merged['factory/001-first/pr-1'] = MERGED_1
  // Rebuilding re-claims the design with an empty store, then advances past the merged PR 1 to PR 2.
  const again = startOrResume(repo, world, 'feature/x')
  assert.equal(again.state, 'started')
  if (again.state !== 'started') throw new Error('not started')
  const next = await buildNextPr(again.claim.prs, again.claim, world, workshop)
  assert.equal('branch' in next && next.branch, 'factory/001-first/pr-2')
  assert.equal(world.store.prReport('owner/app', 1)?.review?.state, 'merged')
})

test('a PR the store already records as merged is not re-checked against GitHub', async () => {
  const { build, mergedLookups } = await buildPr()
  const before = mergedLookups.length
  assert.deepEqual(await build(), { state: 'all PRs merged' })
  // Selecting past a store-merged PR reads the store, adding no GitHub lookup.
  assert.equal(mergedLookups.length, before)
})

test('a merged PR whose title no longer matches the rewritten plan stops for the owner', async () => {
  // PR 1's branch is merged on GitHub under an old title; the plan was rewritten so PR 1 is now different work.
  const stale: MergedPullRequest = { number: 16, url: 'https://github.com/owner/app/pull/16', title: 'feature: the old plan 1' }
  const { report, prompts } = await buildPr({ design: TWO_PRS, merged: { 'factory/001-first/pr-1': stale } })
  assert.equal(report.state, 'stopped')
  assert.match(report.state === 'stopped' ? report.reason : '', /was rewritten after that PR merged/)
  // Nothing was built, and PR 1 was not silently recorded as done.
  assert.equal(prompts.length, 0)
})

test('an already-merged last PR stops for the owner instead of looping on a design never moved to done', async () => {
  // Both PRs of a (shortened) plan are already merged on GitHub, so the design was never moved to factory/done.
  const merged = {
    'factory/001-first/pr-1': { number: 16, url: 'https://github.com/owner/app/pull/16', title: 'feature: do the thing' },
    'factory/001-first/pr-2': { number: 17, url: 'https://github.com/owner/app/pull/17', title: 'feature: do the next thing' },
  }
  const { report, design } = await buildPr({ design: TWO_PRS, merged })
  assert.equal(report.state, 'stopped')
  assert.match(report.state === 'stopped' ? report.reason : '', /still in factory\/ready/)
  // The design loop sees a stop, not 'all PRs merged', so it will not finish-and-reclaim forever.
  assert.equal((await design()).state, 'stopped')
})

test('once the owner moves a fully-merged design to factory/done, the recovery finishes instead of looping', async () => {
  const merged = {
    'factory/001-first/pr-1': { number: 16, url: 'https://github.com/owner/app/pull/16', title: 'feature: do the thing' },
    'factory/001-first/pr-2': { number: 17, url: 'https://github.com/owner/app/pull/17', title: 'feature: do the next thing' },
  }
  const { repo, report, build } = await buildPr({ design: TWO_PRS, merged })
  // While the design is still in factory/ready the recovery stops for the owner.
  assert.equal(report.state, 'stopped')
  // The owner moves it to factory/done on the base, as the stop asked.
  fs.mkdirSync(path.join(repo, 'factory', 'done'), { recursive: true })
  fs.renameSync(path.join(repo, 'factory', 'ready', '001-first'), path.join(repo, 'factory', 'done', '001-first'))
  // Resuming the saved claim now finishes cleanly instead of hitting the same stop forever.
  assert.deepEqual(await build(), { state: 'all PRs merged' })
})

test('a PR that comes through the gate clean is opened into the base branch under its plan title', async () => {
  const { report, opened } = await buildPr({ breaks: [[{ severity: 'P3', where: 'App.swift:1', problem: 'rare' }]], fix: { dispositions: [{ id: 'B1', action: 'declined', reason: 'not worth the complexity' }] } })
  assert.deepEqual('pullRequest' in report && report.pullRequest, { number: 7, url: 'https://github.com/owner/app/pull/7' })
  assert.deepEqual([opened[0].branch, opened[0].base, opened[0].title], ['factory/001-first/pr-1', 'feature/x', 'feature: do the thing'])
  assert.match(opened[0].body, /built[\s\S]*factory\/ready\/001-first[\s\S]*0 findings fixed, 1 declined[\s\S]*B1 declined: not worth the complexity/)
})

test('a PR in a multi-PR plan is opened with its progress in the title', async () => {
  const { opened } = await buildPr({ design: TWO_PRS })
  assert.equal(opened[0].title, 'feature: do the thing (PR 1/2)')
})

test('a merged PR opened under a suffix with a different total still matches its plan title', async () => {
  // PR 1 merged as "(PR 1/3)" and the plan has since been shortened to two PRs.
  const suffixed: MergedPullRequest = { ...MERGED_1, title: 'feature: do the thing (PR 1/3)' }
  const { report } = await buildPr({ design: TWO_PRS, merged: { 'factory/001-first/pr-1': suffixed } })
  assert.equal('branch' in report && report.branch, 'factory/001-first/pr-2')
})

test('a merged PR with a suffix still stops when its plan title changed', async () => {
  const stale: MergedPullRequest = { ...MERGED_1, title: 'feature: the old plan 1 (PR 1/2)' }
  const { report } = await buildPr({ design: TWO_PRS, merged: { 'factory/001-first/pr-1': stale } })
  assert.equal(report.state, 'stopped')
})

test('a multi-PR plan title gets a progress suffix', () => {
  assert.equal(pullRequestTitle('chore: read pull request changes', 2, 5), 'chore: read pull request changes (PR 2/5)')
})

test('a single-PR plan title is left alone', () => {
  assert.equal(pullRequestTitle('feature: do the thing', 1, 1), 'feature: do the thing')
})

test('a title already ending in parentheses still gets the suffix after them', () => {
  assert.equal(pullRequestTitle('bugfix: stop duplicate emails (again)', 3, 4), 'bugfix: stop duplicate emails (again) (PR 3/4)')
})

test('a PR the gate did not pass is not opened', async () => {
  const p1 = [{ severity: 'P1' as const, where: 'App.swift:1', problem: 'crash' }]
  const { opened } = await buildPr({ breaks: [p1, p1, p1] })
  assert.deepEqual(opened, [])
})

test('a PR that passed the gate but was never opened is opened without being built or reviewed again', async () => {
  const { build, world, report, prompts, reviews, opened } = await buildPr()
  if (!('gate' in report)) throw new Error('not gated')
  const { pullRequest: _, review: __, ...unopened } = report
  world.store.savePrReport('owner/app', unopened)
  const again = await build()
  assert.equal('pullRequest' in again && again.pullRequest?.number, 7)
  assert.deepEqual([prompts.length, reviews.length, opened.length], [1, 1, 2])
})

const BLOCKED: Implementation = { status: 'blocked', summary: 'built all but the recording', checks: [{ command: 'make lint', passed: false }], blockers: ['no simulator login'] }

test('work the implementer left unfinished needs attention', async () => {
  const { report, prompts, merges } = await buildPr({ result: BLOCKED, uncommitted: [' M App.swift'], commits: ['wip\n\nCo-Authored-By: x'] })
  assert.equal(report.state, 'needs attention')
  assert.deepEqual(report.state === 'needs attention' && [report.attempts, report.problems], [1, [
    'Blocked: no simulator login',
    'Check failed: make lint',
    'A commit message has a Co-Authored-By line.',
    'Uncommitted changes:  M App.swift',
  ]])
  assert.match(prompts[0], /fresh checkout/)
  assert.deepEqual(merges, [])
})

test('building again finishes a PR that needs attention instead of starting it over', async () => {
  const { build, prompts, merges } = await buildPr({ result: BLOCKED })
  const second = await build()
  assert.equal(second.state === 'needs attention' && second.attempts, 2)
  assert.deepEqual(merges, ['feature/x'])
  assert.match(prompts[1], /already committed/)
  assert.match(prompts[1], /Blocked: no simulator login/)
  assert.match(prompts[1], /built all but the recording/)
  assert.match(prompts[1], /merged in cleanly/)
  assert.ok(prompts.every((prompt) => prompt.includes(DEMO_OFF)))
})

test('conflicts with the base branch are handed to the implementer to resolve', async () => {
  const { build, prompts } = await buildPr({ result: BLOCKED, merge: 'conflicts' })
  await build()
  assert.match(prompts[1], /left conflicts/)
})

test('after three attempts a PR waits on the owner, and a new answer grants three more', async () => {
  const { report, build, prompts, events, workshop, repo } = await buildPr({ result: BLOCKED })
  assert.equal(waitsOnOwner(report), false)
  await build()
  const third = await build()
  assert.equal(third.state, 'stopped')
  assert.equal(waitsOnOwner(third), true)
  assert.match(third.state === 'stopped' ? third.reason : '', /Implementing it failed 3 times\. Read the briefing and answer on marge with what to change/)
  assert.equal((await build()).state, 'stopped')
  assert.equal(prompts.length, 3)
  assert.equal(events().filter((type) => type === 'pr started').length, 3)
  workshop.ownerAnswers = (_design, worktree) => (worktree === repo ? 'Skip the simulator; the unit tests are enough.' : null)
  await build()
  assert.equal(prompts.length, 4)
  assert.match(prompts[3], /Skip the simulator/)
})

const DEMO_OFF_RESULT: Implementation = { ...BLOCKED, blockers: [`${DEMO_OFF} no stand-in for the GitHub App, /v1/reviews answers 503`] }

test('a demo env that does not turn the feature on stops the PR at once instead of retrying', async () => {
  const { report, build, prompts } = await buildPr({ result: DEMO_OFF_RESULT })
  assert.equal(report.state, 'stopped')
  assert.match(report.state === 'stopped' ? report.reason : '', /demo env does not enable this feature: no stand-in for the GitHub App/)
  assert.equal((await build()).state, 'stopped')
  assert.equal(prompts.length, 1)
})

const NEEDS_OWNER_RESULT: Implementation = { ...BLOCKED, blockers: [`${NEEDS_OWNER} the voice model file, only on your laptop`] }

test('ownerBlocker matches needs-owner and demo-off prefixes case-insensitively', () => {
  const blocked = (...blockers: string[]) => ({ implementation: { ...BLOCKED, blockers: ['other', ...blockers] } }) as PrReport
  assert.equal(ownerBlocker(blocked('Needs Owner:  the model file')), 'Needs Owner:  the model file')
  assert.equal(ownerBlocker(blocked(`${DEMO_OFF} no stand-in`)), `${DEMO_OFF} no stand-in`)
  assert.equal(ownerBlocker(blocked('needs owner:', 'needs owner: a value')), 'needs owner:; needs owner: a value')
  assert.equal(ownerBlocker(blocked('no simulator login')), null)
})

test('an owner blocker with unchanged answers stops without implementing or spending an attempt', async () => {
  const { report, build, prompts, world } = await buildPr({ result: NEEDS_OWNER_RESULT })
  assert.equal(report.state, 'stopped')
  assert.match(report.state === 'stopped' ? report.reason : '', /answer on marge .*Answers\.md in the factory's worktree for factory\/001-first\/pr-1\)/)
  assert.equal(waitsOnOwner(report), true)
  const again = await build()
  assert.equal(again.state, 'stopped')
  assert.equal(prompts.length, 1)
  assert.equal(world.store.prReport('owner/app', 1)?.attempts, 1)
})

test('a new Answers.md grants a fresh run even after the attempts ran out, and the implementer sees it', async () => {
  const { build, prompts, world, workshop, repo } = await buildPr({ result: NEEDS_OWNER_RESULT })
  const stored = world.store.prReport('owner/app', 1)
  if (!stored) throw new Error('no report')
  world.store.savePrReport('owner/app', { ...stored, attempts: 3 })
  workshop.ownerAnswers = (_design, worktree) => (worktree === repo ? 'The model is at s3://bucket/voice.bin' : null)
  const next = await build()
  assert.equal(prompts.length, 2)
  assert.match(prompts[1], /s3:\/\/bucket\/voice\.bin/)
  assert.match(prompts[1], /already committed/)
  assert.equal(next.state, 'stopped')
  const saved = world.store.prReport('owner/app', 1)
  assert.deepEqual([saved?.attempts, saved?.answersHash], [1, answersHash('The model is at s3://bucket/voice.bin')])
  assert.equal((await build()).state, 'stopped')
  assert.equal(prompts.length, 2)
})

test("the answers read through the PR's worktree reach the first prompt and are hashed onto the report", async () => {
  const { prompts, world } = await buildPr({ answers: 'use port 9000' })
  assert.match(prompts[0], /use port 9000/)
  assert.equal(world.store.prReport('owner/app', 1)?.answersHash, answersHash('use port 9000'))
})

test('an implementer that makes no commits or edits the design needs attention', async () => {
  const { report } = await buildPr({
    commits: [],
    whileImplementing: (worktree) => fs.appendFileSync(path.join(worktree, 'factory', 'ready', '001-first', 'Design.md'), 'changed\n'),
  })
  assert.deepEqual(report.state === 'needs attention' && report.problems, ['No commits were made.', 'The design folder or its plan was changed.'])
})

test('a base branch that does not hold the finished plan stops before any work', async () => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-empty-'))
  fs.mkdirSync(path.join(empty, 'factory', 'ready'), { recursive: true })
  await assert.rejects(buildPr({ worktree: empty }), /does not hold the finished plan for 001-first/)
})

const P1: BreakFinding = { severity: 'P1', where: 'App.swift:10', problem: 'crashes on an empty list' }
const P3: BreakFinding = { severity: 'P3', where: 'App.swift:20', problem: 'label is cut off' }
const EXTRA: ExcessFinding = { where: 'App.swift:30', delete: 'the unused cache.', breaks: 'nothing' }
const gateOf = (report: Awaited<ReturnType<typeof buildPr>>['report']) => {
  if (!('gate' in report) || !report.gate) throw new Error('no gate ran')
  return report.gate
}

test('a PR with no findings is clean after one round and no fix', async () => {
  const { report, fixPrompts } = await buildPr()
  assert.deepEqual([gateOf(report).state, gateOf(report).rounds.length, fixPrompts.length], ['clean', 1, 0])
})

test('minor findings get one small fix wave and no second review', async () => {
  const { report, reviews, fixPrompts } = await buildPr({ breaks: [[P3]], excess: [[EXTRA]] })
  assert.deepEqual([gateOf(report).state, reviews.length], ['clean', 1])
  assert.match(fixPrompts[0], /\*\*B1\*\* \[P3\] `App.swift:20`: label is cut off/)
  assert.match(fixPrompts[0], /\*\*E1\*\* \[excess\] `App.swift:30`: Delete: the unused cache. What breaks if deleted: nothing/)
})

test('a critical finding is fixed and the code is reviewed again', async () => {
  const { report, reviews, audited } = await buildPr({ breaks: [[P1], []] })
  assert.deepEqual([gateOf(report).state, gateOf(report).rounds.map((round) => round.verdict), reviews.length], ['clean', ['not clean', 'clean'], 2])
  assert.equal(audited(), 1)
})

test('excess is audited again only when the fixes added more than they removed', async () => {
  const { audited } = await buildPr({ breaks: [[P1], []], lines: { added: 40, deleted: 2 } })
  assert.equal(audited(), 2)
})

test('a large fix wave is reviewed again even when nothing critical was found', async () => {
  const { report, reviews } = await buildPr({ breaks: [[P3], []], lines: { added: 10, deleted: 90 } })
  assert.deepEqual([gateOf(report).state, reviews.length], ['clean', 2])
})

const stoppedGate = (world: Awaited<ReturnType<typeof buildPr>>['world']) => {
  const gate = world.store.prReport('owner/app', 1)?.gate
  if (!gate) throw new Error('no gate ran')
  return gate
}

test('a critical finding still there in the third round stops the gate and asks the owner how to go on', async () => {
  const { report, build, fixPrompts, reviews, events, world } = await buildPr({ breaks: [[P1], [P1], [P1]] })
  assert.equal(report.state, 'stopped')
  assert.equal(waitsOnOwner(report), true)
  assert.match(report.state === 'stopped' ? report.reason : '', /review gate is stuck after 3 rounds with 1 blocking finding \(App.swift:10\)\. Read the briefing and answer on marge with how to go on: ship it as is, take a different approach, or say what to focus on\./)
  assert.deepEqual([stoppedGate(world).state, stoppedGate(world).answersHash, fixPrompts.length], ['stopped at round limit', null, 2])
  assert.equal(events().at(-1), 'gate stopped at round limit')
  const again = await build()
  assert.equal(waitsOnOwner(again), true)
  assert.deepEqual([reviews.length, fixPrompts.length], [3, 2])
})

test("the owner's answer to a stopped gate settles its findings first, then gates again with fresh rounds, and opens the PR once clean", async () => {
  const { build, fixPrompts, reviews, opened, workshop, repo, world } = await buildPr({ breaks: [[P1], [P1], [P1], []] })
  workshop.ownerAnswers = (_design, worktree) => (worktree === repo ? 'Accept B1 as it is; empty lists never reach this screen.' : null)
  const next = await build()
  assert.equal(fixPrompts.length, 3)
  assert.match(fixPrompts[2], /asked the owner how to go on\.\nTheir answer is now in `factory\/ready\/001-first\/Answers\.md`/)
  assert.match(fixPrompts[2], /\*\*B1\*\* \[P1\] `App.swift:10`: crashes on an empty list/)
  assert.equal(reviews.length, 4)
  assert.equal(next.state, 'implemented')
  assert.equal(opened.length, 1)
  const gate = stoppedGate(world)
  assert.deepEqual([gate.state, gate.rounds.map((round) => [round.round, round.answered ?? false])], ['clean', [[1, false], [2, false], [3, false], [4, true], [5, false]]])
  assert.equal(gate.answersHash, answersHash('Accept B1 as it is; empty lists never reach this screen.'))
})

test("a gate that did not run after the owner's answer keeps the answered rounds, and does not settle them again", async () => {
  const { build, fixPrompts, opened, workshop, repo, world } = await buildPr({ breaks: [[P1], [P1], [P1], 'fails', 'fails', []] })
  workshop.ownerAnswers = (_design, worktree) => (worktree === repo ? 'Accept B1 as it is.' : null)
  await build()
  assert.deepEqual([stoppedGate(world).state, fixPrompts.length], ['did not run', 3])
  await build()
  assert.equal(fixPrompts.length, 3)
  const gate = stoppedGate(world)
  assert.deepEqual([gate.state, gate.rounds.map((round) => [round.round, round.answered ?? false])], ['clean', [[1, false], [2, false], [3, false], [4, true], [5, false]]])
  assert.match(opened[0].body, /Clean after 5 rounds/)
})

test('a gate that stops again after an answer asks again, and waits for the next answer', async () => {
  const { build, fixPrompts, reviews, workshop, repo, world } = await buildPr({ breaks: [[P1], [P1], [P1], [P1], [P1], [P1]] })
  workshop.ownerAnswers = (_design, worktree) => (worktree === repo ? 'Try a stricter parser.' : null)
  const next = await build()
  assert.equal(waitsOnOwner(next), true)
  assert.deepEqual([stoppedGate(world).state, stoppedGate(world).rounds.length, reviews.length, fixPrompts.length], ['stopped at round limit', 7, 6, 5])
  await build()
  assert.deepEqual([reviews.length, fixPrompts.length], [6, 5])
})

test('a gate stopped before answers were hashed onto it goes by the answers the implementer saw', async () => {
  const { build, fixPrompts, world, workshop, repo } = await buildPr({ breaks: [[P1], [P1], [P1], []], answers: 'use port 9000' })
  const saved = world.store.prReport('owner/app', 1)!
  const { answersHash: _, ...legacy } = saved.gate!
  world.store.savePrReport('owner/app', { ...saved, gate: legacy })
  assert.equal(waitsOnOwner(await build()), true)
  assert.equal(fixPrompts.length, 2)
  workshop.ownerAnswers = (_design, worktree) => (worktree === repo ? 'use port 9000\n\nShip it as is.' : null)
  await build()
  assert.equal(fixPrompts.length, 3)
})

test('a stop for the owner is briefed once, from every detail recorded, and the briefing is kept on the report', async () => {
  const { build, briefPrompts, world } = await buildPr({ breaks: [[P1], [P1], [P1]], brief: '## Recommendation\n\nShip it.' })
  assert.equal(briefPrompts.length, 1)
  assert.match(briefPrompts[0], /\*\*The work:\*\* PR 1, "/)
  assert.match(briefPrompts[0], /## Open findings \(round 3\)\n\n#### B1 \[P1\] `App.swift:10`\n\ncrashes on an empty list/)
  assert.match(briefPrompts[0], /### Round 1: not clean\n\nFound:\n\n- B1 \[P1\] `App.swift:10`: crashes on an empty list\n\nThe fix \(5 lines added, 5 deleted\): fixed\n\n- B1 fixed/)
  assert.equal(world.store.prReport('owner/app', 1)?.ownerBrief, '## Recommendation\n\nShip it.')
  await build()
  assert.equal(briefPrompts.length, 1)
})

test('a briefing that cannot be written still stops for the owner, and is tried again on the next check', async () => {
  const { report, build, briefPrompts, world } = await buildPr({ breaks: [[P1], [P1], [P1]], brief: 'fails' })
  assert.equal(waitsOnOwner(report), true)
  assert.equal(world.store.prReport('owner/app', 1)?.ownerBrief, undefined)
  await build()
  assert.equal(briefPrompts.length, 2)
})

test("a gate run again on the owner's answer drops the old briefing, and a new stop is briefed afresh", async () => {
  const { build, briefPrompts, workshop, repo, world } = await buildPr({ breaks: [[P1], [P1], [P1], [P1], [P1], [P1]] })
  workshop.ownerAnswers = (_design, worktree) => (worktree === repo ? 'Try a stricter parser.' : null)
  await build()
  assert.equal(briefPrompts.length, 2)
  assert.match(briefPrompts[1], /### Round 4: the findings above it settled again with your answer/)
  assert.ok(world.store.prReport('owner/app', 1)?.ownerBrief)
})

test('a gate that did not run is tried again rather than waiting on the owner', async () => {
  const { report } = await buildPr({ breaks: ['fails', 'fails'] })
  assert.equal(waitsOnOwner(report), false)
})

test('a review pass that fails twice is never reported as clean, and the next build runs the gate again', async () => {
  const { report, build, prompts } = await buildPr({ breaks: ['fails', 'fails', []] })
  assert.equal(gateOf(report).state, 'did not run')
  assert.match(gateOf(report).problems[0], /break-it pass failed twice in round 1: outside-voice died/)
  assert.equal(gateOf(await build()).state, 'clean')
  assert.equal(prompts.length, 1)
})

test('a review pass that fails once is tried again', async () => {
  const { report } = await buildPr({ breaks: ['fails', []] })
  assert.equal(gateOf(report).state, 'clean')
})

test('a review pass that hits the outside model usage limit is not tried again and says so', async () => {
  const { report, reviews } = await buildPr({ breaks: ['limited'] })
  assert.equal(reviews.length, 1)
  assert.equal(gateOf(report).state, 'did not run')
  assert.match(gateOf(report).problems[0], /break-it pass hit the outside model's usage limit in round 1 — try again after it resets: .*Try again at 3:05 PM/)
})

test('a review pass turned away for sending too many requests is not tried again either', async () => {
  const { report, reviews } = await buildPr({ breaks: ['throttled'] })
  assert.deepEqual([reviews.length, gateOf(report).problems[0].includes('usage limit')], [1, true])
})

const gateAgain = (built: Awaited<ReturnType<typeof buildPr>>, changes: { workshop?: Partial<Workshop>; claim?: Partial<Claim> } = {}) =>
  runGate(built.claim.prs[0], { ...built.claim, ...changes.claim }, built.world.store.prReport('owner/app', 1)!, built.world, { ...built.workshop, ...changes.workshop })

test('a gate run again on the same commit reuses both reviews instead of paying for them twice', async () => {
  const built = await buildPr({ breaks: [[P3]] })
  const again = await gateAgain(built, { workshop: { head: () => 'abc' } })
  assert.deepEqual([built.reviews.length, built.audited()], [1, 1])
  assert.deepEqual(again.rounds[0].findings, gateOf(built.report).rounds[0].findings)
  assert.equal(built.events().filter((type) => type === 'gate pass cached').length, 2)
})

test('a round on a commit left unchanged because every finding was declined is reviewed afresh, not replayed', async () => {
  const { report, reviews } = await buildPr({ breaks: [[P1], []], fix: { dispositions: [{ id: 'B1', action: 'declined', reason: 'not a bug' }] } })
  assert.deepEqual([gateOf(report).state, reviews.length], ['clean', 2])
})

test('a finding declined in one round is named in later reviews so neither pass raises it again', async () => {
  const { reviews, auditPrompts } = await buildPr({
    breaks: [[P1], []],
    excess: [[EXTRA], []],
    lines: { added: 40, deleted: 2 },
    fix: { dispositions: [{ id: 'B1', action: 'declined', reason: 'the spec requires it' }, { id: 'E1', action: 'declined', reason: 'it is load-bearing' }] },
  })
  // The first round's reviews carry no prior declines.
  assert.doesNotMatch(reviews[0], /declined earlier/i)
  assert.doesNotMatch(auditPrompts[0], /declined earlier/i)
  // The second round's reviews name both the declined bug and the declined excess item with their reasons,
  // so the break-it and excess passes do not raise them a second time.
  assert.match(reviews[1], /App\.swift:10[\s\S]*the spec requires it/)
  assert.match(auditPrompts[1], /App\.swift:30[\s\S]*it is load-bearing/)
})

test('with nothing declined the review prompt is unchanged, so a resumed clean gate keeps its cached reviews', async () => {
  const { reviews } = await buildPr()
  // No blank line creeps in where the declined block would go: the prompt, and so its cache key, is byte-for-byte
  // what it was before the block existed.
  assert.ok(reviews[0].includes('Report only what you verified in the code.\nAn empty list is a claim'))
})

test('a resumed gate seeds declines from the saved report so a cached pass keeps its skip instruction', async () => {
  const built = await buildPr({ breaks: [[P1], []], fix: { dispositions: [{ id: 'B1', action: 'declined', reason: 'the spec requires it' }] } })
  const resumedFrom = built.reviews.length
  // Resume against the saved report (gate.rounds carry the decline), on a fresh commit so reviews run again.
  await gateAgain(built, { workshop: { head: () => 'resumed-head' } })
  assert.match(built.reviews[resumedFrom], /App\.swift:10[\s\S]*the spec requires it/)
})

test('a new commit is reviewed again', async () => {
  const built = await buildPr()
  await gateAgain(built, { workshop: { head: () => 'def' } })
  assert.deepEqual([built.reviews.length, built.audited()], [2, 2])
})

test('a changed review prompt reviews the same commit again', async () => {
  const built = await buildPr()
  await gateAgain(built, { claim: { base: 'feature/y' } })
  assert.deepEqual([built.reviews.length, built.audited()], [2, 2])
})

test('a changed reviewer model reviews the same commit again', async (t) => {
  const built = await buildPr()
  const model = DEFAULT_MODEL.outside
  t.after(() => void (DEFAULT_MODEL.outside = model))
  DEFAULT_MODEL.outside = `${model}-next`
  await gateAgain(built)
  assert.deepEqual([built.reviews.length, built.audited()], [2, 2])
})

test('a gate resumed after a pass died reviews only the code and passes not yet reviewed', async () => {
  const { report, build, reviews, audited, fixPrompts } = await buildPr({ breaks: [[P1], 'fails', 'fails', []], lines: { added: 40, deleted: 2 } })
  assert.equal(gateOf(report).state, 'did not run')
  assert.deepEqual([reviews.length, audited(), fixPrompts.length], [3, 2, 1])
  assert.equal(gateOf(await build()).state, 'clean')
  assert.deepEqual([reviews.length, audited(), fixPrompts.length], [4, 2, 1])
})

test('a fix wave that leaves a check failing or a finding unsettled fails the gate, and asks the owner', async () => {
  const { report, world } = await buildPr({ breaks: [[P1]], fix: { dispositions: [], checks: [{ command: 'make test', passed: false }] } })
  assert.deepEqual([stoppedGate(world).state, stoppedGate(world).problems], ['fix failed', ['Check failed: make test', 'Finding B1 was neither fixed nor declined.']])
  assert.equal(waitsOnOwner(report), true)
  assert.match(report.state === 'stopped' ? report.reason : '', /fix pass stopped \(Check failed: make test\)\. Read the briefing and answer on marge/)
})

test("an answer to a failed fix pass hands the fixer what stopped it alongside the findings", async () => {
  const { build, fixPrompts, workshop, repo } = await buildPr({ breaks: [[P1], []], fix: { checks: [{ command: 'make test', passed: false }] } })
  workshop.ownerAnswers = (_design, worktree) => (worktree === repo ? 'make test needs the DB up; run make db first.' : null)
  await build()
  assert.equal(fixPrompts.length, 2)
  assert.match(fixPrompts[1], /The last fix pass stopped on: Check failed: make test/)
})

test('a PR implemented before the gate existed goes through the gate without being built again', async () => {
  const { build, world, prompts } = await buildPr()
  const saved = world.store.prReport('owner/app', 1)!
  delete saved.gate
  delete saved.pullRequest
  delete saved.review
  world.store.savePrReport('owner/app', saved)
  assert.equal(gateOf(await build()).state, 'clean')
  assert.equal(prompts.length, 1)
})

const reviewState = (report: Awaited<ReturnType<typeof buildNextPr>>) => ('review' in report ? report.review?.state : undefined)
const BOT_THREAD: ReviewItem = { id: 'T1', kind: 'thread', latest: 'c1', fromOwner: false, where: 'App.swift:9', text: 'greptile-apps: this breaks a repo rule' }
const OWNER_THREAD: ReviewItem = { id: 'T2', kind: 'thread', latest: 'c1', fromOwner: true, where: 'App.swift:3', text: 'briankeane: Why not in the other file?' }
const OWNER_COMMENT: ReviewItem = { id: 'comment-5', kind: 'comment', latest: 'c1', fromOwner: true, text: 'Rename the button please' }

test('an approved PR with passing checks is merged, and the design goes on until every PR is merged', async () => {
  const { report, did, design, world } = await buildPr()
  assert.equal(reviewState(report), 'merged')
  assert.equal(world.store.prReport('owner/app', 1)?.evidence, undefined)
  assert.equal(did.merged, 1)
  assert.deepEqual(await design(), { state: 'all PRs merged' })
})

test("a merged PR's worktree is discarded", async () => {
  const { repo, did } = await buildPr()
  assert.deepEqual(did.discarded, { worktree: repo, branch: 'factory/001-first/pr-1', base: 'feature/x' })
})

test('a PR closed without merging leaves its worktree alone', async () => {
  const { did } = await buildPr({ github: [{ state: 'closed' }] })
  assert.equal(did.discarded, null)
})

test('a PR already merged on GitHub still has its worktree discarded', async () => {
  const { repo, did } = await buildPr({ github: [{ state: 'merged' }] })
  assert.deepEqual(did.discarded, { worktree: repo, branch: 'factory/001-first/pr-1', base: 'feature/x' })
})

test("a merged PR's worktree is discarded only after the owner's open question is answered", async () => {
  const { steps } = await buildPr({ github: [{ approved: true, items: [OWNER_THREAD] }], answerAction: 'answered' })
  assert.ok(steps.indexOf(`eyes on ${OWNER_THREAD.id}`) < steps.indexOf('discarded'))
  assert.notEqual(steps.indexOf('discarded'), -1)
})

test("answering the owner's question after a merge is marked as work, so the PR no longer reads as waiting on the owner", async () => {
  const { events } = await buildPr({ github: [{}, { approved: true, items: [OWNER_THREAD] }], answerAction: 'answered' })
  assert.deepEqual(events().slice(-3), ['pr waiting on owner', 'review started', 'pr merged'])
})

// After the factory pushes a fix and asks the review bot to look again, the bot's check has not appeared on the new head
// yet, so checks read as passed with nothing to answer. That is not the owner's turn: the bot's review may bring more.
const BOT_PENDING = { reviewBotScore: 2, reviewBotPending: true, reviewBotReviewedHead: false }

test('after a pushed fix the PR waits for the review bot before telling the owner', async () => {
  const { events, did } = await buildPr({ github: [{ items: [BOT_THREAD], reviewBotScore: 2 }, BOT_PENDING, BOT_PENDING, { reviewBotScore: 5 }, { state: 'closed' }] })
  assert.equal(did.reReviews, 1)
  assert.deepEqual(events().slice(-4), ['review round', 'pr waiting on review bot', 'pr waiting on owner', 'pr closed'])
})

test("the review bot's findings on the new head start another round without the owner being told", async () => {
  const { events } = await buildPr({ github: [{ items: [BOT_THREAD], reviewBotScore: 2 }, BOT_PENDING, { items: [{ ...BOT_THREAD, id: 'T9' }], reviewBotScore: 3 }, { reviewBotScore: 5 }, { state: 'closed' }] })
  assert.deepEqual(events().slice(-7), ['review started', 'review round', 'pr waiting on review bot', 'review started', 'review round', 'pr waiting on owner', 'pr closed'])
})

test('a new PR waits for the review bot\'s first review', async () => {
  const { events } = await buildPr({ github: [{ reviewBotScore: null, reviewBotPending: true }, { reviewBotScore: 5 }, { state: 'closed' }] })
  assert.deepEqual(events().slice(-3), ['pr waiting on review bot', 'pr waiting on owner', 'pr closed'])
})

test('a review bot that never reviews the head hands the PR to the owner after a bounded wait', async () => {
  const { events, did } = await buildPr({ github: [{ items: [BOT_THREAD], reviewBotScore: 2 }, ...Array(MAX_BOT_WAIT_POLLS + 1).fill(BOT_PENDING), { state: 'closed' }] })
  assert.equal(did.waits, 1 + MAX_BOT_WAIT_POLLS + 1)
  assert.deepEqual(events().slice(-3), ['pr waiting on review bot', 'pr waiting on owner', 'pr closed'])
})

test('a push the review bot was not asked about goes straight to the owner', async () => {
  // Auto-merge off and a good score: the factory does not re-request, so no bot review is coming for this head.
  const { events } = await buildPr({ github: [{ items: [BOT_THREAD], reviewBotScore: 5 }, { ...BOT_PENDING, reviewBotScore: 5 }, { state: 'closed' }] })
  assert.deepEqual(events().slice(-2), ['pr waiting on owner', 'pr closed'])
})

test('once bot rounds are used up the PR does not wait for the review bot', async () => {
  const bots = { items: [BOT_THREAD], reviewBotScore: 2 }
  const { events } = await buildPr({ github: [bots, { ...bots, items: [{ ...BOT_THREAD, id: 'T3' }] }, { ...bots, items: [{ ...BOT_THREAD, id: 'T4' }] }, BOT_PENDING, { state: 'closed' }] })
  assert.deepEqual(events().slice(-2), ['pr waiting on owner', 'pr closed'])
})

test('an approved PR is merged only at the head that was observed', async () => {
  const { did } = await buildPr({ github: [{ approved: true }] })
  assert.deepEqual(did.mergedHeads, ['abc'])
})

test('a PR the owner has not approved is never merged', async () => {
  const { report, did, events } = await buildPr({ github: [{}, {}, { state: 'closed' }] })
  assert.equal(did.merged, 0)
  assert.equal(did.waits, 2)
  assert.equal(reviewState(report), 'closed')
  assert.deepEqual(events().slice(-2), ['pr waiting on owner', 'pr closed'])
})

test('an approved PR waits for its checks before merging', async () => {
  const { did } = await buildPr({ github: [{ approved: true, checks: 'pending' }, { approved: true }] })
  assert.deepEqual([did.waits, did.merged], [1, 1])
})

test('an approved PR with a failing check gets the check fixed instead of being merged', async () => {
  const { did, reviewPrompts } = await buildPr({ github: [{ approved: true, checks: 'failed', failedChecks: ['swiftlint_check'] }, { state: 'closed' }] })
  assert.equal(did.merged, 0)
  assert.match(reviewPrompts[0], /Checks failing on the pull request:\*\* swiftlint_check/)
})

test("a bot's finding is fixed, pushed, answered in its thread, resolved, and reviewed again when the score was low", async () => {
  const { repo, report, did, replies, reviewPrompts } = await buildPr({ github: [{ items: [BOT_THREAD], reviewBotScore: 0 }, { approved: true }] })
  assert.match(reviewPrompts[0], /\*\*R1\*\* \[bot\] `App.swift:9`\n  > greptile-apps: this breaks a repo rule/)
  assert.deepEqual(replies, [{ id: 'T1', body: 'reply to R1', resolved: true }])
  assert.deepEqual(did, { pushed: 1, reReviews: 1, merged: 1, mergedHeads: ['fix-1'], waits: 1, evidencePosts: 1, changesScreens: [true], discarded: { worktree: repo, branch: 'factory/001-first/pr-1', base: 'feature/x' } })
  assert.equal(reviewState(report), 'merged')
})

test("the answers read through the PR's worktree reach the review-fix prompt", async () => {
  const { reviewPrompts } = await buildPr({ answers: 'use port 9000', github: [{ items: [BOT_THREAD] }, { approved: true }] })
  assert.match(reviewPrompts[0], /Answers from the owner/)
  assert.match(reviewPrompts[0], /use port 9000/)
})

test('a review round is marked as started before the bot works on it, and its outcome keeps the saved report', async () => {
  const { events, eventLines, world } = await buildPr({ github: [{}, { items: [BOT_THREAD] }, { approved: true }] })
  assert.deepEqual(events().slice(-4), ['pr waiting on owner', 'review started', 'review round', 'pr merged'])
  const round = eventLines().find((event) => event.type === 'review round')
  assert.equal((world.store.artifact(round.artifactId) as PrReport).review?.rounds.length, 1)
})

// With auto-merge off a pushed round is only re-reviewed when the score is below the bar (to try to lift it). With
// auto-merge on, a pushed fix changes the head, so even an already-good score must be re-requested — otherwise the new
// head carries no fresh bot verdict and the auto-merge gate's reviewBotReviewedHead can never be satisfied. A null
// score means no review bot, so no re-review is ever asked (requestReview would have nothing to ask).
for (const [autoMerge, score, reReviews] of [
  [false, 2, 1],
  [false, 4, 0],
  [false, null, 0],
  [true, 2, 1],
  [true, 4, 1],
  [true, null, 0],
] as const) {
  test(`a pushed round (auto-merge ${autoMerge ? 'on' : 'off'}) with a review bot score of ${score ?? 'none'} asks for ${reReviews ? 'another' : 'no other'} review`, async () => {
    const { did } = await buildPr({ autoMerge, github: [{ items: [BOT_THREAD], reviewBotScore: score }, { approved: true }] })
    assert.deepEqual([did.pushed, did.reReviews], [1, reReviews])
  })
}

test("the owner's question is answered in the thread with no push, and the thread is left for the owner", async () => {
  const { did, replies } = await buildPr({ github: [{ items: [OWNER_THREAD], reviewBotScore: 0 }, { state: 'closed' }], answerAction: 'answered' })
  assert.deepEqual(replies, [{ id: 'T2', body: 'reply to R1', resolved: false }])
  assert.deepEqual([did.pushed, did.reReviews], [0, 0])
})

test("a thread the owner opened is never resolved, even when the change was made", async () => {
  const { replies } = await buildPr({ github: [{ items: [OWNER_THREAD] }, { state: 'closed' }] })
  assert.equal(replies[0].resolved, false)
})

test("the owner's comment on the PR is answered once", async () => {
  const { replies, reviewPrompts } = await buildPr({ github: [{ items: [OWNER_COMMENT] }, { items: [OWNER_COMMENT] }, { state: 'closed' }] })
  assert.equal(reviewPrompts.length, 1)
  assert.equal(replies.length, 1)
})

const LOW_RISK = { autoMerge: true, changedPaths: ['src/x.ts'] }
const SCORED = { approved: false, checks: 'passed' as const, items: [], ownerEngaged: false }

test('a low-risk PR with a bot score of 4 auto-merges without the owner', async () => {
  const { did, events } = await buildPr({ ...LOW_RISK, github: [{ ...SCORED, reviewBotScore: 4 }] })
  assert.equal(did.merged, 1)
  assert.notEqual(did.discarded, null)
  assert.equal(events().at(-1), 'pr merged')
})

test('a score of 3 does not auto-merge', async () => {
  const { did } = await buildPr({ ...LOW_RISK, github: [{ ...SCORED, reviewBotScore: 3 }, { state: 'closed' }] })
  assert.equal(did.merged, 0)
  assert.ok(did.waits >= 1)
})

test('a risky PR does not auto-merge', async () => {
  const { did } = await buildPr({ ...LOW_RISK, changedPaths: ['app/migrations/001.ts'], github: [{ ...SCORED, reviewBotScore: 5 }, { state: 'closed' }] })
  assert.equal(did.merged, 0)
  assert.ok(did.waits >= 1)
})

test('auto-merge off waits for the owner', async () => {
  const { did } = await buildPr({ autoMerge: false, changedPaths: ['src/x.ts'], github: [{ ...SCORED, reviewBotScore: 5 }, { state: 'closed' }] })
  assert.equal(did.merged, 0)
  assert.ok(did.waits >= 1)
})

test('an engaged owner is not overridden', async () => {
  const { did } = await buildPr({ ...LOW_RISK, github: [{ ...SCORED, reviewBotScore: 5, ownerEngaged: true }, { state: 'closed' }] })
  assert.equal(did.merged, 0)
  assert.ok(did.waits >= 1)
})

test('no review bot cannot auto-merge', async () => {
  const { did } = await buildPr({ ...LOW_RISK, github: [{ ...SCORED, reviewBotScore: null }, { state: 'closed' }] })
  assert.equal(did.merged, 0)
  assert.ok(did.waits >= 1)
})

test('a failing non-bot check blocks auto-merge after the bot rounds are spent', async () => {
  const failed = { head: 'abc', checks: 'failed' as const, failedChecks: ['CI'], reviewBotScore: 5, items: [] }
  const { did } = await buildPr({ ...LOW_RISK, github: [failed, failed, failed, failed, { state: 'closed' }] })
  assert.equal(did.merged, 0)
})

test('an unanswered bot thread after the rounds are spent blocks auto-merge (constraint 6)', async () => {
  const open = { items: [BOT_THREAD], reviewBotScore: 5, checks: 'passed' as const, approved: false, ownerEngaged: false }
  const { did } = await buildPr({ ...LOW_RISK, github: [open, open, open, open, { state: 'closed' }] })
  assert.equal(did.merged, 0)
  assert.ok(did.waits >= 1)
})

test('a PR whose GitHub base no longer matches the build base does not auto-merge (constraint 9)', async () => {
  const { did } = await buildPr({ ...LOW_RISK, github: [{ ...SCORED, reviewBotScore: 5, base: 'main' }, { state: 'closed' }] })
  assert.equal(did.merged, 0)
  assert.ok(did.waits >= 1)
})

test('a PR whose GitHub base commit differs from the fetched remote base does not auto-merge (constraint 9)', async () => {
  const { did } = await buildPr({ ...LOW_RISK, github: [{ ...SCORED, reviewBotScore: 5, baseOid: 'a-rewritten-base-sha' }, { state: 'closed' }] })
  assert.equal(did.merged, 0)
  assert.ok(did.waits >= 1)
})

test('a draft PR does not auto-merge (constraint 10)', async () => {
  const { did } = await buildPr({ ...LOW_RISK, github: [{ ...SCORED, reviewBotScore: 5, draft: true }, { state: 'closed' }] })
  assert.equal(did.merged, 0)
})

test('a PR whose mergeability is still unknown does not auto-merge (constraint 10)', async () => {
  const { did } = await buildPr({ ...LOW_RISK, github: [{ ...SCORED, reviewBotScore: 5, mergeKnown: false }, { state: 'closed' }] })
  assert.equal(did.merged, 0)
})

test('a human change-request blocks auto-merge even from a non-approver (constraint 11)', async () => {
  const { did } = await buildPr({ ...LOW_RISK, github: [{ ...SCORED, reviewBotScore: 5, humanChangesRequested: true }, { state: 'closed' }] })
  assert.equal(did.merged, 0)
})

test('a score from a commit the bot has not reviewed does not auto-merge (constraints 3, 8)', async () => {
  const { did } = await buildPr({ ...LOW_RISK, github: [{ ...SCORED, reviewBotScore: 5, reviewBotReviewedHead: false }, { state: 'closed' }] })
  assert.equal(did.merged, 0)
})

test('a head that differs from the remote head being merged does not auto-merge (constraint 3)', async () => {
  const { did } = await buildPr({ ...LOW_RISK, github: [{ ...SCORED, reviewBotScore: 5, head: 'a-different-remote-head' }, { state: 'closed' }] })
  assert.equal(did.merged, 0)
})

test('after three rounds bots are no longer answered, but the owner still is', async () => {
  const bots = { items: [BOT_THREAD] }
  const { reviewPrompts } = await buildPr({ github: [bots, bots, bots, bots, { items: [BOT_THREAD, OWNER_THREAD] }, { state: 'closed' }] })
  assert.equal(reviewPrompts.length, 4)
  assert.doesNotMatch(reviewPrompts[3], /greptile-apps/)
  assert.match(reviewPrompts[3], /\[owner\]/)
})

test("answering the owner does not use up the rounds bots get", async () => {
  const owner = { items: [OWNER_THREAD] }
  const { reviewPrompts } = await buildPr({ github: [owner, owner, owner, { items: [BOT_THREAD] }, { state: 'closed' }], answerAction: 'answered' })
  assert.match(reviewPrompts[3], /greptile-apps/)
})

test('a review fix that leaves a check failing is not pushed or posted, and the next build tries again', async () => {
  const { report, did, replies, events, build, reviewPrompts } = await buildPr({ github: [{ items: [BOT_THREAD] }], answer: { checks: [{ command: 'make lint', passed: false }] } })
  assert.equal(reviewState(report), 'fix failed')
  assert.deepEqual('review' in report && report.review?.problems, ['Check failed: make lint'])
  assert.deepEqual([did.pushed, replies.length], [0, 0])
  assert.equal(events().at(-1), 'pr needs attention')
  await build()
  assert.equal(reviewPrompts.length, 2)
})

test('a failed check repair is retried on the same GitHub commit', async () => {
  const failed = { head: 'abc', checks: 'failed' as const, failedChecks: ['make lint'] }
  const { build, reviewPrompts } = await buildPr({ github: [failed, failed, { state: 'closed' }], answer: { checks: [{ command: 'make lint', passed: false }] } })
  await build()
  assert.equal(reviewPrompts.length, 2)
})

test('a PR that was closed without merging stops the design', async () => {
  const { build, design } = await buildPr({ github: [{ state: 'closed' }] })
  assert.equal((await build()).state, 'stopped')
  assert.equal((await design()).state, 'stopped')
})

test("an approval merges straight away, and the owner's open question is still answered", async () => {
  const { did, replies, reviewPrompts } = await buildPr({ github: [{ approved: true, items: [OWNER_THREAD, BOT_THREAD] }], answerAction: 'answered' })
  assert.equal(did.merged, 1)
  assert.match(reviewPrompts[0], /already been merged/)
  assert.doesNotMatch(reviewPrompts[0], /greptile-apps/)
  assert.deepEqual(replies, [{ id: 'T2', body: 'reply to R1', resolved: false }])
})

test('a base branch that moved on without conflicts is merged in and pushed with no agent', async () => {
  const { did, merges, reviewPrompts } = await buildPr({ github: [{ conflicts: true }, { approved: true }] })
  assert.deepEqual([merges.length, did.pushed, reviewPrompts.length, did.merged], [1, 1, 0, 1])
})

test('conflicts with the base branch are resolved by the implementer and pushed, and an approval never merges over them', async () => {
  const { did, reviewPrompts } = await buildPr({ github: [{ conflicts: true, approved: true }, { approved: true }], merge: 'conflicts' })
  assert.match(reviewPrompts[0], /`feature\/x` was merged into this branch and left conflicts/)
  assert.deepEqual([did.pushed, did.merged], [1, 1])
})

test("the design's last PR moves the design to done before it is opened", async () => {
  const { steps } = await buildPr()
  assert.deepEqual(steps.slice(0, 2), ['design marked built', 'opened'])
})

test('a design is still found once it has been moved to done', async () => {
  const { repo } = setup([['001-first', true]])
  fs.mkdirSync(path.join(repo, 'factory', 'done'))
  fs.renameSync(path.join(repo, 'factory', 'ready', '001-first'), path.join(repo, 'factory', 'done', '001-first'))
  assert.equal(readDesign(repo, '001').dir, path.join('factory', 'done', '001-first'))
})

test('finishing a design frees the repo and forgets its PRs, so the next design starts clean', async () => {
  const { world, events } = await buildPr()
  finish(world)
  assert.equal(world.store.claimFor('owner/app'), null)
  assert.equal(world.store.prReport('owner/app', 1), null)
  assert.equal(events().at(-1), 'design finished')
})

test('evidence recorded again during a fix is posted to the PR after the push', async () => {
  const { did } = await buildPr({ github: [{ items: [OWNER_THREAD] }, { approved: true }], reRecords: true })
  assert.deepEqual([did.pushed, did.evidencePosts], [1, 2])
})

test('a round that only records the demo the owner asked for still posts it', async () => {
  const { did } = await buildPr({ github: [{ items: [OWNER_THREAD] }, { approved: true }], reRecords: true, answerAction: 'answered' })
  assert.deepEqual([did.pushed, did.evidencePosts], [0, 2])
})

test('a fix that records nothing new posts no evidence', async () => {
  const { did } = await buildPr({ github: [{ items: [OWNER_THREAD] }, { approved: true }] })
  assert.deepEqual([did.pushed, did.evidencePosts], [1, 1])
})

const RECORDING: PublishedEvidence = {
  comment: 'https://github.com/owner/app/pull/7#issuecomment-1',
  files: [{ file: 'demo.mp4', kind: 'functional', caption: 'Saving a show', url: 'https://github.com/user-attachments/assets/v1' }],
}

test('evidence from a failed review round is posted and saved before the round stops', async () => {
  const again = { ...RECORDING, comment: 'https://github.com/owner/app/pull/7#issuecomment-2' }
  const { report, did, world } = await buildPr({ github: [{ items: [OWNER_THREAD] }], reRecords: true, evidence: [RECORDING, again], answer: { checks: [{ command: 'npm test', passed: false }] } })
  assert.equal(reviewState(report), 'fix failed')
  assert.equal(did.evidencePosts, 2)
  assert.deepEqual(world.store.prReport('owner/app', 1)?.evidence, again)
})

test("evidence is posted once the PR is open, kept in the PR's report, and posted before the worktree is discarded", async () => {
  const { world, steps } = await buildPr({ evidence: [RECORDING] })
  assert.deepEqual(steps.filter((step) => ['opened', 'evidence published', 'discarded'].includes(step)), ['opened', 'evidence published', 'discarded'])
  assert.deepEqual(world.store.prReport('owner/app', 1)?.evidence, RECORDING)
})

test('evidence recorded again during a fix replaces the addresses kept in the report', async () => {
  const again = { ...RECORDING, comment: 'https://github.com/owner/app/pull/7#issuecomment-2' }
  const { report } = await buildPr({ github: [{ items: [OWNER_THREAD] }, { approved: true }], reRecords: true, evidence: [RECORDING, again] })
  assert.deepEqual((report as PrReport).evidence, again)
})

// The same two PRs, the first changing no screen.
const FIRST_WITHOUT_SCREENS: DesignOptions = {
  ...TWO_PRS,
  prs: [{ ...TWO_PRS.prs![0], screenshots: [] }, { ...TWO_PRS.prs![1], screenshots: TWO_PRS.screenshots! }],
}

for (const [design, changesScreens] of [[undefined, true], [FIRST_WITHOUT_SCREENS, false]] as const) {
  test(`evidence recorded again for a PR with ${changesScreens ? '' : 'no '}screenshots is published as one that ${changesScreens ? 'changes' : 'does not change'} a screen`, async () => {
    const { did } = await buildPr({ design, github: [{ items: [OWNER_THREAD] }, { approved: true }], reRecords: true })
    assert.deepEqual(did.changesScreens, [changesScreens, changesScreens])
  })
}

test('a PR with screenshots is told to record its "Done when" items in a video from the demo env', async () => {
  const { prompts } = await buildPr()
  assert.match(prompts[0], /`functional` case \(video\)/)
  assert.match(prompts[0], /factory\/DEMO\.md/)
  assert.match(prompts[0], /demo stand-in/)
  assert.doesNotMatch(prompts[0], /changes no screen/)
  assert.doesNotMatch(prompts[0], /"interface"/)
})

test('a PR without screenshots is told to record no video and to list its interface changes instead', async () => {
  const { prompts } = await buildPr({ design: FIRST_WITHOUT_SCREENS })
  assert.match(prompts[0], /This PR changes no screen\.\s+Record no video or screenshots, do not bring up the demo env for evidence, and add no demo stand-in for evidence's sake\./)
  assert.match(prompts[0], /"interface"/)
  assert.doesNotMatch(prompts[0], /`functional`|ux-evidence|make demo-env|demo env does not enable this feature/)
})

test('a retried PR without screenshots is still told to record no video', async () => {
  const { build, prompts } = await buildPr({ design: FIRST_WITHOUT_SCREENS, result: BLOCKED })
  await build()
  assert.match(prompts[1], /already committed/)
  assert.match(prompts[1], /This PR changes no screen\./)
  assert.doesNotMatch(prompts[1], /`functional`|ux-evidence|make demo-env|demo env does not enable this feature/)
})

const NO_SCREENS = '## Evidence\n\nNo screen changes in this PR, so no evidence.'
const NOT_RECORDED = '## Evidence\n\nThis PR changes a screen, but no evidence was recorded.'
const FAILED = '## Evidence publishing failed'

// A real workshop over a worktree holding these files, with fake `gh` and `make` commands that log every call.
// `script` is the body of the worktree's factory/evidence shell script; `make` is the body of the fake make.
function evidenceSetup(t: import('node:test').TestContext, options: { script?: string; mode?: number; files?: Record<string, string>; make?: string; manifest?: object; gh?: string; timeoutMs?: number } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-publish-'))
  const bin = path.join(tmp, 'bin')
  const worktrees = path.join(tmp, 'worktrees')
  const worktree = path.join(worktrees, 'pr-1')
  const log = path.join(tmp, 'calls')
  const write = (file: string, text: string, mode = 0o644) => {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, text, { mode })
  }
  fs.mkdirSync(worktree, { recursive: true })
  fs.writeFileSync(log, '')
  const logged = (name: string) => `#!/bin/sh\necho "${name} $* cwd=$(basename "$PWD") token=$GH_TOKEN" >> '${log}'\n`
  write(path.join(bin, 'gh'), `#!/usr/bin/env node
const args = process.argv.slice(2)
${options.gh ?? ''}
if (args[0] === 'auth') process.stdout.write('bot-token')
else if (args[0] === 'pr' && args[1] === 'comment') {
  require('node:fs').appendFileSync(${JSON.stringify(path.join(tmp, 'comments'))}, JSON.stringify(args[args.indexOf('--body') + 1]) + '\\n')
  process.stdout.write('https://github.com/owner/app/pull/7#issuecomment-99')
} else process.stdout.write('https://github.com/user-attachments/assets/a1')
`, 0o755)
  write(path.join(bin, 'make'), `${logged('make')}${options.make ?? ''}\n`, 0o755)
  if (options.script !== undefined) write(path.join(worktree, 'factory', 'evidence'), `${logged('evidence')}${options.script}\n`, options.mode ?? 0o755)
  for (const [file, text] of Object.entries(options.files ?? {})) write(path.join(worktree, file), text)
  const evidence = path.join(worktrees, '.scratch', 'pr-1', 'evidence')
  if (options.manifest) write(path.join(evidence, 'evidence.json'), JSON.stringify(options.manifest))
  const previousPath = process.env.PATH
  process.env.PATH = `${bin}:${previousPath}`
  t.after(() => void (process.env.PATH = previousPath))
  const workshop = realWorkshop('/tmp/repo', 'owner/app', worktrees, path.join(tmp, 'runs'), 'model', DEFAULT_CONFIG, OTHER_BOT, options.timeoutMs)
  return {
    worktree,
    evidence,
    publish: (changesScreens = true) => workshop.publishEvidence(worktree, 7, changesScreens),
    stamp: () => workshop.evidenceStamp(worktree),
    calls: () => fs.readFileSync(log, 'utf8').split('\n').filter((line) => line !== ''),
    published: () => fs.readFileSync(log, 'utf8').split('\n').filter((line) => /^(evidence publish|make) /.test(line)),
    comments: () => (fs.existsSync(path.join(tmp, 'comments')) ? fs.readFileSync(path.join(tmp, 'comments'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as string) : []),
  }
}

test('interface changes alone are posted as the evidence, with no "no evidence" note', { concurrency: false }, (t) => {
  const change = { method: 'GET', path: '/v1/intros', purpose: 'list intros', request: null, status: 200, response: [] }
  const { publish, comments } = evidenceSetup(t, { manifest: { interface: [change] } })
  assert.deepEqual(publish(false), { comment: 'https://github.com/owner/app/pull/7#issuecomment-99', files: [] })
  assert.deepEqual(comments(), ['## Interface changes\n\n**GET /v1/intros**: list intros\n\nRequest: no body\n\nResponse 200:\n\n```json\n[]\n```'])
})

const script = (publish: string, stamp = 'echo v1') => `case "$1" in stamp) ${stamp} ;; publish) ${publish} ;; esac`
const ARTIFACT = { '.qa-artifacts/c1/result.json': 'recorded by make' }
const MAKEFILE = { Makefile: 'ux-evidence-publish:\n\ttrue\n' }
const DEMO = { files: [{ file: 'demo.mp4', kind: 'functional', caption: 'Saving a show' }] }

test("a repo's own evidence script gives its stamp, and .qa-artifacts is not read", { concurrency: false }, (t) => {
  const { stamp } = evidenceSetup(t, { script: script('true'), files: { ...MAKEFILE, ...ARTIFACT } })
  assert.match(stamp(), /v1/)
  assert.doesNotMatch(stamp(), /recorded by make/)
})

test("the repo's script is run from the worktree as the bot account, instead of the Makefile, and needs no extra comment", { concurrency: false }, (t) => {
  const { publish, published, comments } = evidenceSetup(t, { script: script('true'), files: MAKEFILE })
  assert.equal(publish(), null)
  assert.deepEqual(published(), ['evidence publish 7 cwd=pr-1 token=bot-token'])
  assert.deepEqual(comments(), [])
})

test('a script that removes what it uploaded still counts as having recorded evidence', { concurrency: false }, (t) => {
  const { publish, comments } = evidenceSetup(t, { script: script('rm recording', 'cat recording'), files: { recording: 'v1' } })
  publish()
  assert.deepEqual(comments(), [])
})

test('a publish that fails is reported once with its output, and the build carries on', { concurrency: false }, (t) => {
  const { publish, comments } = evidenceSetup(t, { script: script('echo uploading; echo upload refused >&2; exit 1') })
  assert.equal(publish(), null)
  assert.deepEqual(comments(), [`${FAILED}\n\n\`\`\`\nuploading\nupload refused\n\`\`\``])
})

test("only the end of a long failure is reported, and never the bot account's token", { concurrency: false }, (t) => {
  const { publish, comments } = evidenceSetup(t, { script: script('seq 1 50; echo "upload refused for $GH_TOKEN" >&2; exit 1') })
  publish()
  assert.equal(comments()[0], `${FAILED}\n\n\`\`\`\n${Array.from({ length: 19 }, (_, index) => index + 32).join('\n')}\nupload refused for ***\n\`\`\``)
})

test('a publish that fails silently is reported with the error itself', { concurrency: false }, (t) => {
  const { publish, comments } = evidenceSetup(t, { script: script('exit 1') })
  assert.equal(publish(), null)
  assert.equal(comments().length, 1)
  assert.match(comments()[0], /^## Evidence publishing failed\n\n```\nCommand failed: .*factory\/evidence publish 7\n```$/)
})

test('an evidence script that is not executable is a publishing failure', { concurrency: false }, (t) => {
  const { publish, calls, comments } = evidenceSetup(t, { script: script('true'), mode: 0o644 })
  assert.equal(publish(), null)
  assert.deepEqual(comments(), [`${FAILED}\n\n\`\`\`\nfactory/evidence is not executable\n\`\`\``])
  assert.deepEqual(calls(), [])
})

test('a script with nothing recorded is not asked to publish', { concurrency: false }, (t) => {
  const { publish, published, comments } = evidenceSetup(t, { script: script('true', 'echo') })
  assert.equal(publish(), null)
  assert.deepEqual(published(), [])
  assert.deepEqual(comments(), [NOT_RECORDED])
})

test('a stamp that fails is stamped as failed and reported when publishing', { concurrency: false }, (t) => {
  const { stamp, publish, published, comments } = evidenceSetup(t, { script: script('true', 'echo no recorder >&2; exit 1') })
  assert.match(stamp(), /^stamp failed: .*\nno recorder/)
  assert.equal(publish(), null)
  assert.deepEqual(published(), [])
  assert.equal(comments().length, 1)
  assert.match(comments()[0], /^## Evidence publishing failed\n\n```\nfactory\/evidence stamp failed: .*\nno recorder/)
})

for (const name of ['GH_TOKEN', 'GITHUB_TOKEN', 'FACTORY_REPORT_TOKEN']) {
  for (const [command, options] of [
    ['stamp', { script: script('true', `echo "refused for $${name}" >&2; exit 1`) }],
    ['publish', { script: script(`echo "refused for $${name}" >&2; exit 1`) }],
  ] as const) {
    test(`a ${name} the build inherited is never in the report of a failed ${command}`, { concurrency: false }, (t) => {
      const previous = process.env[name]
      process.env[name] = 'inherited-secret'
      t.after(() => {
        if (previous === undefined) delete process.env[name]
        else process.env[name] = previous
      })
      const { publish, comments } = evidenceSetup(t, options)
      publish()
      assert.equal(comments().length, 1)
      assert.match(comments()[0], /refused for \*\*\*/)
      assert.doesNotMatch(comments()[0], /inherited-secret|bot-token/)
    })
  }
}

const HANGS = "trap '' TERM; echo waiting; sleep 30; exit"
for (const [command, options] of [
  ['stamp', { script: script('true', HANGS) }],
  ['publish', { script: script(HANGS) }],
  ['make', { files: { ...MAKEFILE, ...ARTIFACT }, make: HANGS }],
] as const) {
  test(`a ${command} that never finishes is stopped and reported, and the build carries on`, { concurrency: false }, (t) => {
    const { publish, comments } = evidenceSetup(t, { ...options, timeoutMs: 1000 })
    const started = Date.now()
    assert.equal(publish(), null)
    assert.ok(Date.now() - started < 20_000)
    assert.equal(comments().length, 1)
    assert.match(comments()[0], /^## Evidence publishing failed\n\n```\n[^]*ETIMEDOUT/)
  })
}

test("a listed recording is still posted when the repo's script fails", { concurrency: false }, (t) => {
  const { publish, evidence, comments } = evidenceSetup(t, { script: script('echo upload refused >&2; exit 1'), manifest: DEMO })
  fs.writeFileSync(path.join(evidence, 'demo.mp4'), 'media')
  assert.equal(publish()?.files.length, 1)
  assert.deepEqual(comments().map((body) => body.split('\n')[0]), ['## Demo evidence', FAILED])
})

test('a manifest naming a file that was never recorded is reported instead of stopping the build', { concurrency: false }, (t) => {
  const { publish, comments } = evidenceSetup(t, { manifest: DEMO })
  assert.equal(publish(), null)
  assert.equal(comments().length, 1)
  assert.match(comments()[0], /^## Evidence publishing failed\n\n```\n.*names demo\.mp4, which is not in/)
})

test("the script's failure and the manifest's are reported in one comment", { concurrency: false }, (t) => {
  const { publish, comments } = evidenceSetup(t, { script: script('echo upload refused >&2; exit 1'), manifest: DEMO })
  publish()
  assert.equal(comments().length, 1)
  assert.match(comments()[0], /upload refused\n.*names demo\.mp4/)
})

test('stray artifacts in a repo with no evidence tooling are not evidence', { concurrency: false }, (t) => {
  const { stamp, publish, worktree, comments } = evidenceSetup(t, { files: ARTIFACT })
  const before = stamp()
  fs.writeFileSync(path.join(worktree, '.qa-artifacts', 'c1', 'result.json'), 'changed')
  assert.equal(stamp(), before)
  publish()
  assert.deepEqual(comments(), [NOT_RECORDED])
})

test('a repo without the script publishes what it recorded through its Makefile', { concurrency: false }, (t) => {
  const { stamp, publish, published, comments } = evidenceSetup(t, { files: { ...MAKEFILE, ...ARTIFACT } })
  assert.match(stamp(), /recorded by make/)
  assert.equal(publish(), null)
  assert.deepEqual(published(), ['make ux-evidence-publish PR=7 cwd=pr-1 token=bot-token'])
  assert.deepEqual(comments(), [])
})

test('a Makefile publish that fails is reported, and the build carries on', { concurrency: false }, (t) => {
  const { publish, comments } = evidenceSetup(t, { files: { ...MAKEFILE, ...ARTIFACT }, make: 'echo no bucket >&2; exit 1' })
  assert.equal(publish(), null)
  assert.deepEqual(comments(), [`${FAILED}\n\n\`\`\`\nno bucket\n\`\`\``])
})

for (const [broken, gh] of [
  ['GitHub refuses every comment', "if (args[0] === 'pr') { console.error('HTTP 504'); process.exit(1) }"],
  ['the bot account is not signed in', 'process.exit(1)'],
] as const) {
  test(`when ${broken}, the note goes to stderr and the build carries on`, { concurrency: false }, (t) => {
    const errors = t.mock.method(console, 'error', () => {})
    const { publish } = evidenceSetup(t, { script: script('exit 1'), gh })
    assert.equal(publish(), null)
    const written = errors.mock.calls.flatMap((call) => call.arguments).join('\n')
    assert.match(written, /## Evidence publishing failed/)
    assert.match(written, broken === 'GitHub refuses every comment' ? /HTTP 504/ : /not signed in as other-bot/)
  })
}

for (const [design, note] of [[FIRST_WITHOUT_SCREENS, NO_SCREENS], [TWO_PRS, NOT_RECORDED]] as const) {
  test(`opening a PR in a repo with no evidence tooling posts "${note.split('\n').at(-1)}" once`, { concurrency: false }, async (t) => {
    const { publish, comments } = evidenceSetup(t)
    await buildPr({ design, publish: (_worktree, _number, changesScreens) => publish(changesScreens) })
    assert.deepEqual(comments(), [note])
  })
}

test("the owner's comment gets an eyes reaction before work on it starts, and a bot's does not", async () => {
  const { steps } = await buildPr({ github: [{ items: [OWNER_THREAD, BOT_THREAD] }, { approved: true }] })
  assert.deepEqual(steps.filter((step) => step.startsWith('eyes')), [`eyes on ${OWNER_THREAD.id}`])
})

test('refuses before implementing a PR when the disk is nearly full', async (t) => {
  pinFloor(t, '20')
  const { repo, world, events } = setup([['001-first', true]])
  const started = startOrResume(repo, world, 'develop')
  if (started.state !== 'started') throw new Error('not started')
  world.freeSpace = () => 2 * GB
  await assert.rejects(buildNextPr(started.claim.prs, started.claim, world, neverUsed), LowDiskError)
  assert.deepEqual(events(), ['design claimed', 'build refused for space'])
})

test('refuses before a gate round when the disk is nearly full', async (t) => {
  pinFloor(t, '20')
  const { repo, world, events } = setup([['001-first', true]])
  const started = startOrResume(repo, world, 'develop')
  if (started.state !== 'started') throw new Error('not started')
  world.freeSpace = () => 2 * GB
  const report = { state: 'implemented', number: 1, attempts: 1, branch: 'factory/001-first/pr-1', worktree: repo, commits: [], problems: [], implementation: DONE } as PrReport
  await assert.rejects(runGate(started.claim.prs[0], started.claim, report, world, neverUsed), LowDiskError)
  assert.deepEqual(events(), ['design claimed', 'gate started', 'build refused for space'])
})

test('refuses before a review round when the disk is nearly full', async (t) => {
  pinFloor(t, '20')
  const { repo, world, events } = setup([['001-first', true]])
  const started = startOrResume(repo, world, 'develop')
  if (started.state !== 'started') throw new Error('not started')
  world.freeSpace = () => 2 * GB
  let answered = false
  const workshop = {
    pullRequestState: () => ({ state: 'open', head: 'abc', approved: false, conflicts: false, checks: 'passed', failedChecks: [], reviewBotScore: null, items: [{ id: 'c1', kind: 'comment', latest: 'c1', fromOwner: false, text: 'please change' }] }),
    evidenceStamp: () => 'same',
    answerReview: async () => { answered = true; return { summary: '', replies: [], checks: [], blockers: [] } },
  } as unknown as Workshop
  const report = { state: 'implemented', number: 1, attempts: 1, branch: 'factory/001-first/pr-1', worktree: repo, commits: [], problems: [], implementation: DONE, pullRequest: { number: 7, url: 'https://example/7' } } as PrReport
  await assert.rejects(watchPr(started.claim.prs[0], started.claim, report, world, workshop), LowDiskError)
  assert.equal(answered, false)
  assert.deepEqual(events(), ['design claimed', 'build refused for space'])
})

test('a nearly full disk does not stop an approved PR from merging and answering its owner questions', async (t) => {
  pinFloor(t, '20')
  const { repo, world } = setup([['001-first', true]])
  const started = startOrResume(repo, world, 'develop')
  if (started.state !== 'started') throw new Error('not started')
  world.freeSpace = () => 2 * GB
  let merged = false
  let answered = false
  const workshop = {
    pullRequestState: () => ({ state: 'open', head: 'abc', approved: true, conflicts: false, checks: 'passed', failedChecks: [], reviewBotScore: null, items: [{ id: 'q1', kind: 'comment', latest: 'q1', fromOwner: true, text: 'why this way?' }] }),
    acknowledge: () => {},
    merge: () => { merged = true },
    answerReview: async () => { answered = true; return { summary: '', replies: [{ id: 'R1', action: 'answered' as const, reply: 'because' }], checks: [], blockers: [] } },
    reply: () => {},
    discardWorktree: () => {},
    evidenceStamp: () => 'same',
    ownerAnswers: () => null,
  } as unknown as Workshop
  const report = { state: 'implemented', number: 1, attempts: 1, branch: 'factory/001-first/pr-1', worktree: repo, commits: [], problems: [], implementation: DONE, pullRequest: { number: 7, url: 'https://example/7' } } as PrReport
  const result = await watchPr(started.claim.prs[0], started.claim, report, world, workshop)
  assert.equal(result.review?.state, 'merged')
  assert.deepEqual([merged, answered], [true, true])
})

// A clone whose GitHub is a local bare repository holding `branches`, and a fresh factory home.
function cliSetup(branches: string[], prepare: (clone: string) => void = () => {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-cli-'))
  const origin = path.join(tmp, 'owner', 'app.git')
  fs.mkdirSync(origin, { recursive: true })
  execFileSync('git', ['init', '--bare', origin])
  const clone = path.join(tmp, 'clone')
  execFileSync('git', ['clone', origin, clone])
  const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example' }
  fs.writeFileSync(path.join(clone, 'README.md'), 'hi')
  prepare(clone)
  execFileSync('git', ['-C', clone, 'checkout', '-b', branches[0]])
  execFileSync('git', ['-C', clone, 'add', '-A'])
  execFileSync('git', ['-C', clone, 'commit', '-m', 'init'], { env: gitEnv })
  for (const branch of branches) execFileSync('git', ['-C', clone, 'push', 'origin', `HEAD:refs/heads/${branch}`])
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-home-'))
  const bin = path.resolve(import.meta.dirname, '..', 'bin', 'factory.ts')
  const run = (command: string, ...args: string[]) => spawnSync('node', [bin, command, clone, ...args], { encoding: 'utf8', timeout: 30_000, env: { ...process.env, FACTORY_HOME: home } })
  return { clone, home, build: (...args: string[]) => run('build', ...args), status: () => run('status') }
}

test('the build command runs the whole startup path and exits 0 when there is nothing to build', () => {
  const { home, build } = cliSetup(['develop'])
  const result = build('--base', 'develop')
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /nothing to build/)
  assert.equal(fs.existsSync(path.join(home, 'worktrees', 'owner__app', 'build.pid')), false)
})

test('a build with no --base and nothing in progress asks for one and never fetches', () => {
  const { clone, build } = cliSetup(['develop', 'main'])
  const result = build()
  assert.equal(result.status, 1)
  assert.equal(result.stderr.trim(), 'Name the base branch: factory build <repo> --base <branch>. (factory watch passes it from watch.json.)')
  assert.equal(fs.existsSync(path.join(clone, '.git', 'FETCH_HEAD')), false)
})

test('a build with no --base resumes the design in progress on its base', () => {
  const { home, build } = cliSetup(['main'], (clone) => addDesign(clone, '001-first', true))
  const store = diskStore(home)
  store.claim({ repo: 'owner/app', design: '001-first', base: 'main', startedAt: '2026-11-17T00:00:00.000Z', prs: ONE_PR, runId: 'run' })
  // A closed PR stops the resumed build before it needs GitHub or an agent.
  store.savePrReport('owner/app', { state: 'implemented', number: 1, review: { state: 'closed' }, pullRequest: { number: 7, url: 'https://example/7' } } as PrReport)
  const result = build()
  assert.equal(result.status, 2, result.stderr)
  assert.match(result.stderr, /already in progress: 001-first on main\./)
  assert.equal(JSON.parse(result.stdout).base, 'main')
})

// Two designs, the first with a finished plan, under a config with a mistyped key.
function withMistypedConfig(clone: string) {
  addDesign(clone, '001-first', true)
  addDesign(clone, '002-second', false)
  fs.writeFileSync(path.join(clone, 'factory', 'config.json'), '{ "aprover": "someone" }')
}
const MISTYPED = /factory\/config\.json: unknown key "aprover"/

test("a mistyped key in the base branch's config stops the build before a design is claimed", () => {
  const { clone, home, build } = cliSetup(['main'], withMistypedConfig)
  // The owner's own checkout is fine: the config that counts is the one on the fetched base.
  fs.rmSync(path.join(clone, 'factory', 'config.json'))
  const result = build('--base', 'main')
  assert.equal(result.status, 1)
  assert.match(result.stderr, MISTYPED)
  assert.equal(diskStore(home).claimFor('owner/app'), null)
})

test("a build merges on the approval of the approver named in the base branch's config", () => {
  const { clone, home, build } = cliSetup(['main'], (repo) => {
    addDesign(repo, '001-first', true)
    fs.writeFileSync(path.join(repo, 'factory', 'config.json'), '{ "approver": "someone" }')
  })
  // The owner's own checkout says otherwise: only the config on the fetched base counts.
  fs.rmSync(path.join(clone, 'factory', 'config.json'))
  const store = diskStore(home)
  store.claim({ repo: 'owner/app', design: '001-first', base: 'main', startedAt: '2026-11-17T00:00:00.000Z', prs: ONE_PR, runId: 'run' })
  const worktree = path.join(home, 'worktrees', 'owner__app', 'factory__001-first__pr-1')
  store.savePrReport('owner/app', { state: 'implemented', number: 1, attempts: 1, branch: 'factory/001-first/pr-1', worktree, commits: [], problems: [], implementation: DONE, pullRequest: { number: 7, url: 'https://example/7' }, gate: { state: 'clean', rounds: [], problems: [] } } as unknown as PrReport)
  const approval = { id: 'r', ...by('someone'), state: 'APPROVED', body: '', commit: { oid: 'abc' } }
  const { posted, restore } = workshopWithGitHubResponse(githubResponse({ reviews: { nodes: [approval] } }))
  try {
    const result = build('--base', 'main', '--one-design')
    assert.deepEqual(posted(), [['pr', 'merge', '7', '-R', 'owner/app', '--merge', '--match-head-commit', 'abc']], result.stderr)
    assert.match(result.stdout, /all PRs merged/)
  } finally {
    restore()
  }
})

test('with a settings file, a build acts as the account it names', () => {
  const { home, build } = cliSetup(['main'], (repo) => addDesign(repo, '001-first', true))
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ githubActor: OTHER_BOT }))
  const store = diskStore(home)
  store.claim({ repo: 'owner/app', design: '001-first', base: 'main', startedAt: '2026-11-17T00:00:00.000Z', prs: ONE_PR, runId: 'run' })
  const worktree = path.join(home, 'worktrees', 'owner__app', 'factory__001-first__pr-1')
  store.savePrReport('owner/app', { state: 'implemented', number: 1, attempts: 1, branch: 'factory/001-first/pr-1', worktree, commits: [], problems: [], implementation: DONE, pullRequest: { number: 7, url: 'https://example/7' }, gate: { state: 'clean', rounds: [], problems: [] } } as unknown as PrReport)
  const approval = { id: 'r', ...by('briankeane'), state: 'APPROVED', body: '', commit: { oid: 'abc' } }
  const { usersAsked, tokensUsed, restore } = workshopWithGitHubResponse(githubResponse({ reviews: { nodes: [approval] } }))
  try {
    const result = build('--one-design')
    assert.match(result.stdout, /all PRs merged/, result.stderr)
    assert.deepEqual(usersAsked(), ['other-bot'])
    assert.deepEqual(tokensUsed(), ['token-of-other-bot'])
  } finally {
    restore()
  }
})

test('a mistake in the settings file stops the build before a design is claimed', () => {
  const { home, build } = cliSetup(['main'], (clone) => addDesign(clone, '001-first', true))
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ github_actor: OTHER_BOT }))
  const result = build('--base', 'main')
  assert.equal(result.status, 1)
  assert.match(result.stderr, /^settings\.json: unknown key "github_actor"/)
  assert.equal(diskStore(home).claimFor('owner/app'), null)
})

test('status lists a mistyped key in the config as a reason no design can be built', () => {
  const { status } = cliSetup(['main'], withMistypedConfig)
  const result = status()
  assert.equal(result.status, 0, result.stderr)
  const statuses = JSON.parse(result.stdout) as { design: string; buildable: boolean; reasons: string[] }[]
  assert.deepEqual(statuses.map(({ design, buildable }) => [design, buildable]), [['001-first', false], ['002-second', false]])
  for (const { reasons } of statuses) assert.match(reasons.at(-1)!, MISTYPED)
  assert.match(statuses[1].reasons[0], /No finished implementation plan/)
})

test('status still lists a planned design as buildable when the config is valid', () => {
  const { status } = cliSetup(['main'], (clone) => {
    addDesign(clone, '001-first', true)
    fs.writeFileSync(path.join(clone, 'factory', 'config.json'), '{ "approver": "someone", "reviewBot": null }')
  })
  assert.deepEqual(JSON.parse(status().stdout), [{ design: '001-first', buildable: true, reasons: [] }])
})

const PUSH_CLAIM: Claim = { repo: 'owner/app', design: '007-x', base: 'main', startedAt: '2026-11-17T00:00:00.000Z', prs: ONE_PR, runId: '98093cbb-16c0-43a9-b026-cc9b1d91c47a' }

test('a push GitHub rejects is recorded with its PR, and the error still reaches the build', () => {
  const { world, eventLines } = setup([])
  const rejected = new Error('refusing to allow an OAuth App to create or update workflow')
  const workshop = recordingPushFailures({ push: () => { throw rejected } } as unknown as Workshop, world, PUSH_CLAIM)
  assert.throws(() => workshop.push('/w', 'factory/007-x/pr-2'), (error) => error === rejected)
  const [{ id: _, ...event }, ...others] = eventLines()
  assert.deepEqual(event, { repo: 'owner/app', design: '007-x', runId: PUSH_CLAIM.runId, pr: 2, at: '2026-11-17T00:00:00.000Z', type: 'git push failed' })
  assert.deepEqual(others, [])
})

test('a push rejected while opening a pull request is recorded too', () => {
  const { world, eventLines } = setup([])
  const fake = {
    push: () => { throw new Error('rejected') },
    openPullRequest(this: Workshop, worktree: string, branch: string) {
      this.push(worktree, branch)
      return { number: 7, url: 'https://example/7' }
    },
  } as unknown as Workshop
  assert.throws(() => recordingPushFailures(fake, world, PUSH_CLAIM).openPullRequest('/w', 'factory/007-x/pr-1', 'main', 'title', 'body'), /rejected/)
  assert.deepEqual(eventLines().map(({ type, pr }) => [type, pr]), [['git push failed', 1]])
})

test('a push that succeeds records nothing', () => {
  const { world } = setup([])
  const pushed: string[][] = []
  const fake = { push: (...args: string[]) => void pushed.push(args) } as unknown as Workshop
  recordingPushFailures(fake, world, PUSH_CLAIM).push('/w', 'factory/007-x/pr-2')
  assert.deepEqual(pushed, [['/w', 'factory/007-x/pr-2']])
  assert.equal(world.store.eventLog(), '')
})

test('acquireLock writes this process as the owner when no build holds the lock', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-lock-'))
  const lock = path.join(dir, 'build.pid')
  acquireLock(lock, 'owner/app', () => true)
  assert.equal(fs.readFileSync(lock, 'utf8'), String(process.pid))
})

test('acquireLock refuses rather than overwrite a live build lock', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-lock-'))
  const lock = path.join(dir, 'build.pid')
  fs.writeFileSync(lock, '424242')
  assert.throws(() => acquireLock(lock, 'owner/app', (pid) => pid === 424242), /already running on owner\/app \(process 424242\)/)
  assert.equal(fs.readFileSync(lock, 'utf8'), '424242')
})

test('acquireLock takes over a stale lock whose process is gone', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-lock-'))
  const lock = path.join(dir, 'build.pid')
  fs.writeFileSync(lock, '424242')
  acquireLock(lock, 'owner/app', () => false)
  assert.equal(fs.readFileSync(lock, 'utf8'), String(process.pid))
})

test('lockHeld is true only while the process named in the lock is alive', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-lock-'))
  const lock = path.join(dir, 'build.pid')
  assert.equal(lockHeld(lock), false)
  assert.equal(fs.existsSync(lock), false)
  fs.writeFileSync(lock, String(process.pid))
  assert.equal(lockHeld(lock), true)
  fs.writeFileSync(lock, String(spawnSync('true').pid))
  assert.equal(lockHeld(lock), false)
})
