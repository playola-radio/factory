import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'

import { runAgent } from '../lib/agents.ts'

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH'
  }
  try {
    const stat = execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim()
    return stat.length > 0 && !stat.startsWith('Z')
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT'
  }
}

test('timed-out agent call kills the whole process group including grandchildren', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-agents-'))
  const binDir = path.join(tmp, 'bin')
  const runDir = path.join(tmp, 'run')
  const schemaFile = path.join(tmp, 'schema.json')
  const pidFile = path.join(tmp, 'grandchild.pid')
  fs.mkdirSync(binDir, { recursive: true })

  const fakeOutside = path.join(binDir, 'outside-voice')
  fs.writeFileSync(
    fakeOutside,
    `#!/bin/sh
sleep 30 &
echo $! > "${pidFile}"
wait
`,
    { mode: 0o755 },
  )

  let grandchildPid: number | undefined
  try {
    await assert.rejects(
      runAgent({
        vendor: 'outside',
        runDir,
        step: 'timeout-group',
        model: 'heavy',
        prompt: 'hello',
        schemaFile,
        cwd: tmp,
        timeoutMs: 600,
        env: { PATH: `${binDir}:${process.env.PATH ?? ''}` },
      }),
      /ended with SIGKILL/,
    )

    grandchildPid = Number(fs.readFileSync(pidFile, 'utf8').trim())
    assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0)

    const deadline = Date.now() + 1000
    while (isAlive(grandchildPid) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20))
    }
    assert.equal(isAlive(grandchildPid), false, `expected grandchild ${grandchildPid} to be killed`)
  } finally {
    if (grandchildPid && isAlive(grandchildPid)) {
      try {
        process.kill(grandchildPid, 'SIGKILL')
      } catch {}
    }
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('a running agent heartbeats a sidecar, keeping the run fresh for the auto-updater without touching the silent trace', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-agents-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const binDir = path.join(tmp, 'bin')
  const runDir = path.join(tmp, 'run')
  fs.mkdirSync(binDir)
  fs.writeFileSync(path.join(binDir, 'outside-voice'), '#!/bin/sh\nsleep 1\nexit 1\n', { mode: 0o755 })

  const run = runAgent({
    vendor: 'outside',
    runDir,
    step: 'quiet',
    model: 'heavy',
    prompt: 'hello',
    schemaFile: path.join(tmp, 'schema.json'),
    cwd: tmp,
    env: { PATH: `${binDir}:${process.env.PATH ?? ''}` },
  })
  const traceFile = path.join(runDir, 'traces', 'quiet.jsonl')
  const aliveFile = `${traceFile}.alive`
  await new Promise((r) => setTimeout(r, 200))
  // The child writes nothing, so both start stale; the heartbeat should refresh only the sidecar.
  const longAgo = new Date(Date.now() - 60 * 60 * 1000)
  fs.utimesSync(traceFile, longAgo, longAgo)
  fs.utimesSync(aliveFile, longAgo, longAgo)
  t.mock.timers.tick(30_000)
  await new Promise((r) => setTimeout(r, 100))
  // The auto-updater sees a fresh file (the sidecar) and does not take the run for idle.
  assert.ok(fs.statSync(aliveFile).mtimeMs > longAgo.getTime() + 30 * 60 * 1000)
  // The trace's own time is untouched, so a silent agent no longer looks like it is making progress.
  assert.ok(fs.statSync(traceFile).mtimeMs < longAgo.getTime() + 60 * 1000)
  await assert.rejects(run)
})

