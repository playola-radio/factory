import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { lockHeld } from './build.ts'
import { compactPr } from './compact.ts'
import { parseObject } from './metrics.ts'
import { renderPrompt } from './prompts.ts'
import { FIX_LOCATIONS, ID } from './signatures.ts'
import type { Signature } from './signatures.ts'
import type { LoggedEvent } from './snapshot.ts'
import type { FrictionInstance, PrScore, Store } from './store.ts'
import { resolvedEvents, sharedTraceDirs } from './sync.ts'

// `factory score`: the outside model reads each finished PR's run and lists the friction its environment caused. The
// design is 003-friction-judge-and-digest.

export const SCORER = 'env_friction'
// The rubric's version, always a whole number. Bump it with any change to the prompt, its schema or the compactor's
// sizes, after calibrating again; every PR is then graded anew.
export const SCORER_VERSION = '1'
// Set on every call, so outside-voice's own config cannot move grading to another provider. Never Claude: it would be
// grading its own runs.
const SCORE_PROVIDER = 'antigravity'
const DEFAULT_TIER = 'heavy'
const DEFAULT_LIMIT = 10
const POLL_MS = 5_000
const CALL_TIMEOUT_MS = 10 * 60_000

const SCHEMA_FILE = path.join(import.meta.dirname, '..', 'schemas', 'score-env-friction.json')
const TIERS = ['heavy', 'mid', 'light']
const PASS_MARK = 0.8
const MAJOR_CALLS = 10
const MAX_TEXT = 200
const MAX_FAILURES_IN_A_ROW = 2
// What a rubric version may be called; a draft's is not a whole number.
export const VERSION = /^[a-z0-9][a-z0-9._-]{0,31}$/
const SIGNAL_EXITS = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 }

// One line of scores.jsonl, which is also the record of what has been graded.
export type ScoreLine = PrScore & { repo: string; design: string; pr: number }

export interface EligiblePr {
  repo: string
  design: string
  pr: number
  runId: string
  terminalAt: string
  // Its step traces, in the order the steps ran.
  files: string[]
}

export type Judge = (prompt: string, tier: string) => Promise<{ answer: unknown; grader: string }>

// A build started, so grading gave way to it.
export class Yielded extends Error {}

export interface ScoreOptions {
  limit: number
  tier: string
  // Set on a replay, which grades under a draft rubric and sends nothing.
  replayVersion?: string
}

export function checkOptions({ replay, version, limit, tier }: { replay?: boolean; version?: string; limit?: string; tier?: string }): ScoreOptions {
  if (replay && version === undefined) throw new Error('--replay needs --version')
  if (!replay && version !== undefined) throw new Error('--version needs --replay')
  if (version !== undefined && /^\d+$/.test(version)) throw new Error(`a replay version must not be a whole number: ${version}`)
  if (version !== undefined && !VERSION.test(version)) throw new Error(`a replay version is 1 to 32 lower-case letters, digits, dots, underscores or hyphens: ${version}`)
  if (limit !== undefined && !(/^\d+$/.test(limit) && Number(limit) >= 1)) throw new Error('--limit must be a whole number of at least 1')
  if (tier !== undefined && !TIERS.includes(tier)) throw new Error('--tier must be heavy, mid or light')
  return { limit: limit === undefined ? DEFAULT_LIMIT : Number(limit), tier: tier ?? DEFAULT_TIER, replayVersion: version }
}

export const keyOf = ({ repo, design, pr }: { repo: string; design: string; pr?: number }) => `${repo.toLowerCase()}\n${design}\n${pr}`

function stepTraces(folder: string, pr: number): string[] {
  const names = fs.existsSync(folder) ? fs.readdirSync(folder) : []
  const rounds = (pattern: RegExp) =>
    names
      .flatMap((name) => {
        const round = name.match(pattern)?.[1]
        return round === undefined ? [] : [{ name, round: Number(round) }]
      })
      .sort((a, b) => a.round - b.round)
      .map(({ name }) => name)
  return [
    ...names.filter((name) => name === `implement-pr-${pr}.jsonl`),
    ...rounds(new RegExp(`^gate-pr-${pr}-round-(\\d+)-fix\\.jsonl$`)),
    ...rounds(new RegExp(`^review-pr-${pr}-round-(\\d+)\\.jsonl$`)),
  ]
    .map((name) => path.join(folder, name))
    .filter((file) => fs.statSync(file).size > 0)
}

