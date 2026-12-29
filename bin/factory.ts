#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'

import { DEFAULT_MODEL, OTHER_VENDOR, runAgent } from '../lib/agents.ts'
import { readDesign } from '../lib/design.ts'
import { describeEarlierReviews, earlierReviews, finalizePlan, saveReviewFindings } from '../lib/finalize.ts'
import { abandon, acquireLock, finish, isAlive, realWorld, startOrResume } from '../lib/build.ts'
import { removeDesignWorktrees } from '../lib/cleanup.ts'
import { buildDesign, recordingPushFailures, waitsOnOwner } from '../lib/implement.ts'
import { diskStore } from '../lib/store.ts'
import { previewBody, realSyncEffects, repoIdOfClone, reportTarget, resolvedEvents, syncLoop, watchedRepos } from '../lib/sync.ts'
import type { OnboardingSource } from '../lib/sync.ts'
import { failureDetail, realGithubDeps } from '../lib/github.ts'
import { digest, digestOptions, renderDigest } from '../lib/digest.ts'
import { buildRunning, checkOptions, eligiblePrs, outsideJudge, readScores, scoreRun } from '../lib/score.ts'
import type { ScoreOptions } from '../lib/score.ts'
import { checkLoop, checkOnce, fileResultStore } from '../lib/repos.ts'
import type { ResultStore, StoredResult } from '../lib/repos.ts'
import { createOnboarder, pendingAnswers, realClone } from '../lib/onboard.ts'
import { createOwnerAnswerer } from '../lib/ownerAnswers.ts'
import type { OwnerAnswerer } from '../lib/ownerAnswers.ts'
import type { Onboarder } from '../lib/onboard.ts'
import { gatherRecords, headline, publishWindow, renderReport, reportWindow, summarize, traceFolderFor } from '../lib/metrics.ts'
import { alreadyPublished, publishReport } from '../lib/publish.ts'
import { requirements } from '../lib/requirements.ts'
import { loadWatchConfig, realIsGitClone, realWatchEffects, WAITING_ON_OWNER_EXIT, watch } from '../lib/watch.ts'
import type { Paused } from '../lib/watch.ts'
import { baseView, pushBranch, realWorkshop } from '../lib/workshop.ts'
import { designValues, renderPrompt } from '../lib/prompts.ts'
import { designStatuses } from '../lib/readiness.ts'
import { readRepoConfig } from '../lib/repoConfig.ts'
import { readSettings } from '../lib/settings.ts'
import { readSignatures } from '../lib/signatures.ts'
import type { Signature } from '../lib/signatures.ts'
import type { Review, Vendor } from '../lib/types.ts'

