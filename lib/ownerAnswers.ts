import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

import { acquireLock } from './build.ts'
import { ownerBlocker } from './implement.ts'
import type { Store } from './store.ts'
import type { AnswerResult, OwnerAnswer } from './syncRules.ts'
import type { Paused, RepoConfig } from './watch.ts'

// Answers the owner sends from the report server for a build parked on an owner blocker. Each is committed alone onto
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

  // The repo, PR report and worktree this answer is for, or null when its build is not parked on that owner blocker.
  const waitingFor = (answer: OwnerAnswer) => {
    for (const repo of effects.repos) {
      const repoId = effects.repoIdOf(repo.path)
      const claim = effects.store.claimFor(repoId)
      if (claim?.runId !== answer.runId) continue
      if (claim.design !== answer.design || effects.paused.get(repo.path)?.code !== 2) return null
      const current = claim.prs.find((pr) => effects.store.prReport(repoId, pr.number)?.review?.state !== 'merged')
      const report = current && effects.store.prReport(repoId, current.number)
      if (current?.number !== answer.pr || !report || report.state !== 'needs attention' || !ownerBlocker(report)) return null
      if (!report.worktree || !fs.existsSync(report.worktree)) return null
      // Worktrees sit beside the repo's build lock (see bin/factory.ts).
      const lock = path.join(path.dirname(report.worktree), 'build.pid')
      const holder = fs.existsSync(lock) ? Number(fs.readFileSync(lock, 'utf8')) : 0
      if (holder && holder !== process.pid && effects.isAlive(holder)) return null
      return { repo, repoId, report, lock }
    }
    return null
  }

  const commit = (worktree: string, answer: OwnerAnswer): string => {
    const file = path.join('factory', 'ready', answer.design, 'Answers.md')
    const absolute = path.join(worktree, file)
    const existing = fs.existsSync(absolute) ? fs.readFileSync(absolute, 'utf8') : ''
    if (!existing.includes(marker(answer.id))) {
      fs.mkdirSync(path.dirname(absolute), { recursive: true })
      fs.appendFileSync(absolute, section(existing, answer))
    }
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: authorName(answer),
      GIT_AUTHOR_EMAIL: answer.author.email,
      GIT_COMMITTER_NAME: effects.committer.name,
      GIT_COMMITTER_EMAIL: effects.committer.email,
    }
    const git = (...args: string[]) => execFileSync('git', ['-C', worktree, ...args], { encoding: 'utf8', env, timeout: GIT_TIMEOUT_MS }).trim()
    // Only this one file goes into the commit; anything else changed or staged in the worktree is left as it was.
    if (git('status', '--porcelain', '--', file) !== '') {
      git('add', '--', file)
      git('commit', '-q', '-m', `chore: record the owner's answer for ${answer.design} PR ${answer.pr}`, '--only', '--', file)
    }
    return git('log', '-1', '--format=%H', `-S${marker(answer.id)}`, '--', file) || git('rev-parse', 'HEAD')
  }

  const handle = (answer: OwnerAnswer): AnswerResult => {
    const waiting = waitingFor(answer)
    if (!waiting) return notWaiting(answer.id)
    const { repo, repoId, report, lock } = waiting
    acquireLock(lock, repoId, effects.isAlive)
    try {
      const sha = commit(report.worktree, answer)
      const committedAt = execFileSync('git', ['-C', report.worktree, 'log', '-1', '--format=%cI', sha], { encoding: 'utf8', timeout: GIT_TIMEOUT_MS }).trim()
      effects.push(report.worktree, repoId, report.branch)
      effects.paused.delete(repo.path)
      effects.log(`Committed the owner's answer ${answer.id} on ${report.branch} and pushed it; ${repo.path} builds again on the next poll.`)
      return { id: answer.id, outcome: 'committed', branch: report.branch, commitSha: sha, committedAt: new Date(committedAt).toISOString() }
    } finally {
      fs.rmSync(lock, { force: true })
    }
  }

  return {
    receive(answers) {
      for (const answer of answers) {
        if (pending.has(answer.id)) continue
        try {
          pending.set(answer.id, handle(answer))
        } catch (error) {
          // Reported as nothing: the report server sends the answer again while it is new, so it is retried.
          effects.log(`Could not commit the owner's answer ${answer.id}: ${(error as Error).message.split('\n')[0]}`)
        }
      }
    },
    results: () => [...pending.values()],
    delivered(ids) {
      for (const id of ids) pending.delete(id)
    },
  }
}
