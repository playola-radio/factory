import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Vendor } from './types.ts'

const STAGE_TIMEOUT_MS = 60 * 60 * 1000
// deploy/auto-update.sh takes a run whose trace files stop changing for two minutes as idle, and outside-voice
// writes nothing until it ends, so a running agent touches its trace file this often.
const TRACE_HEARTBEAT_MS = 30 * 1000
// Claude runs load only these settings plus the target repo's own files, never the owner's personal setup.
const CLAUDE_SETTINGS = path.join(import.meta.dirname, '..', 'claude', 'settings.json')

export const OTHER_VENDOR: Record<Vendor, Vendor> = { claude: 'outside', outside: 'claude' }
// For the outside vendor the "model" is an outside-voice tier; the provider and model live in its config.
export const DEFAULT_MODEL: Record<Vendor, string> = { claude: 'opus', outside: 'heavy' }
export const NO_DELEGATION: Record<Vendor, string> = {
  claude: 'Do this work yourself in this Claude session. Do NOT hand any of it to another AI tool (`outside-voice`, `codex`, `agy` or similar), and do not invoke skills.',
  outside: 'Do not read or follow files under `~/.claude/` or `.claude/skills/`.',
}

interface StageCall {
  model: string
  prompt: string
  schemaFile: string
  cwd: string
  traceFile: string
  canWrite?: boolean
  skills?: string[]
  timeoutMs?: number
  env?: Record<string, string>
}

export interface AgentCall extends Omit<StageCall, 'traceFile'> {
  vendor: Vendor
  runDir: string
  step: string
}

const runningChildren = new Set<ChildProcess>()
let signalsRegistered = false

function killChildGroup(child: ChildProcess): void {
  if (child.pid === undefined) return
  try {
    process.kill(-child.pid, 'SIGKILL')
  } catch {
    // Already gone.
  }
}

function registerSignalHandlers(): void {
  if (signalsRegistered) return
  signalsRegistered = true
  const handleSignal = (code: number) => () => {
    for (const child of runningChildren) killChildGroup(child)
    process.exit(code)
  }
  process.on('SIGINT', handleSignal(130))
  process.on('SIGTERM', handleSignal(143))
  process.on('SIGHUP', handleSignal(129))
}

function runProcess(command: string, args: string[], { cwd, prompt, traceFile, timeoutMs = STAGE_TIMEOUT_MS, env }: StageCall): Promise<string> {
  registerSignalHandlers()
  savePrompt(traceFile, prompt)
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'], detached: true })
    runningChildren.add(child)
    const trace = fs.createWriteStream(traceFile, { flags: 'a' })
    const heartbeat = setInterval(() => fs.utimes(traceFile, new Date(), new Date(), () => {}), TRACE_HEARTBEAT_MS)
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => {
      stdout += chunk
      trace.write(chunk)
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    const timer = setTimeout(() => {
      killChildGroup(child)
    }, timeoutMs)
    child.on('error', (err) => {
      clearTimeout(timer)
      clearInterval(heartbeat)
      runningChildren.delete(child)
      trace.end()
      reject(err)
    })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      clearInterval(heartbeat)
      runningChildren.delete(child)
      trace.end()
      if (code === 0) resolve(stdout)
      else reject(new Error(`${command} ended with ${code ?? signal}: ${stderr.slice(-2000)}`))
    })
    child.stdin.end(prompt)
  })
}

function hasFileMode(file: string, mode: number): boolean {
  try {
    fs.accessSync(file, mode)
    return fs.statSync(file).isFile()
  } catch {
    return false
  }
}

// A folder holding only the listed skills, for --add-dir, so they load under the names repos use for them.
function linkSkills(home: string, listed: string[]): string {
  const skills = [...new Set(listed)]
  const source = (name: string) => path.join(home, '.claude', 'skills', name)
  const missing = skills.filter((name) => !hasFileMode(path.join(source(name), 'SKILL.md'), fs.constants.R_OK))
  if (missing.length > 0) throw new Error(`factory/config.json lists skills that are not installed in ${path.join(home, '.claude', 'skills')}: ${missing.join(', ')}`)
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-skills-'))
  fs.mkdirSync(path.join(folder, '.claude', 'skills'), { recursive: true })
  for (const name of skills) fs.symlinkSync(source(name), path.join(folder, '.claude', 'skills', name))
  return folder
}

async function runClaude(call: StageCall): Promise<unknown> {
  const schema = fs.readFileSync(call.schemaFile, 'utf8')
  const home = call.env?.HOME ?? os.homedir()
  let skillsFolder: string | undefined
  if (call.canWrite) {
    // A hook command that is missing or cannot run only logs an error and lets the shell command run, so check it can.
    const guard = path.join(home, '.claude', 'hooks', 'destructive-guard')
    if (!hasFileMode(guard, fs.constants.X_OK)) throw new Error(`Claude runs that can write need ${guard}, which claude/settings.json runs before every shell command, as an executable file. Install it from ai-skills.`)
    if (call.skills?.length) skillsFolder = linkSkills(home, call.skills)
  }
  let stdout: string
  try {
    stdout = await runProcess(
      'claude',
      [
        '-p', '--model', call.model, '--output-format', 'stream-json', '--verbose', '--json-schema', schema,
        '--setting-sources', 'project,local', '--settings', CLAUDE_SETTINGS, '--strict-mcp-config',
        ...(skillsFolder ? ['--add-dir', skillsFolder] : []),
        ...(call.canWrite ? ['--permission-mode', 'bypassPermissions'] : ['--allowedTools', 'Read,Grep,Glob']),
      ],
      call,
    )
  } finally {
    if (skillsFolder) fs.rmSync(skillsFolder, { recursive: true, force: true })
  }
  const events = stdout.split('\n').filter(Boolean).map((line) => JSON.parse(line))
  const result = events.findLast((event) => event.type === 'result')
  if (!result || result.is_error || !result.structured_output) {
    throw new Error(`claude returned no structured result; see ${call.traceFile}`)
  }
  return result.structured_output
}

async function runOutside(call: StageCall): Promise<unknown> {
  const lastMessageFile = call.traceFile.replace(/\.jsonl$/, '.last-message.json')
  await runProcess(
    'outside-voice',
    ['--tier', call.model, '--schema', call.schemaFile, '-o', lastMessageFile, '-'],
    call,
  )
  return JSON.parse(fs.readFileSync(lastMessageFile, 'utf8'))
}

const RUNNERS = { claude: runClaude, outside: runOutside }

// Keeps the exact prompt beside its trace. A step run again (a retry, a later attempt) keeps every earlier prompt too.
function savePrompt(traceFile: string, prompt: string): void {
  const stem = traceFile.replace(/\.jsonl$/, '')
  for (let attempt = 1; ; attempt++) {
    try {
      fs.writeFileSync(`${stem}${attempt === 1 ? '' : `.${attempt}`}.prompt.md`, prompt, { flag: 'wx' })
      return
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  }
}

export function runAgent({ vendor, runDir, step, ...call }: AgentCall): Promise<unknown> {
  const traceDir = path.join(runDir, 'traces')
  fs.mkdirSync(traceDir, { recursive: true })
  return RUNNERS[vendor]({ ...call, traceFile: path.join(traceDir, `${step}.jsonl`) })
}