const USAGE = `Usage:
  factory finalize <repo-path> [design-number] [--author claude|outside] [--reviewer-model <tier|id>]
                                  check ImplementationPlan.md, have the other vendor review it, and mark it finished
                                  (no number: the first design without a finished plan; --author is who wrote the plan;
                                   --reviewer-model takes a tier—heavy|mid|light—when --author is claude, or a Claude
                                   model ID when --author is outside; outside-voice models live in ~/.config/outside-voice.conf)
  factory status <repo-path>      list factory/ready and say which have a finished plan and can be built
  factory build <repo-path> [--base <branch>] [--model <id>] [--one-design]
                                  start the next design on the base branch as GitHub has it (or continue the one in progress) and implement its next PR
                                  in a fresh worktree, or finish one that needs attention (three attempts at most), then put it
                                  through the review gate (the outside model tries to break it and audits it for excess, the implementer
                                  fixes, three rounds at most), then push it and open its PR as the factory's bot account (settings.json, default marge-watson) and stay with it: fix or answer what reviewers say, merge it once
                                  the owner approves, and go on to the next PR and then the next design (the last PR moves its design to factory/done;
                                  --one-design stops once the current design is finished); --base is the branch its PRs go into, required unless a
                                  build is in progress, which carries on with its own)
  factory abandon <repo-path>     give up the design in progress so the next build can start
  factory watch [--config <path>] keep a factory build running for every repo in the config (default
                                  $FACTORY_HOME/watch.json), building new designs unattended until stopped with
                                  SIGTERM; a repo whose build exits non-zero is left until the watcher restarts;
                                  reports every change, and a heartbeat each minute, to the report server
                                  (FACTORY_REPORT_TOKEN turns it on; FACTORY_REPORT_URL is the server's address, with MARGE_API_URL
                                  still accepted in its place); with it on, also checks every watched repo against the
                                  repo requirements and answers marge's add requests
  factory sync-preview [--config <path>]
                                  print the body a push would carry, checking every watched repo live on GitHub,
                                  without sending, writing or cloning anything (needs no FACTORY_REPORT_TOKEN)
  factory metrics [--since <date>] [--until <date>] [--config <path>] [--publish]
                                  report what went wrong across the PRs first started in a window (UTC days, YYYY-MM-DD, both
                                  included; default the last 30 days), how many ran clean and what each merged PR cost;
                                  writes nothing, so it can run while builds do; --publish (default the 7 days ending yesterday)
                                  instead posts the report to the factory repo's "Weekly run metrics" issue as the bot account
                                  and records it for the report server, once per window
  factory score [--limit <n>] [--tier heavy|mid|light] [--replay --version <v>] [--config <path>]
                                  have the outside model grade finished PRs not graded yet for the friction their environment
                                  caused, newest first (--limit default 10, --tier default heavy), and send each score to the
                                  report server; stops when a build starts; --replay grades under a draft rubric named by
                                  --version (such as 2-rc1), kept in $FACTORY_HOME/scores.jsonl and not sent
  factory digest [--days <n>] [--version <v>] [--config <path>]
                                  rank the friction factory score found in the PRs first started in the last n UTC days
                                  (default 30) by the tool calls it cost, with the known signatures and the new candidates
                                  for known-signatures.json; --version reads the scores of one rubric (default the current
                                  one); writes nothing and calls no model

  finalize exits 0 when the plan is finished, 2 when the plan needs fixing, 1 on an error.`

const HOME = process.env.FACTORY_HOME || path.join(os.homedir(), '.factory')
const SCHEMAS_DIR = path.join(import.meta.dirname, '..', 'schemas')
const SIGNATURES_FILE = path.join(import.meta.dirname, '..', 'known-signatures.json')
const OUTSIDE_LOG = path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'outside-voice', 'runs.jsonl')

async function finalize(repoArg: string, numberArg: string | undefined, options: Record<string, string | undefined>) {
  const repo = path.resolve(repoArg)
  const number = numberArg ?? designStatuses(repo).find((status) => !status.buildable)?.design.slice(0, 3)
  if (!number) throw new Error('Every design in factory/ready already has a finished plan.')
  const design = readDesign(repo, number)
  const author = (options.author || 'claude') as Vendor
  if (!(author in OTHER_VENDOR)) throw new Error(`--author must be claude or outside, not ${author}`)
  const vendor = OTHER_VENDOR[author]
  const reviewer = { vendor, model: options['reviewer-model'] || DEFAULT_MODEL[vendor] }
  const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)
  const runsDir = path.join(HOME, 'runs')
  const runDir = path.join(runsDir, `${path.basename(repo)}-${design.name}-${stamp}`)
  const earlier = earlierReviews(runsDir, path.basename(repo), design.name)
  const values = { ...designValues(design), no_delegation: renderPrompt(`parts/no-delegation-${vendor}`, {}), earlier_findings: describeEarlierReviews(earlier) }
  const report = await finalizePlan(
    repo,
    design,
    (plan) =>
      runAgent({
        ...reviewer,
        prompt: renderPrompt('review-plan', { ...values, plan }),
        schemaFile: path.join(SCHEMAS_DIR, 'review.json'),
        cwd: repo,
        runDir,
        step: 'review',
      }) as Promise<Review>,
    earlier.length,
  )
  if (report.state === 'review found problems') saveReviewFindings(runDir, report.findings)
  if (report.state === 'finished') saveReviewFindings(runDir, report.remainingFindings)
  return { ...report, design: design.name, reviewer, runDir }
}

