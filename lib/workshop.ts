import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import { DEFAULT_MODEL, runAgent } from './agents.ts'
import { removeWorktree, scratchDir } from './cleanup.ts'
import { readDesign } from './design.ts'
import { readApprovedPlan, reasonsNotBuildable } from './readiness.ts'
import { evidenceDir, evidenceNote, evidenceStampOf, publishEvidenceFiles } from './evidence.ts'
import type { RepoConfig, RiskFactor } from './repoConfig.ts'
import { effectiveRiskFactors } from './risk.ts'
import type { GithubActor } from './settings.ts'
import type { FixWave, Implementation, PublishedEvidence, PullRequest, ReviewWave } from './store.ts'
import type { PlannedPr } from './types.ts'

export interface BreakFinding {
  severity: 'P0' | 'P1' | 'P2' | 'P3'
  where: string
  problem: string
}

export interface ExcessFinding {
  where: string
  delete: string
  breaks: string
}

// One unresolved review thread that is waiting on the author, or one top-level comment from the owner
// (the repo's approver).
export interface ReviewItem {
  id: string
  kind: 'thread' | 'comment'
  // The GitHub comment a reaction goes on.
  latest: string
  fromOwner: boolean
  where?: string
  text: string
}

export interface MergedPullRequest extends PullRequest {
  title: string
}

export interface PullRequestState {
  state: 'open' | 'merged' | 'closed'
  head: string
  // The branch GitHub would merge this PR into. Auto-merge refuses unless it still equals the build's base, so a
  // retargeted PR (whose diff against the old base looks safe) is never merged against a different base unseen.
  base: string
  // The commit at the tip of that base branch on GitHub. Auto-merge refuses unless the base the factory diffed risk
  // against matches it, so a base rewritten while the PR waits cannot hide a risky file.
  baseOid: string
  approved: boolean
  conflicts: boolean
  // False while GitHub still reports mergeable as UNKNOWN (it is computing). Auto-merge waits rather than guess.
  mergeKnown: boolean
  // GitHub marks the PR a draft (e.g. the owner converted it to pause it). Auto-merge waits.
  draft: boolean
  checks: 'pending' | 'passed' | 'failed'
  failedChecks: string[]
  // Null when the repo has no review bot, or its bot has not scored the PR.
  reviewBotScore: number | null
  // Whether the review bot has a finished, passing check on the exact head commit — i.e. its score is the verdict on
  // what would merge, not a stale score from an earlier push. Auto-merge requires it; always false with no review bot.
  reviewBotReviewedHead: boolean
  // Any human (not just the approver) has a CHANGES_REQUESTED review outstanding. Auto-merge refuses.
  humanChangesRequested: boolean
  items: ReviewItem[]
  // Whether the owner has ever commented, reviewed, or spoken in a review thread. Stays true after the thread is
  // answered or resolved, so it records that a human looked at the PR. Also forced true when the fetched history is
  // truncated, so an un-paged history is never read as "owner absent".
  ownerEngaged: boolean
}

