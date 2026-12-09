import type { Check, Requirement, Step } from './requirements.ts'

// The report server's rules for what the factory sends about repos (docs: 006 API contract). A body breaking any of
// them is refused whole, so everything here is checked before it is sent.

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/
export const MAX_RESULTS = 20

const REQUIREMENT_ID = /^[a-z][a-z0-9_]{0,39}$/
const REPO_PART = /^[A-Za-z0-9_.-]{1,100}$/
const SHA = /^[0-9a-f]{7,40}$/
const FULL_SHA = /^[0-9a-f]{40}$/
export const DESIGN = /^\d{3}-[A-Za-z0-9._-]{1,116}$/
const MAX_REPOS = 50
export const MAX_FIX_PROMPT = 16384
export const DETAIL_LIMIT = 300
export const STEP_TEXT_LIMIT = 400

export interface RepoEntry { repo: string; base: string; baseSha: string | null; checkedAt: string | null; checks: Check[]; fixPrompt: string | null }
export type OnboardResult =
  | ({ id: string; outcome: 'added' | 'not_added' } & Omit<RepoEntry, 'repo'>)
  | { id: string; outcome: 'cannot_open'; base: null; baseSha: null; checkedAt: null; checks: []; fixPrompt: null }
export interface OnboardRequest { id: string; repo: string; greptileInstalled: boolean }
export interface OwnerAnswer { id: string; runId: string; design: string; pr: number; text: string; author: { name: string; email: string }; sentAt: string }
export type AnswerResult =
  | { id: string; outcome: 'committed'; branch: string; commitSha: string; committedAt: string }
  | { id: string; outcome: 'not_waiting'; branch: null; commitSha: null; committedAt: null }

export const isText = (value: unknown, max: number): value is string => typeof value === 'string' && value.length > 0 && value.length <= max

export function isUtcTime(value: unknown): boolean {
  if (typeof value !== 'string' || !UTC.test(value) || Number.isNaN(Date.parse(value))) return false
  return new Date(value).toISOString().slice(0, 19) === value.slice(0, 19)
}

function isRepoName(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const parts = value.split('/')
  return parts.length === 2 && parts.every((part) => REPO_PART.test(part))
}

export function checkRequirements(list: Requirement[]): void {
  if (list.length < 1 || list.length > 30) throw new Error(`The requirement list has ${list.length} entries; the report server takes 1 to 30.`)
  const seen = new Set<string>()
  for (const requirement of list) {
    const named = `Requirement "${requirement.id}"`
    if (!REQUIREMENT_ID.test(requirement.id)) throw new Error(`${named} has an id the report server refuses.`)
    if (seen.has(requirement.id)) throw new Error(`${named} is listed twice.`)
    seen.add(requirement.id)
    if (!isText(requirement.title, 40)) throw new Error(`${named} has a title that is empty or over 40 characters.`)
    if (!isText(requirement.description, DETAIL_LIMIT)) throw new Error(`${named} has a description that is empty or over 300 characters.`)
    if (requirement.scope !== 'repo' && requirement.scope !== 'github') throw new Error(`${named} has a scope that is neither "repo" nor "github".`)
  }
}

function stepProblem(step: Step): string | null {
  if (!isText(step.title, 80)) return 'its step title is empty or over 80 characters'
  if (!isText(step.text, STEP_TEXT_LIMIT)) return 'its step text is empty or over 400 characters'
  if (!isText(step.linkLabel, 40)) return 'its step link label is empty or over 40 characters'
  if (!isText(step.url, 500) || !step.url.startsWith('https://')) return 'its step url is not an https:// address of at most 500 characters'
  return null
}

function checkProblem(check: Check, scope: Requirement['scope']): string | null {
  if (check.status !== 'pass' && check.status !== 'fail') return 'its status is neither pass nor fail'
  if (check.detail === null) {
    if (check.status === 'fail') return 'it fails without a detail'
  } else if (typeof check.detail !== 'string' || check.detail.length > DETAIL_LIMIT) return 'its detail is over 300 characters'
  const needsStep = check.status === 'fail' && scope === 'github'
  if (needsStep && !check.step) return 'it fails a github requirement without a step'
  if (!needsStep && check.step) return 'it has a step but is not a failing github requirement'
  return check.step ? stepProblem(check.step) : null
}

