import fs from 'node:fs'

import { headCommit, readRepo, type GithubDeps, type Reading } from './github.ts'
import { evaluate, lostAccessCheck, requirements, type Check, type Requirement } from './requirements.ts'
import type { RepoEntry } from './syncRules.ts'

export const RECHECK_MS = 15 * 60 * 1000
const POLL_MS = 60_000

export interface StoredResult { base: string; sha: string; checkedAt: string; checks: Check[]; fixPrompt: string | null; greptile: boolean }
export interface ResultStore {
  get(repo: string): StoredResult | null
  put(repo: string, result: StoredResult | null): void
  greptile(repo: string): boolean
  attest(repo: string): void
}
export interface Watched { repo: string; base: string }
export interface CheckEffects {
  watched(): Watched[]
  github: GithubDeps
  store: ResultStore
  bot: string
  now(): Date
  sleep(ms: number, signal: AbortSignal): Promise<void>
  log(message: string): void
}

interface Saved { result: StoredResult | null; greptile: boolean }

export function fileResultStore(file: string): ResultStore {
  const read = (): Record<string, Saved> => {
    if (!fs.existsSync(file)) return {}
    return JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, Saved>
  }
  const change = (repo: string, edit: (saved: Saved) => void) => {
    const all = read()
    const key = repo.toLowerCase()
    const saved = all[key] ?? { result: null, greptile: false }
    edit(saved)
    all[key] = saved
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(all))
    fs.renameSync(`${file}.tmp`, file)
  }
  return {
    get: (repo) => read()[repo.toLowerCase()]?.result ?? null,
    put: (repo, result) => change(repo, (saved) => { saved.result = result }),
    greptile: (repo) => read()[repo.toLowerCase()]?.greptile === true,
    attest: (repo) => change(repo, (saved) => { saved.greptile = true }),
  }
}

export function repoEntries(watched: Watched[], store: ResultStore, list: Requirement[], log: (message: string) => void): RepoEntry[] {
  const seen = new Set<string>()
  const entries: RepoEntry[] = []
  for (const { repo, base } of watched) {
    if (seen.has(repo.toLowerCase())) {
      log(`repo checks: ${repo} is watched twice; sending only the first.`)
      continue
    }
    seen.add(repo.toLowerCase())
    const result = store.get(repo)
    if (!result || result.base !== base) {
      entries.push({ repo, base, baseSha: null, checkedAt: null, checks: [], fixPrompt: null })
      continue
    }
    const checks = list.flatMap((requirement) => result.checks.filter((check) => check.requirementId === requirement.id).slice(0, 1))
    entries.push({ repo, base, baseSha: result.sha ? result.sha.slice(0, 7) : null, checkedAt: result.checkedAt, checks, fixPrompt: result.fixPrompt })
  }
  return entries
}

function needsFullCheck(stored: StoredResult | null, base: string, effects: CheckEffects): boolean {
  if (!stored || stored.base !== base) return true
  if (stored.sha === '') return false
  if (effects.now().getTime() - Date.parse(stored.checkedAt) >= RECHECK_MS) return true
  const have = new Set(stored.checks.map((check) => check.requirementId))
  return requirements(effects.bot).some((requirement) => !have.has(requirement.id))
}

function apply(repo: string, base: string, reading: Reading, effects: CheckEffects): void {
  const { store, bot } = effects
  const checkedAt = effects.now().toISOString()
  if (reading.state === 'missing') {
    store.put(repo, { base, sha: '', checkedAt, checks: [lostAccessCheck(repo, bot)], fixPrompt: null, greptile: false })
  } else if (reading.state === 'read') {
    const { checks, fixPrompt } = evaluate(reading.facts, bot, 'watched')
    store.put(repo, { base, sha: reading.facts.sha, checkedAt, checks, fixPrompt, greptile: reading.facts.greptile })
    if (reading.facts.greptile) store.attest(repo)
  } else {
    store.put(repo, null)
    effects.log(`repo checks: ${repo}: ${reading.state === 'empty' ? 'the repo has no commits' : `the base branch ${base} is gone`}; its stored result is cleared.`)
  }
}

async function checkRepo({ repo, base }: Watched, effects: CheckEffects): Promise<void> {
  const stored = effects.store.get(repo)
  const full = () => readRepo(repo, base, effects.store.greptile(repo), effects.github)
  if (needsFullCheck(stored, base, effects)) return apply(repo, base, await full(), effects)
  const head = await headCommit(repo, base, effects.github)
  if (typeof head === 'string') {
    if (head !== stored!.sha) apply(repo, base, await full(), effects)
    return
  }
  apply(repo, base, head, effects)
}

export async function checkOnce(effects: CheckEffects): Promise<void> {
  for (const watched of effects.watched()) {
    try {
      await checkRepo(watched, effects)
    } catch (error) {
      effects.log(`repo checks: ${watched.repo}: ${(error as Error).message}`)
    }
  }
}

export async function checkLoop(effects: CheckEffects, stop: Promise<void>): Promise<void> {
  let stopping = false
  const waking = new AbortController()
  void stop.then(() => {
    stopping = true
    waking.abort()
  })
  while (!stopping) {
    await checkOnce(effects)
    if (stopping) break
    await effects.sleep(POLL_MS, waking.signal)
  }
}