export interface Workshop {
  prepareWorktree(base: string, branch: string): string
  mergeBase(worktree: string, base: string): 'merged' | 'conflicts'
  implement(worktree: string, prompt: string, step: string): Promise<Implementation>
  breakIt(worktree: string, prompt: string, step: string): Promise<{ findings: BreakFinding[] }>
  auditExcess(worktree: string, prompt: string, step: string): Promise<{ findings: ExcessFinding[] }>
  fix(worktree: string, prompt: string, step: string): Promise<FixWave>
  // A read-only run that writes the owner a briefing on why a PR stopped for them.
  briefOwner(worktree: string, prompt: string, step: string): Promise<{ brief: string }>
  head(worktree: string): string
  linesChanged(worktree: string, since: string): { added: number; deleted: number }
  commitMessages(worktree: string, base: string): string[]
  // Files the branch changes against the base.
  changedPaths(worktree: string, base: string): string[]
  // Fetches the base branch from origin (refreshing the local origin/<base> that changedPaths diffs against) and
  // returns its current tip commit, so the gate can confirm the base it judged risk against is the one GitHub merges.
  remoteBaseOid(base: string): string
  autoMergeEnabled(): boolean
  riskFactors(): RiskFactor[]
  uncommittedFiles(worktree: string): string[]
  // Moves the design to factory/done in one commit; false when it is already there.
  markDesignBuilt(worktree: string, design: string): boolean
  // Whether the design still sits in factory/ready on the base, so its move to factory/done is still owed. A design
  // whose PRs are all merged but that is still in factory/ready was never moved by a last-PR build and needs the owner.
  designAwaitingDone(design: string): boolean
  // The owner's answers to earlier blockers (Answers.md in the design's folder); null when there are none. Answers sent
  // from marge are committed on the PR's branch, so the PR's worktree is read first (ready, then done, where the last
  // PR moves the folder), then the base view.
  ownerAnswers(design: string, worktree?: string): string | null
  openPullRequest(worktree: string, branch: string, base: string, title: string, body: string): PullRequest
  // The pull request GitHub still shows as merged into `base` from this head branch, or null. Found even after the
  // branch is deleted on merge (GitHub keeps the PR by its head ref), so an already-merged PR is recognised when the
  // local store has lost track of it. Carries the title so the caller can tell whether it is still the planned work.
  mergedPullRequest(branch: string, base: string): MergedPullRequest | null
  // Changes whenever evidence is recorded again, by the repo's own tooling (its factory/evidence script, or else its
  // `ux-evidence-publish` Makefile target) or in the scratch folder. Never throws: a script that fails is in the stamp.
  evidenceStamp(worktree: string): string
  // Publishes what the repo's own tooling recorded, and posts the recordings and interface changes the implementer
  // listed in its scratch folder's evidence/evidence.json; returns that comment and where GitHub hosts each recording, or
  // null when nothing was posted. When neither
  // shows evidence, or publishing fails, a comment on the PR says so instead. Never throws for an evidence problem.
  publishEvidence(worktree: string, number: number, changesScreens: boolean): PublishedEvidence | null
  pullRequestState(number: number): PullRequestState
  answerReview(worktree: string, prompt: string, step: string): Promise<ReviewWave>
  push(worktree: string, branch: string): void
  // Marks a comment as seen with an eyes reaction.
  acknowledge(item: ReviewItem): void
  reply(number: number, item: ReviewItem, body: string, resolve: boolean): void
  requestReview(number: number): void
  merge(number: number, head: string): void
  // Removes a merged PR's worktree, local branch, and scratch folder; leaves it if it still has unpushed commits.
  discardWorktree(worktree: string, branch: string, base: string): void
  wait(): Promise<void>
}

// The problem a branch has once its design folder or finished plan changed. Every run checks the plan before it does
// anything, so no run can get past it, and the PR asks the owner at once (see ownerQuestion).
export const PLAN_CHANGED = 'The design folder or its plan was changed.'

export function planIsIntact(worktree: string, design: string): boolean {
  return planDrift(worktree, design).length === 0
}

// Why the worktree's design and finished plan are not the ones a build can go on with, or [] when they are: the plan
// must still be finished for the design beside it and, given the build's PRs, list exactly those PRs.
export function planDrift(worktree: string, design: string, prs?: PlannedPr[]): string[] {
  try {
    const current = readDesign(worktree, design.slice(0, 3))
    const reasons = reasonsNotBuildable(worktree, current)
    if (reasons.length > 0) return reasons
    if (prs && !isDeepStrictEqual(readApprovedPlan(worktree, current).prs, prs)) return ['Its PRs differ from the ones this build started from.']
    return []
  } catch (error) {
    return [(error as Error).message]
  }
}