// The PRs that can be graded, newest finished first: merged or closed since they last started, with traces of their own.
// None of a design that was ever abandoned: its traces mix with those of the attempt that claimed it again.
export function eligiblePrs(events: LoggedEvent[], traceFolder: (repo: string, design: string) => string): EligiblePr[] {
  const folders = new Map<string, string>()
  const ended = new Map<string, LoggedEvent & { pr: number }>()
  const abandoned = new Set<string>()
  for (const event of events) {
    const { repo, design, pr, type } = event
    const designKey = `${repo.toLowerCase()}\n${design}`
    if (!folders.has(designKey)) folders.set(designKey, traceFolder(repo, design))
    if (type === 'design abandoned') abandoned.add(designKey)
    if (pr === undefined) continue
    if (type === 'pr started') ended.delete(keyOf(event))
    if (type === 'pr merged' || type === 'pr closed') ended.set(keyOf(event), { ...event, pr })
  }
  // Two repos whose clones have the same folder name mix their traces, so neither one's runs can be told apart.
  const shared = sharedTraceDirs([...folders.values()])
  return [...ended.values()]
    .flatMap(({ repo, design, pr, runId, at }) => {
      const designKey = `${repo.toLowerCase()}\n${design}`
      const folder = folders.get(designKey)!
      const files = abandoned.has(designKey) || shared.has(folder) ? [] : stepTraces(folder, pr)
      return files.length === 0 ? [] : [{ repo, design, pr, runId, terminalAt: at, files }]
    })
    .sort((a, b) => Date.parse(b.terminalAt) - Date.parse(a.terminalAt))
}

export function readScores(file: string, log: (message: string) => void = console.error): ScoreLine[] {
  if (!fs.existsSync(file)) return []
  return fs.readFileSync(file, 'utf8').split('\n').flatMap((text, index) => {
    if (text === '') return []
    const line = parseObject(text)
    if (typeof line?.repo === 'string' && typeof line.design === 'string') return [line as unknown as ScoreLine]
    log(`Skipping line ${index + 1} of ${file}: it is not a score.`)
    return []
  })
}

// The NULs and half characters some databases refuse. A cut can make a half character.
const clean = (text: string) => text.replace(/[\0\p{Surrogate}]/gu, '')
const oneLine = (value: unknown) => (typeof value === 'string' ? clean(value).replace(/\s+/g, ' ').trim() : '')
const short = (text: string) => clean(text.slice(0, MAX_TEXT)).trim()

// Keeps only what the run supports: code, not the model, decides which instances stand.
export function checkAnswer(answer: unknown, compacted: string): { instances: FrictionInstance[]; dropped: string[] } {
  const given = (answer as { instances?: unknown } | null)?.instances
  if (!Array.isArray(given)) throw new Error('the judge gave no list of instances')
  const run = oneLine(compacted)
  const kept = new Map<string, FrictionInstance>()
  const dropped: string[] = []
  for (const instance of given) {
    const { signature, toolCallsLost, fixLocation } = instance ?? {}
    const evidence = oneLine(instance?.evidence)
    const fixHint = oneLine(instance?.fixHint)
    const why =
      typeof signature !== 'string' || !ID.test(signature) ? 'its signature is not a valid id'
      : !FIX_LOCATIONS.includes(fixLocation) ? `its fixLocation is ${JSON.stringify(fixLocation)}`
      : evidence === '' ? 'it has no evidence'
      : fixHint === '' ? 'it has no fixHint'
      : !run.includes(evidence) ? `its evidence is not in the run: ${short(evidence)}`
      : null
    if (why) {
      dropped.push(`dropped ${JSON.stringify(signature)}: ${why}`)
      continue
    }
    const lost = Number.isFinite(toolCallsLost) ? Math.max(0, Math.trunc(toolCallsLost)) : 0
    const same = kept.get(signature)
    if (same) same.toolCallsLost += lost
    else kept.set(signature, { signature, evidence: short(evidence), toolCallsLost: lost, fixLocation, fixHint: short(fixHint) })
  }
  return { instances: [...kept.values()], dropped }
}

