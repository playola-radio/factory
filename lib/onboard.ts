import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'

import { failureDetail, readRepo, type GithubDeps } from './github.ts'
import type { ResultStore } from './repos.ts'
import { evaluate } from './requirements.ts'
import type { OnboardRequest, OnboardResult } from './syncRules.ts'
import { loadWatchConfig, type RepoConfig } from './watch.ts'

export interface OnboardEffects {
  github: GithubDeps
  store: ResultStore
  bot: string
  home: string
  configPath: string
  running: RepoConfig[]
  repoIdOf(path: string): string
  isGitClone(path: string): boolean
  homeDir: string
  clone(url: string, dest: string): Promise<void>
  now(): Date
  log(m: string): void
}

export interface Onboarder {
  receive(requests: OnboardRequest[]): void
  answers(): OnboardResult[]
  delivered(ids: string[]): void
  idle(): Promise<void>
}

interface Entry { at: string; result: OnboardResult; delivered: boolean }

const KEEP_MS = 7 * 24 * 60 * 60 * 1000

const cannotOpen = (id: string): OnboardResult => ({ id, outcome: 'cannot_open', base: null, baseSha: null, checkedAt: null, checks: [], fixPrompt: null })

const readEntries = (file: string): Record<string, Entry> => (fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, Entry>) : {})

export function pendingAnswers(home: string): OnboardResult[] {
  return Object.values(readEntries(path.join(home, 'onboard.json')))
    .filter((entry) => !entry.delivered)
    .sort((a, b) => a.at.localeCompare(b.at))
    .map((entry) => entry.result)
}

export function createOnboarder(effects: OnboardEffects): Onboarder {
  const file = path.join(effects.home, 'onboard.json')
  const working = new Set<string>()
  let chain: Promise<void> = Promise.resolve()

  const read = () => readEntries(file)
  const write = (entries: Record<string, Entry>) => {
    const cutoff = effects.now().getTime() - KEEP_MS
    const kept = Object.fromEntries(Object.entries(entries).filter(([, entry]) => Date.parse(entry.at) >= cutoff))
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(kept))
    fs.renameSync(`${file}.tmp`, file)
  }
  const record = (result: OnboardResult) => {
    const entries = read()
    entries[result.id] = { at: effects.now().toISOString(), result, delivered: false }
    write(entries)
  }

  const watched = (repo: string): RepoConfig | undefined =>
    effects.running.find((running) => {
      try {
        return effects.repoIdOf(running.path).toLowerCase() === repo.toLowerCase()
      } catch {
        return false
      }
    })

  const addToWatch = (dest: string, base: string) => {
    const parsed = JSON.parse(fs.readFileSync(effects.configPath, 'utf8')) as { repos: { path: string; base: string }[] }
    parsed.repos.push({ path: dest, base })
    const text = `${JSON.stringify(parsed, null, 2)}\n`
    const added = loadWatchConfig(text, effects.isGitClone, effects.homeDir).repos.at(-1)!
    fs.writeFileSync(`${effects.configPath}.tmp`, text)
    fs.renameSync(`${effects.configPath}.tmp`, effects.configPath)
    effects.running.push(added)
  }

  const handle = async ({ id, repo, greptileInstalled }: OnboardRequest): Promise<void> => {
    if (repo.split('/').some((part) => part === '.' || part === '..')) return record(cannotOpen(id))
    const reading = await readRepo(repo, watched(repo)?.base ?? null, effects.store.greptile(repo) || greptileInstalled, effects.github)
    if (reading.state !== 'read') return record(cannotOpen(id))
    const { facts } = reading
    const { checks, fixPrompt } = evaluate(facts, effects.bot, 'add')
    const header = { base: facts.base, baseSha: facts.sha.slice(0, 7).toLowerCase(), checkedAt: effects.now().toISOString() }
    if (checks.some((check) => check.status === 'fail')) return record({ id, outcome: 'not_added', ...header, checks, fixPrompt })

    const [owner, name] = facts.repo.split('/')
    const dest = path.join(effects.home, 'repos', owner, name)
    if (!watched(facts.repo)) {
      if (fs.existsSync(dest)) {
        let same = false
        try {
          same = effects.isGitClone(dest) && effects.repoIdOf(dest).toLowerCase() === facts.repo.toLowerCase()
        } catch {
          same = false
        }
        if (!same) throw new Error(`${dest} exists and is not a clone of ${facts.repo}; leaving it alone.`)
      } else {
        const tmp = path.join(path.dirname(dest), `.${name}.${id}.tmp`)
        fs.mkdirSync(path.dirname(dest), { recursive: true })
        fs.rmSync(tmp, { recursive: true, force: true })
        await effects.clone(`https://github.com/${facts.repo}.git`, tmp)
        fs.renameSync(tmp, dest)
      }
      addToWatch(dest, facts.base)
    }
    effects.store.attest(facts.repo)
    effects.store.put(facts.repo, { base: facts.base, sha: facts.sha, checkedAt: header.checkedAt, checks, fixPrompt: null })
    record({ id, outcome: 'added', ...header, checks, fixPrompt: null })
  }

  return {
    receive(requests) {
      const answered = read()
      for (const request of requests) {
        if (working.has(request.id) || answered[request.id]) continue
        working.add(request.id)
        chain = chain.then(async () => {
          try {
            await handle(request)
          } catch (error) {
            effects.log(`onboard ${request.repo}: ${(error as Error).message}`)
          } finally {
            working.delete(request.id)
          }
        })
      }
    },
    answers: () => pendingAnswers(effects.home),
    delivered(ids) {
      const entries = read()
      for (const id of ids) if (entries[id]) entries[id].delivered = true
      write(entries)
    },
    idle: async () => {
      let seen: Promise<void>
      do {
        seen = chain
        await seen
      } while (seen !== chain)
    },
  }
}

const execFileAsync = promisify(execFile)

export function realClone(token: () => Promise<string>): OnboardEffects['clone'] {
  return async (url, dest) => {
    const secret = await token()
    const { FACTORY_REPORT_TOKEN: _, ...env } = process.env
    try {
      await execFileAsync('git', ['-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential', 'clone', url, dest], {
        env: { ...env, GH_TOKEN: secret },
        timeout: 10 * 60_000,
      })
    } catch (error) {
      fs.rmSync(dest, { recursive: true, force: true })
      const detail = failureDetail(error).split(secret).join('***')
      throw new Error(`git clone of ${url} failed: ${detail}`)
    }
  }
}
