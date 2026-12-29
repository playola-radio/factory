import { execFileSync, spawn } from 'node:child_process'
import path from 'node:path'

export interface RepoConfig {
  path: string
  base: string
}

export interface WatchConfig {
  pollSeconds: number
  repos: RepoConfig[]
}

const CONFIG_KEYS = new Set(['pollSeconds', 'repos'])
const REPO_KEYS = new Set(['path', 'base'])

function expandHome(repoPath: string, homeDir: string): string {
  const expanded = repoPath === '~' ? homeDir : repoPath.startsWith('~/') ? path.join(homeDir, repoPath.slice(2)) : repoPath
  return path.resolve(expanded)
}

// Reads and validates ~/.factory/watch.json. `isGitRepo` and `homeDir` are injected so this stays pure.
export function loadWatchConfig(text: string, isGitRepo: (repoPath: string) => boolean, homeDir: string): WatchConfig {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new Error(`watch.json is not valid JSON: ${(error as Error).message}`)
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('watch.json must be a JSON object with a "repos" list.')
  const object = parsed as Record<string, unknown>
  for (const key of Object.keys(object)) if (!CONFIG_KEYS.has(key)) throw new Error(`watch.json has an unknown field "${key}"; allowed fields are pollSeconds and repos.`)

  const pollSeconds = object.pollSeconds ?? 300
  if (typeof pollSeconds !== 'number' || !Number.isFinite(pollSeconds) || pollSeconds <= 0) throw new Error(`watch.json pollSeconds must be a positive number, not ${JSON.stringify(object.pollSeconds)}.`)

  if (!Array.isArray(object.repos) || object.repos.length === 0) throw new Error('watch.json must list at least one repo under "repos".')
  const seen = new Set<string>()
  const repos: RepoConfig[] = object.repos.map((entry, index) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) throw new Error(`watch.json repo ${index} must be an object with "path" and "base".`)
    const repo = entry as Record<string, unknown>
    for (const key of Object.keys(repo)) if (!REPO_KEYS.has(key)) throw new Error(`watch.json repo ${index} has an unknown field "${key}"; allowed fields are path and base.`)
    if (typeof repo.path !== 'string' || repo.path === '') throw new Error(`watch.json repo ${index} needs a "path".`)
    if (typeof repo.base !== 'string' || repo.base === '') throw new Error(`watch.json repo "${repo.path}" needs a "base" branch; the watcher never guesses one.`)
    const resolved = expandHome(repo.path, homeDir)
    if (seen.has(resolved)) throw new Error(`watch.json lists the same repo twice: ${resolved}.`)
    seen.add(resolved)
    if (!isGitRepo(resolved)) throw new Error(`watch.json path is not a git clone: ${resolved}.`)
    return { path: resolved, base: repo.base }
  })
  return { pollSeconds, repos }
}

// A running `factory build` child. `done` resolves its exit code; `stop` sends it SIGTERM.
export interface BuildHandle {
  done: Promise<number>
  stop(): void
}

// The watcher's whole contact with the world: start a build, sleep, log, read the clock. Injected so the loop
// tests without processes or real time.
export interface WatchEffects {
  startBuild(repo: RepoConfig): BuildHandle
  sleep(ms: number, signal: AbortSignal): Promise<void>
  log(message: string): void
  now(): number
}

// repo path → why and when it was parked. A non-zero build exit pauses its repo; after COOLDOWN_MS the watcher
// lets it build again on its own, so a transient failure no longer needs a human or a deploy to clear.
// A build waiting on the owner (exit WAITING_ON_OWNER_EXIT) is held instead: another run would only ask again, so
// the owner's answer on marge un-pauses it. OWNER_RECHECK_MS is the fallback for an answer committed by hand.
export type Paused = Map<string, { code: number; at: number }>

export const COOLDOWN_MS = 30 * 60 * 1000
// The exit code `factory build` ends with when its PR waits on a question for the owner, rather than on another try.
export const WAITING_ON_OWNER_EXIT = 3
export const OWNER_RECHECK_MS = 6 * 60 * 60 * 1000
const holdFor = (code: number) => (code === WAITING_ON_OWNER_EXIT ? OWNER_RECHECK_MS : COOLDOWN_MS)