test('a successful outside-voice run receives the tier, schema, and prompt and returns the JSON written to -o', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-agents-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const binDir = path.join(tmp, 'bin')
  const runDir = path.join(tmp, 'run')
  const schemaFile = path.join(tmp, 'schema.json')
  fs.mkdirSync(binDir)
  fs.writeFileSync(
    path.join(binDir, 'outside-voice'),
    `#!/bin/sh
set -e
[ "$1" = "--tier" ] && [ "$2" = "heavy" ]
[ "$3" = "--schema" ] && [ "$4" = "${schemaFile}" ]
[ "$5" = "-o" ]
[ "$7" = "-" ]
prompt=$(cat)
[ "$prompt" = "hello" ]
printf '{"ok":true,"summary":"looks good"}\\n' > "$6"
`,
    { mode: 0o755 },
  )

  const result = await runAgent({
    vendor: 'outside',
    runDir,
    step: 'success',
    model: 'heavy',
    prompt: 'hello',
    schemaFile,
    cwd: tmp,
    env: { PATH: `${binDir}:${process.env.PATH ?? ''}` },
  })
  assert.deepEqual(result, { ok: true, summary: 'looks good' })
})

const FACTORY_CLAUDE_SETTINGS = path.resolve(import.meta.dirname, '..', 'claude', 'settings.json')

// A fake claude that records its arguments and the skills folder it was handed, then returns a structured result.
function fakeClaude(t: TestContext) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-agents-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const binDir = path.join(tmp, 'bin')
  const home = path.join(tmp, 'home')
  const argsFile = path.join(tmp, 'args.txt')
  const skillsFile = path.join(tmp, 'skills.txt')
  fs.mkdirSync(binDir)
  fs.mkdirSync(path.join(home, '.claude', 'hooks'), { recursive: true })
  fs.writeFileSync(path.join(home, '.claude', 'hooks', 'destructive-guard'), '#!/bin/sh\n', { mode: 0o755 })
  fs.writeFileSync(
    path.join(binDir, 'claude'),
    `#!/bin/sh
printf '%s\\n' "$@" > "${argsFile}"
previous=""
for arg in "$@"; do
  if [ "$previous" = "--add-dir" ]; then
    echo "$arg" > "${skillsFile}"
    for link in "$arg"/.claude/skills/*; do echo "$(basename "$link") -> $(readlink "$link")" >> "${skillsFile}"; done
  fi
  previous="$arg"
done
cat > /dev/null
echo '{"type":"result","is_error":false,"structured_output":{"ok":true}}'
`,
    { mode: 0o755 },
  )
  const addSkill = (name: string) => {
    const dir = path.join(home, '.claude', 'skills', name)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'SKILL.md'), '')
  }
  const call = {
    vendor: 'claude' as const,
    runDir: path.join(tmp, 'run'),
    step: 'implement',
    model: 'opus',
    prompt: 'build it',
    schemaFile: path.join(tmp, 'schema.json'),
    cwd: tmp,
    env: { PATH: `${binDir}:${process.env.PATH ?? ''}`, HOME: home },
  }
  fs.writeFileSync(call.schemaFile, '{}')
  const args = () => fs.readFileSync(argsFile, 'utf8').trim().split('\n')
  const skills = () => fs.readFileSync(skillsFile, 'utf8').trim().split('\n')
  return { home, call, args, skills, addSkill }
}

function flagValue(args: string[], flag: string): string | undefined {
  const at = args.indexOf(flag)
  return at === -1 ? undefined : args[at + 1]
}

test('a Claude run loads none of the user setup, only the factory settings and the repo own files', async (t) => {
  const { call, args } = fakeClaude(t)

  assert.deepEqual(await runAgent(call), { ok: true })
  assert.equal(flagValue(args(), '--setting-sources'), 'project,local')
  assert.equal(flagValue(args(), '--settings'), FACTORY_CLAUDE_SETTINGS)
  assert.ok(args().includes('--strict-mcp-config'))
  assert.equal(args().includes('--add-dir'), false)
})