// The push body for the real watch.json, with every repo read live and nothing sent, written or cloned.
async function syncPreview(configPath: string): Promise<string> {
  if (!fs.existsSync(configPath)) throw new Error(`No watch config at ${configPath}. Create it or pass --config.`)
  const config = loadWatchConfig(fs.readFileSync(configPath, 'utf8'), realIsGitClone, os.homedir())
  const bot = readSettings(HOME).githubActor.login
  const github = realGithubDeps(bot)
  const stored = fileResultStore(path.join(HOME, 'repo-checks.json'))
  const found = new Map<string, StoredResult | null>()
  const results: ResultStore = {
    get: (repo) => found.get(repo.toLowerCase()) ?? null,
    put: (repo, result) => void found.set(repo.toLowerCase(), result),
    greptile: (repo) => stored.greptile(repo),
    attest: () => {},
  }
  const log = (message: string) => console.error(message)
  await checkOnce({ watched: () => watchedRepos(config.repos, log), github, store: results, bot, now: () => new Date(), log })
  const onboarder: Onboarder = { receive: () => {}, answers: () => pendingAnswers(HOME), delivered: () => {}, idle: async () => {} }
  const effects = realSyncEffects(HOME, diskStore(HOME), config.repos, new Map(), async () => {}, log, { list: requirements(bot), results, onboarder })
  return previewBody(effects)
}

function traceFolder(configPath: string) {
  return traceFolderFor({
    home: HOME,
    watchText: fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : null,
    homeDir: os.homedir(),
    repoIdOf: repoIdOfClone,
  })
}

function score(configPath: string, options: ScoreOptions): Promise<number> {
  // One at a time: two would both find the same PR not graded yet, and grade and send it twice.
  const lock = path.join(HOME, 'score.pid')
  fs.mkdirSync(HOME, { recursive: true })
  acquireLock(lock, HOME, isAlive, 'factory score')
  process.on('exit', () => fs.rmSync(lock, { force: true }))
  const store = diskStore(HOME)
  const building = () => buildRunning(HOME, store)
  return scoreRun(options, {
    events: resolvedEvents(store.eventLog()),
    traceFolder: traceFolder(configPath),
    scoresFile: path.join(HOME, 'scores.jsonl'),
    store,
    judge: outsideJudge({ buildRunning: building, outsideLog: OUTSIDE_LOG }),
    buildRunning: building,
    signatures: readSignatures(SIGNATURES_FILE),
    homeDir: os.homedir(),
    now: () => new Date(),
  })
}

// What the factory's own files say about every PR, for `metrics` and `digest`.
function gather(folder: ReturnType<typeof traceFolder>, signatures: Signature[]) {
  return gatherRecords({
    eventLog: path.join(HOME, 'events.jsonl'),
    traceFolder: folder,
    outsideLog: OUTSIDE_LOG,
    worktreesDir: path.join(HOME, 'worktrees'),
    signatures,
  })
}

function digestText(configPath: string, given: { days?: string; version?: string }): string {
  const { window, version } = digestOptions(given, new Date())
  const signatures = readSignatures(SIGNATURES_FILE)
  const folder = traceFolder(configPath)
  const summary = digest({
    ...gather(folder, signatures),
    signatures,
    lines: readScores(path.join(HOME, 'scores.jsonl')),
    window,
    version,
    eligible: eligiblePrs(resolvedEvents(diskStore(HOME).eventLog()), folder),
  })
  return renderDigest(summary, window, version)
}

