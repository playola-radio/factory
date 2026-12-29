import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

import { acquireLock } from './build.ts'
import { ownerQuestion } from './implement.ts'
import type { Store } from './store.ts'
import type { AnswerResult, OwnerAnswer } from './syncRules.ts'
import { WAITING_ON_OWNER_EXIT } from './watch.ts'
import type { Paused, RepoConfig } from './watch.ts'

// Answers the owner sends from the report server for a build parked on a question for the owner (see ownerQuestion). Each is committed alone onto
// the waiting PR's own branch (never the base) and pushed, and the repo's pause is cleared so the watcher retries it.
// Runs in the watcher's process, synchronously, so the watcher cannot start a build part-way through an answer.

export interface AnswerEffects {
  store: Store
  repos: RepoConfig[]
  paused: Paused
  repoIdOf(repoPath: string): string
  isAlive(pid: number): boolean
  committer: { name: string; email: string }
  push(worktree: string, repoId: string, branch: string): void
  log(message: string): void
  // Ends the watcher's poll sleep, so an un-paused repo builds at once.
  wake(): void
}

export interface OwnerAnswerer {
  receive(answers: OwnerAnswer[]): void
  results(): AnswerResult[]
  delivered(ids: string[]): void
}

const GIT_TIMEOUT_MS = 60_000

const notWaiting = (id: string): AnswerResult => ({ id, outcome: 'not_waiting', branch: null, commitSha: null, committedAt: null })

const authorName = (answer: OwnerAnswer) => answer.author.name.replace(/\s+/g, ' ').trim()
const marker = (id: string) => `<!-- marge-answer: ${id} -->`

function section(existing: string, answer: OwnerAnswer): string {
  const gap = existing === '' ? '' : existing.endsWith('\n') ? '\n' : '\n\n'
  return `${gap}## Answer from ${authorName(answer)} — ${answer.sentAt}\n${marker(answer.id)}\n\n${answer.text.replace(/\s+$/, '')}\n`
}

export function createOwnerAnswerer(effects: AnswerEffects): OwnerAnswerer {
  const pending = new Map<string, AnswerResult>()

  // The repo, PR report and worktree this answer is for; 'busy' while the watcher is running a build still on that
  // question (it may park there again, so the answer waits for marge's next send); null when it is not on that question.
  const waitingFor = (answer: OwnerAnswer) => {
    for (const repo of effects.repos) {
      const repoId = effects.repoIdOf(repo.path)
      const claim = effects.store.claimFor(repoId)
      if (claim?.runId !== answer.runId) continue
      if (claim.design !== answer.design) return null
      const current = claim.prs.find((pr) => effects.store.prReport(repoId, pr.number)?.review?.state !== 'merged')
      const report = current && effects.store.prReport(repoId, current.number)
      if (current?.number !== answer.pr || !report || !ownerQuestion(report)) return null
      if (!report.worktree || !fs.existsSync(report.worktree)) return null
      // The watcher only un-pauses a repo to build it, and a build that stops on an owner question pauses it again.
      const pause = effects.paused.get(repo.path)
      if (!pause) return 'busy'
      if (pause.code !== WAITING_ON_OWNER_EXIT) return null
      // Worktrees sit beside the repo's build lock (see bin/factory.ts); a build holding it makes acquireLock throw.
      return { repo, repoId, report, lock: path.join(path.dirname(report.worktree), 'build.pid') }
    }
    return null
  }

  const commit = (worktree: string, answer: OwnerAnswer) => {
    const file = path.join('factory', 'ready', answer.design, 'Answers.md')
    const absolute = path.join(worktree, file)
    const existed = fs.existsSync(absolute)
    const existing = existed ? fs.readFileSync(absolute, 'utf8') : ''
    // The report server's token stays with the watcher, out of the watched repo's git hooks.
    const { FACTORY_REPORT_TOKEN: _, ...env } = process.env
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', worktree, ...args], {
        encoding: 'utf8',
        env: { ...env, GIT_AUTHOR_NAME: authorName(answer), GIT_AUTHOR_EMAIL: answer.author.email, GIT_COMMITTER_NAME: effects.committer.name, GIT_COMMITTER_EMAIL: effects.committer.email },
        timeout: GIT_TIMEOUT_MS,
      }).trim()
    try {
      if (!existing.includes(marker(answer.id))) {
        fs.mkdirSync(path.dirname(absolute), { recursive: true })
        fs.appendFileSync(absolute, section(existing, answer))
      }
      // Only this one file goes into the commit; anything else changed or staged in the worktree is left as it was.
      if (git('status', '--porcelain', '--', file) !== '') {
        git('add', '--', file)
        git('commit', '-q', '-m', `chore: record the owner's answer for ${answer.design} PR ${answer.pr}`, '--only', '--', file)
      }
      const found = git('log', '-1', '--format=%H%n%cI', `-S${marker(answer.id)}`, '--', file)
      if (!found) throw new Error(`${file} was not committed; is it ignored by git?`)
      const [sha, committedAt] = found.split('\n')
      return { sha, committedAt }
    } catch (error) {
      // An answer that is not committed must not be left for the next build to read.
      if (existed) fs.writeFileSync(absolute, existing)
      else fs.rmSync(absolute, { force: true })
      git('reset', '-q', '--', file)
      throw error
    }
  }

  const handle = (answer: OwnerAnswer, unpause: Set<string>, failed: Set<string>): AnswerResult | null => {
    const waiting = waitingFor(answer)
    if (waiting === 'busy') {
      effects.log(`The owner's answer ${answer.id} waits: the watcher is retrying its build, so it is taken on a later send.`)
      return null
    }
    if (!waiting) return notWaiting(answer.id)
    const { repo, repoId, report, lock } = waiting
    acquireLock(lock, repoId, effects.isAlive)
    try {
      const { sha, committedAt } = commit(report.worktree, answer)
      effects.push(report.worktree, repoId, report.branch)
      unpause.add(repo.path)
      effects.log(`Committed the owner's answer ${answer.id} on ${report.branch} and pushed it; ${repo.path} builds again now.`)
      return { id: answer.id, outcome: 'committed', branch: report.branch, commitSha: sha, committedAt: new Date(committedAt).toISOString() }
    } catch (error) {
      failed.add(repo.path)
      throw error
    } finally {
      fs.rmSync(lock, { force: true })
    }
  }

  return {
    receive(answers) {
      const unpause = new Set<string>()
      const failed = new Set<string>()
      try {
        for (const answer of answers) {
          if (pending.has(answer.id)) continue
          try {
            const result = handle(answer, unpause, failed)
            if (result) pending.set(answer.id, result)
          } catch (error) {
            // Reported as nothing: the report server sends the answer again while it is new, so it is retried.
            effects.log(`Could not commit the owner's answer ${answer.id}: ${(error as Error).message.split('\n')[0]}`)
          }
        }
      } finally {
        const cleared = [...unpause].filter((repoPath) => !failed.has(repoPath))
        for (const repoPath of cleared) effects.paused.delete(repoPath)
        if (cleared.length > 0) effects.wake()
      }
    },
    results: () => [...pending.values()],
    delivered(ids) {
      for (const id of ids) pending.delete(id)
    },
  }
}