export function scoreOf(instances: FrictionInstance[]): Pick<PrScore, 'score' | 'passed'> {
  const lost = instances.reduce((total, { toolCallsLost }) => total + toolCallsLost, 0)
  const score = instances.length === 0 ? 1 : lost < MAJOR_CALLS ? 0.6 : 0.2
  return { score, passed: score >= PASS_MARK }
}

interface GradeDeps {
  judge: Judge
  signatures: Signature[]
  // The user's home folder, shortened to ~ in what the judge reads.
  homeDir: string
  tier: string
  version: string
}

export async function gradePr({ files }: Pick<EligiblePr, 'files'>, { judge, signatures, homeDir, tier, version }: GradeDeps): Promise<{ score: PrScore; dropped: string[]; compacted: string }> {
  const compacted = await compactPr(files, homeDir)
  const prompt = renderPrompt('score-env-friction', {
    signatures: signatures.map(({ id, pattern, fixLocation, fix }) => `| ${id} | \`${pattern.source}\` | ${fixLocation} | ${fix} |`).join('\n'),
    transcript: compacted,
  })
  const { answer, grader } = await judge(prompt, tier)
  const { instances, dropped } = checkAnswer(answer, compacted)
  return { score: { scorer: SCORER, scorerVersion: version, ...scoreOf(instances), grader, instances }, dropped, compacted }
}

// Whether any repo has a build at work. A live process holding its lock is not enough: the watcher's regular check of an
// idle repo holds it with no design claimed, and a PR waiting for the owner to merge it holds it for days.
export function buildRunning(home: string, store: Pick<Store, 'claimFor' | 'eventLog'>): boolean {
  const worktrees = path.join(home, 'worktrees')
  if (!fs.existsSync(worktrees)) return false
  return fs.readdirSync(worktrees, { withFileTypes: true }).some((entry) => {
    if (!entry.isDirectory() || !lockHeld(path.join(worktrees, entry.name, 'build.pid'))) return false
    // The store names a repo's folder the way worktrees/ does, so the folder's name finds its claim.
    const claim = store.claimFor(entry.name)
    if (!claim) return false
    // Scoring an earlier PR of the design does not end the wait.
    const latest = resolvedEvents(store.eventLog()).findLast((event) => event.runId === claim.runId && event.type !== 'pr scored')
    return latest?.type !== 'pr waiting on owner'
  })
}

function graderFrom(outsideLog: string, dir: string): string | null {
  const rows = fs.existsSync(outsideLog) ? fs.readFileSync(outsideLog, 'utf8').split('\n').map(parseObject) : []
  const row = rows.findLast((found) => found?.dir === dir)
  return row ? `${row.provider}/${row.model}` : null
}

interface JudgeDeps {
  buildRunning: () => boolean
  // outside-voice's runs.jsonl, which names the model that answered.
  outsideLog: string
  provider?: string
  pollMs?: number
  timeoutMs?: number
}