// The thin scheduler: keep a `factory build` running for each repo. A build that exits 0 is a clean poll and may
// start again; one that exits non-zero pauses its repo until this process restarts. Nothing else is read.
// `paused` is passed in so the report server's sender can say which repos stopped; see the Paused type.
// A 'wake' event on `wake` ends the current poll sleep early, so a repo un-paused by an owner's answer builds at once.
export async function watch(config: WatchConfig, effects: WatchEffects, stop: Promise<void>, paused: Paused = new Map(), wake: EventTarget = new EventTarget()): Promise<void> {
  let stopping = false
  // Aborted on shutdown so the pending poll sleep clears its timer at once, rather than keeping the process
  // alive (and launchd waiting to restart it) for the rest of pollSeconds.
  const waking = new AbortController()
  void stop.then(() => {
    stopping = true
    waking.abort()
  })
  const running = new Map<string, BuildHandle>()
  let nap = new AbortController()
  const onWake = () => nap.abort()
  wake.addEventListener('wake', onWake)

  while (!stopping) {
    for (const repo of config.repos) {
      if (stopping) break
      if (running.has(repo.path)) continue
      const pause = paused.get(repo.path)
      // Still cooling down: leave it. Past the cooldown: clear the pause and let it build again.
      if (pause) {
        if (effects.now() - pause.at < holdFor(pause.code)) continue
        paused.delete(repo.path)
        effects.log(pause.code === WAITING_ON_OWNER_EXIT ? `no answer yet for ${repo.path}; checking it for one committed by hand.` : `cooldown elapsed for ${repo.path}; letting it build again.`)
      }
      const handle = effects.startBuild(repo)
      running.set(repo.path, handle)
      effects.log(`Started factory build for ${repo.path} on ${repo.base}.`)
      void handle.done.then((code) => {
        running.delete(repo.path)
        if (!stopping && code !== 0) {
          paused.set(repo.path, { code, at: effects.now() })
          effects.log(
            code === WAITING_ON_OWNER_EXIT
              ? `factory build for ${repo.path} is waiting on the owner; holding it until they answer.`
              : `factory build for ${repo.path} exited ${code}; pausing it for ${COOLDOWN_MS / 60000} min.`,
          )
        }
      })
    }
    await Promise.race([effects.sleep(config.pollSeconds * 1000, AbortSignal.any([waking.signal, nap.signal])), stop])
    nap = new AbortController()
  }
  wake.removeEventListener('wake', onWake)

  const handles = [...running.values()]
  for (const handle of handles) handle.stop()
  await Promise.all(handles.map((handle) => handle.done.catch(() => 0)))
}

export function realIsGitClone(repoPath: string): boolean {
  try {
    execFileSync('git', ['-C', repoPath, 'rev-parse', '--git-dir'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

// Runs a command in its own process group (`detached`), so stop() can signal the whole tree — a `factory build`
// launches `claude`/`outside-voice` as its own children and does not forward signals, so killing only the build's node
// process would orphan the agent and let it keep editing the worktree while the next build resumes it.
// The report server's token stays with the watcher; builds and the agents they run never need it.
export function spawnTree(command: string, args: string[]): BuildHandle {
  const { FACTORY_REPORT_TOKEN: _, ...env } = process.env
  const child = spawn(command, args, { stdio: 'inherit', env, detached: true })
  const done = new Promise<number>((resolve) => {
    child.on('close', (code) => resolve(code ?? 1))
    child.on('error', () => resolve(1))
  })
  return {
    done,
    stop: () => {
      if (child.pid === undefined) return
      try {
        process.kill(-child.pid, 'SIGTERM')
      } catch {
        // Already gone, or we never became a group leader; nothing to stop.
      }
    },
  }
}

export function realWatchEffects(binPath: string): WatchEffects {
  return {
    startBuild(repo) {
      return spawnTree(process.execPath, [binPath, 'build', repo.path, '--base', repo.base])
    },
    sleep: (ms, signal) =>
      new Promise((resolve) => {
        if (signal.aborted) return resolve()
        const timer = setTimeout(() => {
          signal.removeEventListener('abort', onAbort)
          resolve()
        }, ms)
        const onAbort = () => {
          clearTimeout(timer)
          resolve()
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }),
    log: (message) => console.error(message),
    now: () => Date.now(),
  }
}