test('a Claude run that can write gets exactly the skills its repo lists, and the folder is gone afterwards', async (t) => {
  const { home, call, skills, addSkill } = fakeClaude(t)
  addSkill('pfw-testing')
  addSkill('ux-evidence')
  addSkill('fix-review')

  await runAgent({ ...call, canWrite: true, skills: ['pfw-testing', 'ux-evidence', 'pfw-testing'] })
  const [folder, ...links] = skills()
  assert.deepEqual(links, [
    `pfw-testing -> ${path.join(home, '.claude', 'skills', 'pfw-testing')}`,
    `ux-evidence -> ${path.join(home, '.claude', 'skills', 'ux-evidence')}`,
  ])
  assert.equal(fs.existsSync(folder), false)
})

test('a Claude run refuses to start when a listed skill is not installed', async (t) => {
  const { call, args } = fakeClaude(t)

  await assert.rejects(runAgent({ ...call, canWrite: true, skills: ['pfw-testing'] }), /pfw-testing[\s\S]*factory\/setup/)
  assert.throws(args, /ENOENT/)
})

test('a Claude run refuses to start when a listed skill has no readable SKILL.md', async (t) => {
  const { home, call, args } = fakeClaude(t)
  fs.mkdirSync(path.join(home, '.claude', 'skills', 'pfw-testing'), { recursive: true })

  await assert.rejects(runAgent({ ...call, canWrite: true, skills: ['pfw-testing'] }), /pfw-testing[\s\S]*factory\/setup/)
  assert.throws(args, /ENOENT/)
})

for (const [what, breakGuard] of [
  ['is missing', (guard: string) => fs.rmSync(guard)],
  ['cannot be run', (guard: string) => fs.chmodSync(guard, 0o644)],
] as const) {
  test(`a Claude run that can write refuses to start when the destructive-command guard ${what}`, async (t) => {
    const { home, call, args } = fakeClaude(t)
    breakGuard(path.join(home, '.claude', 'hooks', 'destructive-guard'))

    await assert.rejects(runAgent({ ...call, canWrite: true }), /destructive-guard/)
    assert.throws(args, /ENOENT/)
    assert.equal(fs.existsSync(path.join(call.runDir, 'traces', 'implement.prompt.md')), false)
  })
}

test('the factory Claude settings keep the destructive-command guard and leave out co-author lines', () => {
  const settings = JSON.parse(fs.readFileSync(FACTORY_CLAUDE_SETTINGS, 'utf8'))
  assert.deepEqual(settings.attribution, { commit: '', pr: '' })
  assert.equal(settings.autoMemoryEnabled, false)
  assert.equal(settings.env.CLAUDE_CODE_DISABLE_1M_CONTEXT, '1')
  assert.deepEqual(settings.hooks.PreToolUse, [
    { matcher: 'Bash', hooks: [{ type: 'command', command: '"$HOME/.claude/hooks/destructive-guard"' }] },
  ])
})

test('the factory Claude settings raise only the Bash timeout ceiling, so a long step (a UX-evidence re-record) can ask for the time it needs', () => {
  const settings = JSON.parse(fs.readFileSync(FACTORY_CLAUDE_SETTINGS, 'utf8'))
  // The ceiling is lifted so a command that asks for a long timeout — `make ux-evidence`, which brings up a
  // Docker + Playwright stack and runs ~20 min — is not killed at the ~10-min default mid-record, which left
  // evidence stale and parked the build. The default is left untouched, so a command that asks for nothing still
  // fails fast on a genuine hang.
  assert.equal(settings.env.BASH_MAX_TIMEOUT_MS, '1800000')
  assert.equal(settings.env.BASH_DEFAULT_TIMEOUT_MS, undefined)
})

test('every prompt sent is saved next to its trace, and a repeated step keeps the earlier prompt', async (t) => {
  const { call } = fakeClaude(t)

  await runAgent({ ...call, prompt: 'first try' })
  await runAgent({ ...call, prompt: 'second try' })
  const traces = path.join(call.runDir, 'traces')
  assert.equal(fs.readFileSync(path.join(traces, 'implement.prompt.md'), 'utf8'), 'first try')
  assert.equal(fs.readFileSync(path.join(traces, 'implement.2.prompt.md'), 'utf8'), 'second try')
})