// Asks the outside model, in an empty folder of its own so it reads no repo and its call is not counted as one of a PR's.
export function outsideJudge({ buildRunning, outsideLog, provider = SCORE_PROVIDER, pollMs = POLL_MS, timeoutMs = CALL_TIMEOUT_MS }: JudgeDeps): Judge {
  return async (prompt, tier) => {
    if (provider === 'claude') throw new Error('grading must never run on Claude')
    // Reading a long run takes a while, and a build may have started meanwhile.
    if (buildRunning()) throw new Yielded('a build started')
    // The real path, since macOS's temp folder is behind a link and outside-voice logs where it really ran.
    const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'factory-score-')))
    const removeScratch = () => fs.rmSync(scratch, { recursive: true, force: true })
    try {
      const answerFile = path.join(scratch, 'answer.json')
      // To a file, so the call is over when outside-voice exits, whatever it left holding a pipe.
      const errorFile = path.join(scratch, 'stderr.txt')
      const errors = fs.openSync(errorFile, 'w')
      // A process group of its own, so the model's own command dies with it.
      const child = spawn('outside-voice', ['--tier', tier, '--schema', SCHEMA_FILE, '-o', answerFile, '-'], { cwd: scratch, env: { ...process.env, OUTSIDE_VOICE_PROVIDER: provider }, stdio: ['pipe', 'ignore', errors], detached: true })
      fs.closeSync(errors)
      const kill = () => {
        if (child.pid === undefined) return
        try {
          process.kill(-child.pid, 'SIGKILL')
        } catch {
          // Already gone.
        }
      }
      let stopped: Error | undefined
      const stop = (why: Error) => {
        stopped ??= why
        kill()
      }
      const poll = setInterval(() => {
        try {
          if (buildRunning()) stop(new Yielded('a build started'))
        } catch (error) {
          stop(error as Error)
        }
      }, pollMs)
      const timer = setTimeout(() => stop(new Error(`no answer after ${timeoutMs / 60_000} minutes`)), timeoutMs)
      const onSignal = Object.entries(SIGNAL_EXITS).map(([signal, code]) => {
        const handler = () => {
          kill()
          removeScratch()
          process.exit(code)
        }
        process.on(signal, handler)
        return () => process.off(signal, handler)
      })
      await new Promise<void>((resolve, reject) => {
        child.on('error', reject)
        child.on('exit', (code, signal) => {
          if (stopped) reject(stopped)
          else if (code === 0) resolve()
          else reject(new Error(`outside-voice ended with ${code ?? signal}: ${fs.readFileSync(errorFile, 'utf8').slice(-2000).trim()}`))
        })
        // A child that exits before reading the prompt breaks the pipe; its exit already says why.
        child.stdin!.on('error', () => {})
        child.stdin!.end(prompt)
      }).finally(() => {
        clearInterval(poll)
        clearTimeout(timer)
        for (const remove of onSignal) remove()
      })
      return { answer: JSON.parse(fs.readFileSync(answerFile, 'utf8')), grader: graderFrom(outsideLog, scratch) ?? `${provider}/${tier}` }
    } finally {
      removeScratch()
    }
  }
}

export interface ScoreDeps {
  events: LoggedEvent[]
  traceFolder: (repo: string, design: string) => string
  scoresFile: string
  store: Pick<Store, 'record'>
  judge: Judge
  buildRunning: () => boolean
  signatures: Signature[]
  homeDir: string
  now: () => Date
  // The command's output, and what goes to stderr.
  print?: (line: string) => void
  log?: (message: string) => void
}

// Grades the newest finished PRs not graded yet, and returns the exit code.
export async function scoreRun({ limit, tier, replayVersion }: ScoreOptions, deps: ScoreDeps): Promise<number> {
  const { scoresFile, store, print = console.log, log = console.error } = deps
  const version = replayVersion ?? SCORER_VERSION
  const done = new Set(readScores(scoresFile, log).filter((line) => line.scorer === SCORER && line.scorerVersion === version).map(keyOf))
  const waiting = eligiblePrs(deps.events, deps.traceFolder).filter((pr) => !done.has(keyOf(pr))).slice(0, limit)
  let graded = 0
  let failed = 0
  let failedInARow = 0
  const finish = (how: string, code: number) => {
    print(`graded ${graded}, failed ${failed}, ${how}`)
    return code
  }
  for (const pr of waiting) {
    const { repo, design, runId } = pr
    const name = `${repo} ${design} PR ${pr.pr}`
    if (deps.buildRunning()) {
      print('a build is running; stopping')
      return finish('stopped: a build is running', 0)
    }
    try {
      const { score, dropped } = await gradePr(pr, { ...deps, tier, version })
      for (const reason of dropped) log(`${name}: ${reason}`)
      const line: ScoreLine = { repo, design, pr: pr.pr, ...score }
      // Before the event: a crash between the two loses the report server's copy, but never grades a PR twice.
      fs.appendFileSync(scoresFile, `${JSON.stringify(line)}\n`)
      if (replayVersion === undefined) store.record({ runId, repo, design, pr: pr.pr, at: deps.now().toISOString(), type: 'pr scored' }, score)
      print(`graded ${name}: score ${score.score}, ${score.instances.length} instances`)
      graded += 1
      failedInARow = 0
    } catch (error) {
      if (error instanceof Yielded) {
        print(`skipped ${name}: ${error.message}`)
        return finish(`stopped: ${error.message}`, 0)
      }
      print(`failed ${name}: ${(error as Error).message}`)
      failed += 1
      failedInARow += 1
      if (failedInARow === MAX_FAILURES_IN_A_ROW) return finish(`stopped: ${failedInARow} failures in a row`, 1)
    }
  }
  return finish('done', 0)
}