export function branchProblems(workshop: Workshop, worktree: string, base: string, design: string): string[] {
  const commits = workshop.commitMessages(worktree, base)
  const uncommitted = workshop.uncommittedFiles(worktree)
  return [
    ...(commits.length === 0 ? ['No commits were made.'] : []),
    ...(commits.some((message) => /co-authored-by/i.test(message)) ? ['A commit message has a Co-Authored-By line.'] : []),
    ...(uncommitted.length > 0 ? [`Uncommitted changes: ${uncommitted.join(', ')}`] : []),
    ...(planIsIntact(worktree, design) ? [] : [PLAN_CHANGED]),
  ]
}

const IMPLEMENT_TIMEOUT_MS = 4 * 60 * 60 * 1000
const REVIEW_TIMEOUT_MS = 20 * 60 * 1000
const schema = (name: string) => path.join(import.meta.dirname, '..', 'schemas', `${name}.json`)

const POLL_MS = 2 * 60 * 1000

// Pushes a branch as the factory's GitHub account, whatever credentials the clone itself was set up with. The report
// server's token is left out, so the repo's pre-push hook never sees it.
export function pushBranch(worktree: string, repoId: string, branch: string, actor: GithubActor, timeoutMs?: number): void {
  const { FACTORY_REPORT_TOKEN: _, ...env } = process.env
  execFileSync('git', ['-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential', 'push', `https://github.com/${repoId}.git`, branch], { cwd: worktree, encoding: 'utf8', env: { ...env, GH_TOKEN: actorToken(actor) }, timeout: timeoutMs })
}

function actorToken({ login }: GithubActor): string {
  try {
    return execFileSync('gh', ['auth', 'token', '--user', login], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    throw new Error(`gh is not signed in as ${login}. Run: gh auth login, sign in as ${login}, then gh auth switch to go back to your own account.`)
  }
}

// A GitHub/git failure worth retrying: a transient server, network, or rate-limit blip, never a 4xx or a real
// error. A one-off HTTP 504 on a read used to abort a whole build and park the repo (see the 2026-11-29 spec).
const TRANSIENT = /HTTP 50[234]\b|\btimed? ?out\b|could not resolve host|connection (?:reset|refused)|rate limit|submitted too quickly/i
export function isTransient(error: unknown): boolean {
  const text = `${String((error as { stderr?: unknown })?.stderr ?? '')} ${String((error as Error)?.message ?? '')}`
  return TRANSIENT.test(text)
}

// Synchronous sleep, so retry fits the synchronous `gh`/`git` call sites without rippling async through them.
const sleepSync = (ms: number) => { if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) }

// Run an IDEMPOTENT subprocess call, retrying only transient failures with backoff. Never wrap a mutation: on a
// 504 the write may already have landed, so a retry could double-post. Mutations recover via the watcher cooldown.
export function retryTransient<T>(run: () => T, opts: { attempts?: number; delayMs?: (attempt: number) => number } = {}): T {
  const attempts = opts.attempts ?? 3
  const delayMs = opts.delayMs ?? ((attempt) => 2000 * 2 ** (attempt - 1))
  for (let attempt = 1; ; attempt++) {
    try {
      return run()
    } catch (error) {
      if (attempt >= attempts || !isTransient(error)) throw error
      sleepSync(delayMs(attempt))
    }
  }
}