function fixPromptProblem(checks: Check[], fixPrompt: string | null, scopes: Map<string, Requirement['scope']>): string | null {
  const repoFails = checks.some((check) => check.status === 'fail' && scopes.get(check.requirementId) === 'repo')
  if (!repoFails) return fixPrompt === null ? null : 'it has a fix prompt but no failing repo requirement'
  if (!isText(fixPrompt, MAX_FIX_PROMPT)) return 'a repo requirement fails and its fix prompt is missing, empty or over 16,384 characters'
  return null
}

function headerProblem(base: unknown, baseSha: unknown, checkedAt: unknown): string | null {
  if (!isText(base, 200)) return 'its base is empty or over 200 characters'
  if (baseSha !== null && !(typeof baseSha === 'string' && SHA.test(baseSha))) return 'its base commit is not 7 to 40 lower-case hex characters'
  if (checkedAt !== null && !isUtcTime(checkedAt)) return 'its check time is not a UTC time'
  return null
}

const scopesOf = (list: Requirement[]) => new Map(list.map((requirement) => [requirement.id, requirement.scope]))

function cleanChecks(entry: RepoEntry, scopes: Map<string, Requirement['scope']>, log: (message: string) => void): Check[] {
  const seen = new Set<string>()
  return entry.checks.filter((check) => {
    const scope = scopes.get(check.requirementId)
    const why = !scope ? 'no such requirement' : seen.has(check.requirementId) ? 'it repeats an earlier check' : checkProblem(check, scope)
    seen.add(check.requirementId)
    if (why) log(`Not sending ${entry.repo}'s check "${check.requirementId}" to the report server: ${why}.`)
    return !why
  })
}

export function cleanRepos(entries: RepoEntry[], list: Requirement[], log: (message: string) => void): RepoEntry[] {
  const scopes = scopesOf(list)
  const listed = new Set<string>()
  const kept: RepoEntry[] = []
  const drop = (repo: string, why: string) => log(`Not sending repo "${repo}" to the report server: ${why}.`)
  for (const entry of entries) {
    if (!isRepoName(entry.repo)) drop(entry.repo, 'it is not owner/name')
    else if (listed.has(entry.repo.toLowerCase())) drop(entry.repo, 'the repo is listed twice')
    else if (kept.length === MAX_REPOS) drop(entry.repo, `the report server takes at most ${MAX_REPOS} repos`)
    else {
      const why = headerProblem(entry.base, entry.baseSha, entry.checkedAt)
      if (why) {
        drop(entry.repo, why)
        continue
      }
      const checks = cleanChecks(entry, scopes, log)
      const repoFails = checks.some((check) => check.status === 'fail' && scopes.get(check.requirementId) === 'repo')
      const promptWhy = repoFails ? fixPromptProblem(checks, entry.fixPrompt, scopes) : null
      if (promptWhy) {
        drop(entry.repo, promptWhy)
        continue
      }
      listed.add(entry.repo.toLowerCase())
      kept.push({ ...entry, checks, fixPrompt: repoFails ? entry.fixPrompt : null })
    }
  }
  return kept
}