async function metrics(configPath: string, given: { since?: string; until?: string }, publish: boolean): Promise<string> {
  const lastWeek = publish && given.since === undefined && given.until === undefined
  const window = lastWeek ? publishWindow(new Date()) : reportWindow(given, new Date())
  const store = diskStore(HOME)
  if (publish && alreadyPublished(store, window)) return 'already published'
  const signatures = readSignatures(SIGNATURES_FILE)
  const { records, designEvents } = gather(traceFolder(configPath), signatures)
  const summary = summarize(records, designEvents, signatures, window)
  const text = renderReport(summary, window)
  if (!publish) return text
  const repo = repoIdOfClone(path.join(import.meta.dirname, '..'))
  const GH_TOKEN = await realGithubDeps(readSettings(HOME).githubActor.login).token()
  // Piped, so what gh prints on a failure reaches the log once, as the error below.
  const gh = (args: string[], input?: string) => execFileSync('gh', args, { input, encoding: 'utf8', stdio: 'pipe', env: { ...process.env, GH_TOKEN } })
  try {
    return publishReport({ store, repo, window, text, headline: headline(summary, window), gh, now: new Date().toISOString() })
  } catch (error) {
    throw new Error(failureDetail(error))
  }
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      author: { type: 'string' },
      base: { type: 'string' },
      config: { type: 'string' },
      days: { type: 'string' },
      limit: { type: 'string' },
      model: { type: 'string' },
      'one-design': { type: 'boolean' },
      publish: { type: 'boolean' },
      replay: { type: 'boolean' },
      'reviewer-model': { type: 'string' },
      since: { type: 'string' },
      tier: { type: 'string' },
      until: { type: 'string' },
      version: { type: 'string' },
    },
  })
  const [command, ...rest] = positionals
  if (command === 'status' && rest.length === 1) {
    const repo = path.resolve(rest[0])
    const statuses = designStatuses(repo)
    try {
      readRepoConfig(repo)
    } catch (error) {
      for (const status of statuses) {
        status.reasons.push((error as Error).message)
        status.buildable = false
      }
    }
    console.log(JSON.stringify(statuses, null, 2))
    return
  }
  if ((command === 'build' || command === 'abandon') && rest.length === 1) {
    const repo = path.resolve(rest[0])
    const world = realWorld(repo, diskStore(HOME), HOME)
    const worktreesDir = path.join(HOME, 'worktrees', world.repoId.replaceAll('/', '__'))
    const lock = path.join(worktreesDir, 'build.pid')
    fs.mkdirSync(worktreesDir, { recursive: true })
    // Hold the build lock across abandon too: acquireLock refuses while a live build still holds it, so abandon
    // can never release the claim or remove worktrees out from under a build in flight (a stale lock from a dead
    // process is taken over). Removing worktrees mid-build would clobber the agent working in them.
    acquireLock(lock, world.repoId, isAlive)
    process.on('exit', () => fs.rmSync(lock, { force: true }))
    if (command === 'abandon') {
      const claim = world.store.claimFor(world.repoId)
      const report = abandon(world)
      if (report.state === 'abandoned' && claim) removeDesignWorktrees(repo, worktreesDir, claim.design, claim.base)
      console.log(JSON.stringify(report, null, 2))
      return
    }
    const base = values.base || world.store.claimFor(world.repoId)?.base
    if (!base) throw new Error('Name the base branch: factory build <repo> --base <branch>. (factory watch passes it from watch.json.)')
    const { githubActor } = readSettings(HOME)
    // Hold the build lock before baseView and everything after it: baseView writes the shared `base` worktree,
    // so two builds on the same repo must never reach it at once. acquireLock (above) takes build.pid atomically
    // and refuses to overwrite a lock a live build still holds, so a second build cannot run agents in the same
    // worktrees as one already in flight. A build with nothing to build still exits 0 whenever the volume has
    // room for this few-byte write; the free-space floor keeps factory builds from ever driving the volume to
    // the point where even that would fail.
    for (;;) {
      const view = baseView(repo, worktreesDir, base)
      const config = readRepoConfig(view)
      const report = startOrResume(view, world, base)
      if (report.state !== 'started' && report.state !== 'already in progress') {
        console.log(JSON.stringify(report, null, 2))
        if (report.state !== 'nothing to build') process.exitCode = 1
        return
      }
      const runDir = path.join(HOME, 'runs', `${path.basename(repo)}-${report.design}-build`)
      console.error(`${report.state}: ${report.design} on ${base}. Agent traces: ${runDir}/traces`)
      const workshop = realWorkshop(repo, world.repoId, worktreesDir, runDir, values.model || DEFAULT_MODEL.claude, config, githubActor)
      const pr = await buildDesign(report.claim.prs, report.claim, world, recordingPushFailures(workshop, world, report.claim))
      console.log(JSON.stringify({ design: report.design, base, ...pr }, null, 2))
      if (pr.state !== 'all PRs merged') {
        // 3: it waits on the owner's answer, so the watcher holds it for one; 2: another run may get it further.
        process.exitCode = waitsOnOwner(pr) ? WAITING_ON_OWNER_EXIT : 2
        return
      }
      finish(world)
      if (values['one-design']) return
    }
  }
  if (command === 'watch' && rest.length === 0) {
    const configPath = values.config || path.join(HOME, 'watch.json')
    if (!fs.existsSync(configPath)) throw new Error(`No watch config at ${configPath}. Create it (see the factory watch design) or pass --config.`)
    const config = loadWatchConfig(fs.readFileSync(configPath, 'utf8'), realIsGitClone, os.homedir())
    const stop = new Promise<void>((resolve) => {
      const onSignal = () => resolve()
      process.once('SIGTERM', onSignal)
      process.once('SIGINT', onSignal)
    })
    const effects = realWatchEffects(import.meta.filename)
    const paused: Paused = new Map()
    const wakeWatcher = new EventTarget()
    const reporting = typeof reportTarget(process.env) !== 'string'
    let source: OnboardingSource | undefined
    let checker: Promise<void> = Promise.resolve()
    let onboarder: Onboarder | undefined
    let answerer: OwnerAnswerer | undefined
    const store = diskStore(HOME)
    if (reporting) {
      const { githubActor } = readSettings(HOME)
      const bot = githubActor.login
      const github = realGithubDeps(bot)
      const results = fileResultStore(path.join(HOME, 'repo-checks.json'))
      onboarder = createOnboarder({
        github,
        store: results,
        bot,
        home: HOME,
        configPath,
        running: config.repos,
        repoIdOf: repoIdOfClone,
        isGitClone: realIsGitClone,
        homeDir: os.homedir(),
        clone: realClone(github.token),
        now: () => new Date(),
        log: effects.log,
      })
      source = { list: requirements(bot), results, onboarder }
      // Shares the watcher's pause map and repo list, so a committed answer un-pauses the repo it is for.
      answerer = createOwnerAnswerer({
        wake: () => wakeWatcher.dispatchEvent(new Event('wake')),
        store,
        repos: config.repos,
        paused,
        repoIdOf: repoIdOfClone,
        isAlive,
        committer: { name: githubActor.name, email: githubActor.email },
        push: (worktree, repoId, branch) => pushBranch(worktree, repoId, branch, githubActor, 120_000),
        log: effects.log,
      })
      checker = checkLoop({ watched: () => watchedRepos(config.repos, effects.log), github, store: results, bot, now: () => new Date(), sleep: effects.sleep, log: effects.log }, stop).catch((error) => effects.log(`Stopped checking repos: ${error.message}`))
    }
    const sender = realSyncEffects(HOME, store, config.repos, paused, effects.sleep, effects.log, source, answerer)
    await Promise.all([
      watch(config, effects, stop, paused, wakeWatcher),
      syncLoop(process.env, sender, stop).catch((error) => effects.log(`Stopped reporting to the report server: ${error.message}`)),
      checker,
    ])
    await onboarder?.idle()
    return
  }
  if (command === 'sync-preview' && rest.length === 0) {
    console.log(await syncPreview(values.config || path.join(HOME, 'watch.json')))
    return
  }
  if (command === 'metrics' && rest.length === 0) {
    console.log(await metrics(values.config || path.join(HOME, 'watch.json'), { since: values.since, until: values.until }, values.publish ?? false))
    return
  }
  if (command === 'score' && rest.length === 0) {
    const options = checkOptions(values)
    process.exitCode = await score(values.config || path.join(HOME, 'watch.json'), options)
    return
  }
  if (command === 'digest' && rest.length === 0) {
    console.log(digestText(values.config || path.join(HOME, 'watch.json'), { days: values.days, version: values.version }))
    return
  }
  if (command !== 'finalize' || rest.length < 1 || rest.length > 2) throw new Error(USAGE)
  const report = await finalize(rest[0], rest[1], { author: values.author, 'reviewer-model': values['reviewer-model'] })
  console.log(JSON.stringify(report, null, 2))
  process.exitCode = report.state === 'finished' ? 0 : 2
}

main().catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})