const STATE_QUERY = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){
  state headRefOid baseRefName baseRefOid isDraft mergeable
  reviews(last:100){pageInfo{hasPreviousPage} nodes{id databaseId author{login} state body commit{oid}}}
  comments(last:100){pageInfo{hasPreviousPage} nodes{id databaseId author{login} body}}
  reviewThreads(first:100){pageInfo{hasNextPage} nodes{id isResolved path line comments(first:50){pageInfo{hasNextPage} nodes{id author{login} body}}}}
  commits(last:1){nodes{commit{statusCheckRollup{contexts(first:100){pageInfo{hasNextPage} nodes{... on CheckRun{name status conclusion} ... on StatusContext{context state}}}}}}}
}}}`

// A factory-owned checkout of the base branch as GitHub has it, so picking the next design never depends on the owner's checkout.
export function baseView(repo: string, worktreesDir: string, base: string): string {
  const view = path.join(worktreesDir, 'base')
  retryTransient(() => git(repo, 'fetch', 'origin', base))
  if (fs.existsSync(view)) git(view, 'checkout', '--detach', `origin/${base}`)
  else git(repo, 'worktree', 'add', '--detach', view, `origin/${base}`)
  return view
}

const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim()

const FAILURE_LINES = 20

// How long the repo's own evidence command may run before it is stopped and reported, so it never stalls the build.
const EVIDENCE_TIMEOUT_MS = 10 * 60 * 1000
const TOKEN_VARIABLES = ['GH_TOKEN', 'GITHUB_TOKEN', 'FACTORY_REPORT_TOKEN']

// The end of what a failed command printed, and the error itself when it printed nothing or ran out of time.
function failureText(error: unknown): string {
  const { stdout, stderr, message, code } = error as { stdout?: string; stderr?: string; message: string; code?: string }
  // Errors last, so they are what is kept.
  const printed = [stdout, stderr, code === 'ETIMEDOUT' ? message : ''].map((text) => (text ?? '').trimEnd()).filter(Boolean).join('\n')
  return (printed || message).trim().split('\n').slice(-FAILURE_LINES).join('\n')
}

const evidenceScript = (worktree: string) => path.join(worktree, 'factory', 'evidence')

function isExecutable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

// How the repo itself publishes evidence, text that changes whenever it records some, and whether it has recorded any.
function repoEvidence(worktree: string, timeout: number): { publisher: 'script' | 'make' | null; stamp: string; recorded: boolean } {
  if (fs.existsSync(evidenceScript(worktree))) {
    try {
      const stamp = execFileSync(evidenceScript(worktree), ['stamp'], { cwd: worktree, encoding: 'utf8', stdio: 'pipe', timeout, killSignal: 'SIGKILL' }).trim()
      return { publisher: 'script', stamp, recorded: stamp !== '' }
    } catch (error) {
      return { publisher: 'script', stamp: `stamp failed: ${(error as Error).message.trim()}`, recorded: false }
    }
  }
  const makefile = path.join(worktree, 'Makefile')
  if (!fs.existsSync(makefile) || !/^ux-evidence-publish:/m.test(fs.readFileSync(makefile, 'utf8'))) return { publisher: null, stamp: '', recorded: false }
  const artifacts = path.join(worktree, '.qa-artifacts')
  const results = fs.existsSync(artifacts)
    ? fs.readdirSync(artifacts).sort().map((id) => path.join(artifacts, id, 'result.json')).filter((file) => fs.existsSync(file)).map((file) => fs.readFileSync(file, 'utf8'))
    : []
  const stamp = results.join('\n')
  return { publisher: 'make', stamp, recorded: stamp !== '' }
}

export function realWorkshop(repo: string, repoId: string, worktreesDir: string, runDir: string, model: string, config: RepoConfig, actor: GithubActor, evidenceTimeoutMs = EVIDENCE_TIMEOUT_MS): Workshop {
  const actorGitEnv = { GIT_AUTHOR_NAME: actor.name, GIT_AUTHOR_EMAIL: actor.email, GIT_COMMITTER_NAME: actor.name, GIT_COMMITTER_EMAIL: actor.email }
  const asActor = (cwd: string) => ({ cwd, encoding: 'utf8' as const, env: { ...process.env, GH_TOKEN: actorToken(actor) } })
  const gh = (...args: string[]) => execFileSync('gh', args, asActor(process.cwd())).trim()
  const ghRead = (...args: string[]) => retryTransient(() => gh(...args))
  const writer = (schemaName: string, cwd: string, prompt: string, step: string) => {
    const tmpdir = scratchDir(worktreesDir, cwd)
    fs.mkdirSync(tmpdir, { recursive: true })
    return runAgent({ vendor: 'claude', model, prompt, schemaFile: schema(schemaName), cwd, runDir, step, canWrite: true, skills: config.skills, timeoutMs: IMPLEMENT_TIMEOUT_MS, env: { ...actorGitEnv, TMPDIR: tmpdir } })
  }
  const reviewer = (schemaName: string, cwd: string, prompt: string, step: string) =>
    runAgent({ vendor: 'outside', model: DEFAULT_MODEL.outside, prompt, schemaFile: schema(schemaName), cwd, runDir, step, timeoutMs: REVIEW_TIMEOUT_MS })
  return {
    prepareWorktree(base, branch) {
      const worktree = path.join(worktreesDir, branch.replaceAll('/', '__'))
      if (fs.existsSync(worktree)) return worktree
      retryTransient(() => git(repo, 'fetch', 'origin', base))
      fs.mkdirSync(worktreesDir, { recursive: true })
      git(repo, 'worktree', 'add', '-b', branch, worktree, `origin/${base}`)
      return worktree
    },
    mergeBase(worktree, base) {
      retryTransient(() => git(worktree, 'fetch', 'origin', base))
      try {
        execFileSync('git', ['-C', worktree, 'merge', '--no-edit', `origin/${base}`], { env: { ...process.env, ...actorGitEnv } })
        return 'merged'
      } catch {
        if (git(worktree, 'diff', '--name-only', '--diff-filter=U') === '') throw new Error(`Could not merge origin/${base} into ${worktree}`)
        return 'conflicts'
      }
    },
    implement: (worktree, prompt, step) => writer('implementation', worktree, prompt, step) as Promise<Implementation>,
    breakIt: (worktree, prompt, step) => reviewer('gate-break', worktree, prompt, step) as Promise<{ findings: BreakFinding[] }>,
    auditExcess: (worktree, prompt, step) => reviewer('gate-excess', worktree, prompt, step) as Promise<{ findings: ExcessFinding[] }>,
    fix: (worktree, prompt, step) => writer('gate-fix', worktree, prompt, step) as Promise<FixWave>,
    briefOwner: (worktree, prompt, step) =>
      runAgent({ vendor: 'claude', model, prompt, schemaFile: schema('owner-brief'), cwd: worktree, runDir, step, timeoutMs: REVIEW_TIMEOUT_MS }) as Promise<{ brief: string }>,
    head: (worktree) => git(worktree, 'rev-parse', 'HEAD'),
    linesChanged(worktree, since) {
      const rows = git(worktree, 'diff', '--numstat', `${since}..HEAD`).split('\n').filter(Boolean).map((row) => row.split('\t'))
      const sum = (column: number) => rows.reduce((total, row) => total + (Number(row[column]) || 0), 0)
      return { added: sum(0), deleted: sum(1) }
    },
    commitMessages: (worktree, base) => git(worktree, 'log', '--format=%B%x00', `origin/${base}..HEAD`).split('\0').map((message) => message.trim()).filter(Boolean),
    // `-z` emits NUL-separated, unquoted paths (so a non-ASCII name still matches a glob); `--no-renames` lists both
    // sides of a rename (so moving a file out of a risk area is still seen). Uses execFileSync directly, not the `git`
    // helper, whose `.trim()` would corrupt a path with leading whitespace.
    changedPaths: (worktree, base) =>
      execFileSync('git', ['-C', worktree, 'diff', '--name-only', '-z', '--no-renames', `origin/${base}...HEAD`], { encoding: 'utf8' })
        .split('\0')
        .filter(Boolean),
    remoteBaseOid: (base) => {
      retryTransient(() => git(repo, 'fetch', 'origin', base))
      return git(repo, 'rev-parse', `origin/${base}`)
    },
    autoMergeEnabled: () => config.autoMerge,
    riskFactors: () => effectiveRiskFactors(config),
    uncommittedFiles: (worktree) => git(worktree, 'status', '--porcelain').split('\n').filter(Boolean),
    markDesignBuilt(worktree, design) {
      if (!fs.existsSync(path.join(worktree, 'factory', 'ready', design))) return false
      fs.mkdirSync(path.join(worktree, 'factory', 'done'), { recursive: true })
      git(worktree, 'mv', `factory/ready/${design}`, `factory/done/${design}`)
      execFileSync('git', ['-C', worktree, 'commit', '-m', `chore: mark design ${design} as built`], { env: { ...process.env, ...actorGitEnv } })
      return true
    },
    // baseView keeps worktreesDir/base checked out to origin/base, so this reflects whether base still holds the design in ready.
    designAwaitingDone: (design) => fs.existsSync(path.join(worktreesDir, 'base', 'factory', 'ready', design)),
    ownerAnswers(design, worktree) {
      const inWorktree = worktree ? ['ready', 'done'].map((folder) => path.join(worktree, 'factory', folder, design, 'Answers.md')) : []
      const file = [...inWorktree, path.join(worktreesDir, 'base', 'factory', 'ready', design, 'Answers.md')].find((candidate) => fs.existsSync(candidate))
      return file ? fs.readFileSync(file, 'utf8') : null
    },
    openPullRequest(worktree, branch, base, title, body) {
      const options = asActor(worktree)
      const gh = (...args: string[]) => execFileSync('gh', args, options).trim()
      this.push(worktree, branch)
      const existing = JSON.parse(retryTransient(() => gh('pr', 'list', '-R', repoId, '--head', branch, '--state', 'open', '--json', 'number,url')))[0] as PullRequest | undefined
      const url = existing?.url ?? gh('pr', 'create', '-R', repoId, '--head', branch, '--base', base, '--title', title, '--body', body)
      return { number: Number(url.split('/').pop()), url }
    },
    mergedPullRequest(branch, base) {
      const rows = JSON.parse(ghRead('pr', 'list', '-R', repoId, '--head', branch, '--base', base, '--state', 'merged', '--json', 'number,url,title')) as MergedPullRequest[]
      return rows[0] ?? null
    },
    evidenceStamp: (worktree) => [repoEvidence(worktree, evidenceTimeoutMs).stamp, evidenceStampOf(evidenceDir(scratchDir(worktreesDir, worktree)))].join('\n'),
    publishEvidence(worktree, number, changesScreens) {
      // Read before publishing, since a publisher may clean up what it uploaded.
      const repo = repoEvidence(worktree, evidenceTimeoutMs)
      const failures: string[] = []
      // A command that traces what it runs prints its tokens, which must not reach the PR.
      const tokens = TOKEN_VARIABLES.map((name) => process.env[name]?.trim() ?? '')
      const runPublisher = (command: string, ...args: string[]) => {
        try {
          const options = asActor(worktree)
          tokens.push(options.env.GH_TOKEN)
          execFileSync(command, args, { ...options, timeout: evidenceTimeoutMs, killSignal: 'SIGKILL' })
        } catch (error) {
          failures.push(failureText(error))
        }
      }
      if (repo.publisher === 'script') {
        if (!isExecutable(evidenceScript(worktree))) failures.push('factory/evidence is not executable')
        else if (!repo.recorded && repo.stamp !== '') failures.push(`factory/evidence ${repo.stamp}`)
        else if (repo.recorded) runPublisher(evidenceScript(worktree), 'publish', String(number))
      } else if (repo.publisher === 'make') runPublisher('make', 'ux-evidence-publish', `PR=${number}`)
      const repoRecorded = repo.recorded && failures.length === 0
      const dir = evidenceDir(scratchDir(worktreesDir, worktree))
      let published: PublishedEvidence | null = null
      try {
        published = publishEvidenceFiles(dir, (body, attachments) => {
          const options = asActor(dir)
          const url = execFileSync('gh', ['pr', 'comment', String(number), '-R', repoId, '--body', body, ...attachments.flatMap((file) => ['--attach', file])], options).trim()
          const id = /issuecomment-(\d+)/.exec(url)?.[1]
          if (!id) throw new Error(`gh pr comment did not return a comment address for the evidence on PR ${number}: ${url}`)
          if (attachments.length === 0) return { url, body }
          return { url, body: ghRead('api', `repos/${repoId}/issues/comments/${id}`, '--jq', '.body') }
        })
      } catch (error) {
        failures.push(failureText(error))
      }
      const failure = tokens.filter(Boolean).reduce((text, token) => text.replaceAll(token, '***'), failures.join('\n'))
      const note = evidenceNote({ posted: published !== null, repoRecorded, changesScreens, failure: failures.length > 0 ? failure : null })
      if (note !== null) {
        try {
          gh('pr', 'comment', String(number), '-R', repoId, '--body', note)
        } catch (error) {
          console.error(`could not say on PR ${number} what happened to its evidence: ${failureText(error)}\n${note}`)
        }
      }
      return published
    },
    push: (worktree, branch) => pushBranch(worktree, repoId, branch, actor),
    pullRequestState(number) {
      const [owner, name] = repoId.split('/')
      const pr = JSON.parse(ghRead('api', 'graphql', '-f', `query=${STATE_QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${number}`)).data.repository.pullRequest
      const contexts = pr.commits.nodes[0].commit.statusCheckRollup?.contexts
      const checks: { name?: string; context?: string; status?: string; conclusion?: string; state?: string }[] = contexts?.nodes ?? []
      const checkName = (check: (typeof checks)[number]) => check.name ?? check.context ?? 'a check'
      const checkPending = (check: (typeof checks)[number]) => (check.status ?? 'COMPLETED') !== 'COMPLETED' || ['PENDING', 'EXPECTED'].includes(check.state ?? '')
      // Allowlist, not denylist: only an explicitly-successful conclusion passes, so an unhandled or missing conclusion
      // on a finished check counts as a failure rather than slipping through as "passed".
      const checkPasses = (check: (typeof checks)[number]) => ['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(check.conclusion ?? check.state ?? '')
      // A truncated contexts page means we cannot confirm every check passed; treat it as still pending (fail-safe).
      const checksTruncated = contexts?.pageInfo?.hasNextPage ?? false
      const pending = checksTruncated || checks.some(checkPending)
      const failedChecks = checks
        .filter((check) => !checkPending(check) && !checkPasses(check))
        .map(checkName)
        .filter((check) => !config.reviewBot?.isItsCheck(check))
      const login = (node: { author: { login: string } | null }) => node.author?.login ?? ''
      // GitHub logins are case-insensitive.
      const byApprover = (node: Parameters<typeof login>[0]) => login(node).toLowerCase() === config.approver.toLowerCase()
      const verdict = pr.reviews.nodes.filter((review: any) => byApprover(review) && ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(review.state)).at(-1)
      const bot = config.reviewBot
      const isBot = (node: Parameters<typeof login>[0]) => !!bot && login(node).toLowerCase() === bot.login.toLowerCase()
      const botComment = bot && pr.comments.nodes.filter((comment: any) => isBot(comment)).at(-1)
      // The bot's score is only trustworthy if the bot's own check actually reviewed the head commit (the
      // statusCheckRollup is the head commit's), proving the score is the verdict on what would merge, not a stale one.
      // A SKIPPED check is not a completed review, so only SUCCESS/NEUTRAL count — not the full pass-allowlist.
      const reviewBotReviewedHead = !!bot && checks.some((check) => bot.isItsCheck(checkName(check)) && ['SUCCESS', 'NEUTRAL'].includes(check.conclusion ?? ''))
      // Any human (not the bot) with changes requested holds the PR, even a non-approver or the owner's second account.
      const humanChangesRequested = pr.reviews.nodes.some((review: any) => review.state === 'CHANGES_REQUESTED' && !isBot(review))
      const threads: ReviewItem[] = pr.reviewThreads.nodes
        .filter((thread: any) => !thread.isResolved && login(thread.comments.nodes.at(-1)).toLowerCase() !== actor.login.toLowerCase())
        .map((thread: any) => ({
          id: thread.id,
          kind: 'thread',
          latest: thread.comments.nodes.at(-1).id,
          fromOwner: thread.comments.nodes.some((comment: any) => byApprover(comment)),
          where: `${thread.path}${thread.line ? `:${thread.line}` : ''}`,
          text: thread.comments.nodes.map((comment: any) => `${login(comment)}: ${comment.body}`).join('\n\n'),
        }))
      const comments: ReviewItem[] = [...pr.comments.nodes, ...pr.reviews.nodes]
        .filter((comment: any) => byApprover(comment) && comment.body.trim() !== '')
        .map((comment: any) => ({ id: comment.id, kind: 'comment', latest: comment.id, fromOwner: true, text: comment.body }))
      // If any of these histories is truncated, an early owner action could be off-page; treat an un-paged history as
      // possible owner engagement rather than read it as "owner absent".
      const truncated =
        (pr.reviews.pageInfo?.hasPreviousPage ?? false) ||
        (pr.comments.pageInfo?.hasPreviousPage ?? false) ||
        (pr.reviewThreads.pageInfo?.hasNextPage ?? false) ||
        pr.reviewThreads.nodes.some((thread: any) => thread.comments.pageInfo?.hasNextPage ?? false)
      const ownerEngaged =
        truncated || verdict !== undefined || comments.length > 0 || pr.reviewThreads.nodes.some((thread: any) => thread.comments.nodes.some((comment: any) => byApprover(comment)))
      return {
        state: pr.state === 'MERGED' ? 'merged' : pr.state === 'CLOSED' ? 'closed' : 'open',
        head: pr.headRefOid,
        base: pr.baseRefName,
        baseOid: pr.baseRefOid,
        approved: verdict?.state === 'APPROVED' && verdict.commit?.oid === pr.headRefOid,
        conflicts: pr.mergeable === 'CONFLICTING',
        mergeKnown: pr.mergeable !== 'UNKNOWN',
        draft: !!pr.isDraft,
        checks: pending ? 'pending' : failedChecks.length > 0 ? 'failed' : 'passed',
        failedChecks,
        reviewBotScore: bot && botComment ? bot.score(botComment.body) : null,
        reviewBotReviewedHead,
        humanChangesRequested,
        items: [...threads, ...comments],
        ownerEngaged,
      }
    },
    answerReview: (worktree, prompt, step) => writer('review-fix', worktree, prompt, step) as Promise<ReviewWave>,
    acknowledge: (item) => void gh('api', 'graphql', '-f', 'query=mutation($subject:ID!){addReaction(input:{subjectId:$subject,content:EYES}){reaction{id}}}', '-f', `subject=${item.latest}`),
    reply(number, item, body, resolve) {
      if (item.kind === 'comment') {
        gh('pr', 'comment', String(number), '-R', repoId, '--body', `> ${item.text.split('\n')[0]}\n\n${body}`)
        return
      }
      gh('api', 'graphql', '-f', 'query=mutation($thread:ID!,$body:String!){addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$thread,body:$body}){comment{id}}}', '-f', `thread=${item.id}`, '-f', `body=${body}`)
      if (resolve) gh('api', 'graphql', '-f', 'query=mutation($thread:ID!){resolveReviewThread(input:{threadId:$thread}){thread{id}}}', '-f', `thread=${item.id}`)
    },
    requestReview(number) {
      if (!config.reviewBot) throw new Error(`${repoId} has no review bot to ask for another review of PR ${number}.`)
      gh('pr', 'comment', String(number), '-R', repoId, '--body', config.reviewBot.reReviewComment)
    },
    merge: (number, head) => void gh('pr', 'merge', String(number), '-R', repoId, '--merge', '--match-head-commit', head),
    discardWorktree: (worktree, branch, base) => void removeWorktree(repo, worktreesDir, worktree, branch, base, true),
    wait: () => new Promise((resolve) => setTimeout(resolve, POLL_MS)),
  }
}