export function answerProblem(result: OnboardResult, list: Requirement[]): string | null {
  if (typeof result.id !== 'string' || !UUID.test(result.id)) return 'its id is not a lower-case uuid'
  if (result.outcome === 'cannot_open') {
    const empty = result.base === null && result.baseSha === null && result.checkedAt === null && result.checks.length === 0 && result.fixPrompt === null
    return empty ? null : 'it cannot open the repo but still has a base, check or fix prompt'
  }
  if (result.outcome !== 'added' && result.outcome !== 'not_added') return `its outcome "${result.outcome}" is not one the report server knows`
  const header = headerProblem(result.base, result.baseSha, result.checkedAt)
  if (header) return header
  if (result.baseSha === null) return 'it has no base commit'
  if (result.checkedAt === null) return 'it has no check time'
  const scopes = scopesOf(list)
  const seen = new Set<string>()
  for (const check of result.checks) {
    const scope = scopes.get(check.requirementId)
    if (!scope) return `it has a check for "${check.requirementId}", which is not a requirement`
    if (seen.has(check.requirementId)) return `it has two checks for "${check.requirementId}"`
    seen.add(check.requirementId)
    const why = checkProblem(check, scope)
    if (why) return `its check "${check.requirementId}": ${why}`
  }
  if (seen.size !== list.length) return `it has ${seen.size} checks for ${list.length} requirements`
  const failing = result.checks.some((check) => check.status === 'fail')
  if (result.outcome === 'added' && failing) return 'it says added but has a failing check'
  if (result.outcome === 'not_added' && !failing) return 'it says not added but no check fails'
  return fixPromptProblem(result.checks, result.fixPrompt, scopes)
}

export function readRequests(raw: unknown, log: (message: string) => void): OnboardRequest[] {
  const requests = (raw as { onboardRequests?: unknown } | null)?.onboardRequests
  if (!Array.isArray(requests)) throw new Error('The report server\'s answer has no onboardRequests list.')
  const valid: OnboardRequest[] = []
  for (const request of requests) {
    const { id, repo, greptileInstalled } = (request ?? {}) as Record<string, unknown>
    if (typeof id === 'string' && UUID.test(id) && isRepoName(repo) && typeof greptileInstalled === 'boolean') valid.push({ id, repo, greptileInstalled })
    else log(`Ignoring an add request from the report server that is not understood: ${JSON.stringify(request)?.slice(0, 200)}.`)
  }
  return valid
}

export function answerResultProblem(result: AnswerResult): string | null {
  if (typeof result.id !== 'string' || !UUID.test(result.id)) return 'its id is not a lower-case uuid'
  if (result.outcome === 'not_waiting') return result.branch === null && result.commitSha === null && result.committedAt === null ? null : 'it is not waiting but still has a branch, commit or time'
  if (result.outcome !== 'committed') return `its outcome "${result.outcome}" is not one the report server knows`
  if (!isText(result.branch, 200)) return 'its branch is empty or over 200 characters'
  if (typeof result.commitSha !== 'string' || !FULL_SHA.test(result.commitSha)) return 'its commit is not 40 lower-case hex characters'
  if (!isUtcTime(result.committedAt)) return 'its commit time is not a UTC time'
  return null
}

function ownerAnswer(raw: unknown): OwnerAnswer | null {
  const { id, runId, design, pr, text, author, sentAt } = (raw ?? {}) as Record<string, unknown>
  const { name, email } = (author ?? {}) as Record<string, unknown>
  const valid = typeof id === 'string' && UUID.test(id) && typeof runId === 'string' && UUID.test(runId) && typeof design === 'string' && DESIGN.test(design) &&
    Number.isInteger(pr) && (pr as number) >= 1 && isText(text, 16000) && isText(name, 100) && isText(email, 200) && isUtcTime(sentAt)
  return valid ? { id, runId, design, pr: pr as number, text, author: { name, email }, sentAt: sentAt as string } : null
}

export function readOwnerAnswers(raw: unknown, log: (message: string) => void): OwnerAnswer[] {
  const answers = (raw as { ownerAnswers?: unknown } | null)?.ownerAnswers
  if (answers === undefined) return []
  if (!Array.isArray(answers)) {
    log('Ignoring the owner answers from the report server: they are not a list.')
    return []
  }
  return answers.flatMap((answer) => {
    const valid = ownerAnswer(answer)
    if (!valid) log(`Ignoring an owner answer from the report server that is not understood: ${JSON.stringify(answer)?.slice(0, 200)}.`)
    return valid ? [valid] : []
  })
}
