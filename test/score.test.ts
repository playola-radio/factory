import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'

import * as compact from '../lib/compact.ts'
import { buildRunning, checkAnswer, checkOptions, eligiblePrs, outsideJudge, readScores, scoreOf, SCORER_VERSION, scoreRun, Yielded } from '../lib/score.ts'
import type { Judge, ScoreDeps } from '../lib/score.ts'
import type { Signature } from '../lib/signatures.ts'
import { diskStore } from '../lib/store.ts'
import type { FactoryEvent, FrictionInstance, Store } from '../lib/store.ts'
import { resolvedEvents, runTracesDir, syncLoop } from '../lib/sync.ts'

const ROOT = path.resolve(import.meta.dirname, '..')
const RUN = '98093cbb-16c0-43a9-b026-cc9b1d91c47a'
const DESIGN = '001-first'
const NOW = '2026-12-30T08:14:07.512Z'
const EVIDENCE = 'playwright-cli not found'
const SIGNATURES: Signature[] = [{ id: 'playwright-cli-missing', pattern: /playwright-cli.*not found/, fixLocation: 'host', fix: 'Install playwright-cli.' }]

const line = (value: unknown) => `${JSON.stringify(value)}\n`
const temp = (name: string) => fs.mkdtempSync(path.join(os.tmpdir(), `factory-${name}-`))
const instance = (extra: object = {}): FrictionInstance => ({ signature: 'playwright-cli-missing', evidence: EVIDENCE, toolCallsLost: 3, fixLocation: 'host', fixHint: 'Install it.', ...extra })

const TRACE =
  line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'playwright-cli open' } }] } }) +
  line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: `Exit code 127\n${EVIDENCE}` }] } })

// A factory home on disk, with an event log and step traces.
function factory() {
  const home = temp('score')
  const store = diskStore(home)
  const traceFolder = (repo: string, design: string) => runTracesDir(home, repo, design)
  const event = (type: FactoryEvent['type'], at: string, pr = 1, repo = 'owner/app') => store.record({ at, repo, design: DESIGN, runId: RUN, pr, type })
  const trace = (file: string, text = TRACE, repo = 'owner/app') => {
    fs.mkdirSync(traceFolder(repo, DESIGN), { recursive: true })
    fs.writeFileSync(path.join(traceFolder(repo, DESIGN), file), text)
  }
  return {
    home,
    store,
    event,
    trace,
    // A PR that merged on the given December day.
    merged(pr: number, day: number, repo = 'owner/app') {
      event('pr started', `2026-12-${day}T10:00:00.000Z`, pr, repo)
      event('pr merged', `2026-12-${day}T12:00:00.000Z`, pr, repo)
      trace(`implement-pr-${pr}.jsonl`, TRACE, repo)
    },
    eligible: () => eligiblePrs(resolvedEvents(store.eventLog()), traceFolder),
    scores: () => readScores(path.join(home, 'scores.jsonl')),
    events: () => resolvedEvents(store.eventLog()).filter(({ type }) => type === 'pr scored'),
    // Runs `factory score` with a fake judge, and returns what it printed and logged with its exit code.
    async run(judge: Judge, options: { limit?: number; replayVersion?: string } = {}, deps: Partial<ScoreDeps> = {}) {
      const printed: string[] = []
      const logged: string[] = []
      const code = await scoreRun({ limit: 10, tier: 'heavy', ...options }, {
        events: resolvedEvents(store.eventLog()),
        traceFolder,
        scoresFile: path.join(home, 'scores.jsonl'),
        store,
        judge,
        buildRunning: () => false,
        signatures: SIGNATURES,
        homeDir: '/Users/someone',
        now: () => new Date(NOW),
        print: (text) => void printed.push(text),
        log: (text) => void logged.push(text),
        ...deps,
      })
      return { code, printed, logged }
    },
  }
}

// A judge that gives each answer in turn, throwing the errors among them, and keeps the prompts it was sent.
function fakeJudge(...answers: (FrictionInstance[] | Error)[]) {
  const prompts: string[] = []
  const judge: Judge = async (prompt) => {
    const answer = answers[prompts.length] ?? []
    prompts.push(prompt)
    if (answer instanceof Error) throw answer
    return { answer: { instances: answer }, grader: 'antigravity/fake' }
  }
  return { judge, prompts }
}

test('a PR that has not merged or closed is not graded', () => {
  const f = factory()
  f.event('pr started', '2026-12-10T10:00:00.000Z')
  f.trace('implement-pr-1.jsonl')
  assert.deepEqual(f.eligible(), [])
  f.event('pr closed', '2026-12-10T11:00:00.000Z')
  assert.equal(f.eligible().length, 1)
})

test('a PR started again after it merged is not graded', () => {
  const f = factory()
  f.merged(1, 10)
  f.event('pr started', '2026-12-11T10:00:00.000Z')
  assert.deepEqual(f.eligible(), [])
})

test('a PR with no traces, or only empty ones, is not graded', () => {
  const f = factory()
  f.event('pr merged', '2026-12-10T10:00:00.000Z', 1)
  assert.deepEqual(f.eligible(), [])
  f.trace('implement-pr-1.jsonl', '')
  assert.deepEqual(f.eligible(), [])
})

test('PRs of two repos that share a trace folder are not graded', () => {
  const f = factory()
  f.merged(1, 10)
  f.merged(1, 11, 'other/app')
  f.merged(1, 12, 'owner/web')
  assert.deepEqual(f.eligible().map(({ repo }) => repo), ['owner/web'])
})

test('a repo spelled in two cases is one repo, not two that share a folder', () => {
  const f = factory()
  f.event('pr started', '2026-12-10T10:00:00.000Z', 1, 'Owner/app')
  f.event('pr merged', '2026-12-10T12:00:00.000Z', 1)
  f.trace('implement-pr-1.jsonl')
  assert.equal(f.eligible().length, 1)
})

test('the PR that finished last comes first', () => {
  const f = factory()
  f.merged(1, 11)
  f.merged(2, 13)
  f.merged(3, 12)
  assert.deepEqual(f.eligible().map(({ pr }) => pr), [2, 3, 1])
})

test('no PR of a design that was ever abandoned is graded, even once it is claimed again', () => {
  const f = factory()
  f.merged(1, 10)
  f.merged(1, 10, 'owner/web')
  f.store.record({ at: '2026-12-11T10:00:00.000Z', repo: 'owner/app', design: DESIGN, runId: RUN, type: 'design abandoned' })
  assert.deepEqual(f.eligible().map(({ repo }) => repo), ['owner/web'])
  f.merged(1, 12)
  assert.deepEqual(f.eligible().map(({ repo }) => repo), ['owner/web'])
})

test("a PR's steps are read in the order they ran: implement, gate fixes, then reviews, each by round", () => {
  const f = factory()
  f.merged(1, 10)
  const steps = ['implement-pr-1.jsonl', 'gate-pr-1-round-2-fix.jsonl', 'gate-pr-1-round-10-fix.jsonl', 'review-pr-1-round-2.jsonl', 'review-pr-1-round-10.jsonl']
  for (const step of steps) f.trace(step)
  for (const other of ['implement-pr-11.jsonl', 'gate-pr-1-round-1-break.jsonl', 'review-pr-1-round-1.prompt.md', 'gate-pr-11-round-1-fix.jsonl']) f.trace(other)
  assert.deepEqual(f.eligible()[0].files.map((file) => path.basename(file)), steps)
})

test('a line from before runs had ids gets the run id the report server is sent for it', async () => {
  const f = factory()
  const old = (type: string, at: string, pr?: number) => fs.appendFileSync(path.join(f.home, 'events.jsonl'), line({ at, repo: 'owner/app', design: DESIGN, ...(pr && { pr }), type }))
  old('design claimed', '2026-12-10T09:00:00.000Z')
  old('pr started', '2026-12-10T10:00:00.000Z', 1)
  old('pr merged', '2026-12-10T12:00:00.000Z', 1)
  f.trace('implement-pr-1.jsonl')

  let sent: { type: string; runId: string }[] = []
  let finish = () => {}
  const stop = new Promise<void>((resolve) => (finish = resolve))
  await syncLoop({ FACTORY_REPORT_TOKEN: 'token' }, {
    store: f.store,
    signature: () => '',
    repos: () => [],
    post: async (_url, _token, body) => {
      sent = JSON.parse(body).events
      return { status: 204, reply: null }
    },
    onboarding: () => null,
    received: () => {},
    delivered: () => {},
    answerer: null,
    now: () => new Date(NOW),
    sleep: async () => finish(),
    log: () => {},
  }, stop)
  assert.equal(f.eligible()[0].runId, sent.find(({ type }) => type === 'pr merged')!.runId)
})

test('evidence must be in the run, ignoring only spacing', () => {
  const run = `-> [1] exit 127:\n  playwright-cli   not\nfound`
  const { instances, dropped } = checkAnswer({ instances: [instance({ evidence: ' playwright-cli not\tfound ' }), instance({ signature: 'made-up', evidence: 'playwright-cli was not found' })] }, run)
  assert.deepEqual(instances, [instance()])
  assert.equal(dropped.length, 1)
  assert.match(dropped[0], /made-up.*not in the run/)
})

test('instances with the same signature become one, with their lost calls added up', () => {
  const { instances } = checkAnswer({ instances: [instance(), instance({ evidence: 'not found', toolCallsLost: 4, fixHint: 'Second.' })] }, EVIDENCE)
  assert.deepEqual(instances, [instance({ toolCallsLost: 7 })])
})

test('an instance with a bad signature or fix location is dropped', () => {
  const bad = [instance({ signature: 'Bad_Id' }), instance({ signature: 'x' }), instance({ fixLocation: 'cloud' }), null]
  const { instances, dropped } = checkAnswer({ instances: bad }, EVIDENCE)
  assert.deepEqual(instances, [])
  assert.equal(dropped.length, 4)
})

test('a dropped duplicate adds nothing to the one that is kept', () => {
  const { instances } = checkAnswer({ instances: [instance({ evidence: 'invented', toolCallsLost: 50 }), instance()] }, EVIDENCE)
  assert.deepEqual(instances, [instance()])
})

test('evidence and hints are cut to 200 characters, never through a character', () => {
  const evidence = `${'e'.repeat(199)}😀 end`
  const [kept] = checkAnswer({ instances: [instance({ evidence, fixHint: 'h'.repeat(300) })] }, evidence).instances
  assert.equal(kept.fixHint, 'h'.repeat(200))
  assert.equal(kept.evidence, 'e'.repeat(199))
})

test('an instance with blank evidence or a blank hint is dropped', () => {
  const { instances, dropped } = checkAnswer({ instances: [instance({ evidence: '' }), instance({ evidence: ' \n ' }), instance({ fixHint: ' ' })] }, EVIDENCE)
  assert.deepEqual(instances, [])
  assert.equal(dropped.length, 3)
})

test('lost calls are a whole number of at least 0', () => {
  const lost = (toolCallsLost: unknown) => checkAnswer({ instances: [instance({ toolCallsLost })] }, EVIDENCE).instances[0].toolCallsLost
  assert.deepEqual([-3, 2.7, 'many', undefined].map(lost), [0, 2, 0, 0])
})

test('an answer with no list of instances is an error, not a clean run', () => {
  for (const answer of [null, {}, { instances: 'none' }]) assert.throws(() => checkAnswer(answer, EVIDENCE), /no list of instances/)
})

test('the score comes from how many tool calls the friction cost', () => {
  assert.deepEqual(scoreOf([]), { score: 1, passed: true })
  assert.deepEqual(scoreOf([instance({ toolCallsLost: 0 })]), { score: 0.6, passed: false })
  assert.deepEqual(scoreOf([instance({ toolCallsLost: 4 }), instance({ toolCallsLost: 5 })]), { score: 0.6, passed: false })
  assert.deepEqual(scoreOf([instance({ toolCallsLost: 4 }), instance({ toolCallsLost: 6 })]), { score: 0.2, passed: false })
})

test('bad options are refused by name', () => {
  assert.throws(() => checkOptions({ replay: true }), { message: '--replay needs --version' })
  assert.throws(() => checkOptions({ version: '2-rc1' }), { message: '--version needs --replay' })
  assert.throws(() => checkOptions({ replay: true, version: '2' }), { message: 'a replay version must not be a whole number: 2' })
  assert.throws(() => checkOptions({ replay: true, version: 'Bad/Version' }), { message: 'a replay version is 1 to 32 lower-case letters, digits, dots, underscores or hyphens: Bad/Version' })
  for (const limit of ['0', '1.5', '-1', 'ten', '']) assert.throws(() => checkOptions({ limit }), { message: '--limit must be a whole number of at least 1' })
  assert.throws(() => checkOptions({ tier: 'huge' }), { message: '--tier must be heavy, mid or light' })
  assert.deepEqual(checkOptions({}), { limit: 10, tier: 'heavy', replayVersion: undefined })
  assert.deepEqual(checkOptions({ replay: true, version: '2-rc1', limit: '3', tier: 'mid' }), { limit: 3, tier: 'mid', replayVersion: '2-rc1' })
})

test("a build is running when a live process holds a claimed repo's lock", () => {
  const { home, store } = factory()
  claim(store)
  assert.equal(buildRunning(home, store), false)
  const lock = path.join(home, 'worktrees', 'owner__app', 'build.pid')
  fs.mkdirSync(path.dirname(lock), { recursive: true })
  fs.writeFileSync(path.join(home, 'worktrees', '.DS_Store'), '')
  assert.equal(buildRunning(home, store), false)
  fs.writeFileSync(lock, String(spawnSync('true').pid))
  assert.equal(buildRunning(home, store), false)
  fs.writeFileSync(lock, String(process.pid))
  assert.equal(buildRunning(home, store), true)
})

test("the watcher's check of a repo with nothing to build is not a running build", () => {
  const f = factory()
  lock(f.home)
  assert.equal(buildRunning(f.home, f.store), false)
  claim(f.store)
  assert.equal(buildRunning(f.home, f.store), true)
})

test('a PR waiting on the owner is not a running build until its review starts again', () => {
  const f = factory()
  claim(f.store)
  lock(f.home)
  f.event('pr waiting on owner', '2026-12-10T10:00:00.000Z', 2)
  assert.equal(buildRunning(f.home, f.store), false)
  f.event('pr scored', '2026-12-10T11:00:00.000Z', 1)
  assert.equal(buildRunning(f.home, f.store), false)
  f.event('review started', '2026-12-10T12:00:00.000Z', 2)
  assert.equal(buildRunning(f.home, f.store), true)
})

test('each graded PR is kept in scores.jsonl and sent as a pr_score, and is not graded again', async () => {
  const f = factory()
  f.merged(1, 10)
  f.merged(2, 11)
  const { judge, prompts } = fakeJudge([instance()], [])
  const { code, printed } = await f.run(judge)
  assert.equal(code, 0)
  assert.deepEqual(printed, [`graded owner/app ${DESIGN} PR 2: score 0.6, 1 instances`, `graded owner/app ${DESIGN} PR 1: score 1, 0 instances`, 'graded 2, failed 0, done'])
  assert.match(prompts[0], /\| playwright-cli-missing \| `playwright-cli\.\*not found` \| host \| Install playwright-cli\. \|/)
  assert.ok(prompts[0].includes(`-> [1] exit 127: ${EVIDENCE}`), prompts[0])

  const verdict = { scorer: 'env_friction', scorerVersion: '1', score: 0.6, passed: false, grader: 'antigravity/fake', instances: [instance()] }
  const clean = { ...verdict, score: 1, passed: true, instances: [] }
  assert.deepEqual(f.scores(), [{ repo: 'owner/app', design: DESIGN, pr: 2, ...verdict }, { repo: 'owner/app', design: DESIGN, pr: 1, ...clean }])
  const events = f.events()
  assert.deepEqual(events.map(({ pr, runId, at }) => ({ pr, runId, at })), [{ pr: 2, runId: RUN, at: NOW }, { pr: 1, runId: RUN, at: NOW }])
  assert.deepEqual(events.map(({ artifactId }) => f.store.artifact(artifactId!)), [verdict, clean])

  assert.deepEqual((await f.run(judge)).printed, ['graded 0, failed 0, done'])
  assert.equal(prompts.length, 2)
})

test('--limit grades only that many PRs, newest first', async () => {
  const f = factory()
  f.merged(1, 10)
  f.merged(2, 11)
  await f.run(fakeJudge().judge, { limit: 1 })
  assert.deepEqual(f.scores().map(({ pr }) => pr), [2])
  await f.run(fakeJudge().judge, { limit: 1 })
  assert.deepEqual(f.scores().map(({ pr }) => pr), [2, 1])
})

test('nothing is graded while a build runs', async () => {
  const f = factory()
  f.merged(1, 10)
  const { judge, prompts } = fakeJudge()
  const { code, printed } = await f.run(judge, {}, { buildRunning: () => true })
  assert.equal(code, 0)
  assert.deepEqual(printed, ['a build is running; stopping', 'graded 0, failed 0, stopped: a build is running'])
  assert.equal(prompts.length, 0)
})

test('a build that starts during a call ends the run with nothing written', async () => {
  const f = factory()
  f.merged(1, 10)
  f.merged(2, 11)
  const { judge, prompts } = fakeJudge(new Yielded('a build started'))
  const { code, printed } = await f.run(judge)
  assert.equal(code, 0)
  assert.deepEqual(printed, [`skipped owner/app ${DESIGN} PR 2: a build started`, 'graded 0, failed 0, stopped: a build started'])
  assert.equal(prompts.length, 1)
  assert.deepEqual([f.scores(), f.events()], [[], []])
})

test('one failed call is skipped and the next PR is graded', async () => {
  const f = factory()
  f.merged(1, 10)
  f.merged(2, 11)
  const { code, printed } = await f.run(fakeJudge(new Error('no quota'), []).judge)
  assert.equal(code, 0)
  assert.equal(printed[0], `failed owner/app ${DESIGN} PR 2: no quota`)
  assert.equal(printed.at(-1), 'graded 1, failed 1, done')
  assert.deepEqual(f.scores().map(({ pr }) => pr), [1])
})

test('two failed calls in a row stop the run', async () => {
  const f = factory()
  for (const pr of [1, 2, 3]) f.merged(pr, 10 + pr)
  const { judge, prompts } = fakeJudge(new Error('no quota'), new Error('no quota'))
  const { code, printed } = await f.run(judge)
  assert.equal(code, 1)
  assert.equal(printed.at(-1), 'graded 0, failed 2, stopped: 2 failures in a row')
  assert.equal(prompts.length, 2)
  assert.deepEqual(f.scores(), [])
})

test('a replay keeps its scores apart and sends nothing', async () => {
  const f = factory()
  f.merged(1, 10)
  await f.run(fakeJudge().judge)
  await f.run(fakeJudge().judge, { replayVersion: '1-rc1' })
  await f.run(fakeJudge().judge, { replayVersion: '1-rc1' })
  assert.deepEqual(f.scores().map(({ scorerVersion }) => scorerVersion), ['1', '1-rc1'])
  assert.equal(f.events().length, 1)
  assert.equal(fs.readdirSync(path.join(f.home, 'artifacts')).length, 1)
})

test('the reason an instance was dropped is logged', async () => {
  const f = factory()
  f.merged(1, 10)
  const { logged } = await f.run(fakeJudge([instance({ evidence: 'invented' })]).judge)
  assert.deepEqual(logged, [`owner/app ${DESIGN} PR 1: dropped "playwright-cli-missing": its evidence is not in the run: invented`])
})

test('a line of scores.jsonl that is not a score is skipped with a warning', () => {
  const file = path.join(temp('ledger'), 'scores.jsonl')
  assert.deepEqual(readScores(file), [])
  fs.writeFileSync(file, `{"repo":"own\n${line({ repo: 'owner/app', design: DESIGN, pr: 1 })}`)
  const logged: string[] = []
  assert.equal(readScores(file, (text) => void logged.push(text)).length, 1)
  assert.equal(logged.length, 1)
  assert.match(logged[0], /line 1 /)
})

// Puts a fake outside-voice first on PATH, so no test can reach the real one.
function fakeOutsideVoice(t: TestContext, script: string): string {
  const dir = temp('fake')
  fs.writeFileSync(path.join(dir, 'outside-voice'), `#!/bin/sh\n${script}\n`, { mode: 0o755 })
  const before = process.env.PATH
  process.env.PATH = `${dir}:${before}`
  t.after(() => {
    process.env.PATH = before
  })
  return dir
}

function alive(pid: number): boolean {
  try {
    return process.kill(pid, 0)
  } catch {
    return false
  }
}

async function until(met: () => boolean, what: string) {
  const deadline = Date.now() + 10_000
  while (!met()) {
    assert.ok(Date.now() < deadline, `timed out waiting until ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

test('grading never runs on Claude', async (t) => {
  const dir = fakeOutsideVoice(t, 'touch "$(dirname "$0")/ran"')
  const judge = outsideJudge({ buildRunning: () => false, outsideLog: '/none', provider: 'claude' })
  await assert.rejects(judge('prompt', 'heavy'), { message: 'grading must never run on Claude' })
  assert.equal(fs.existsSync(path.join(dir, 'ran')), false)
})

// Records how it was called, then waits as a slow model would, with a child of its own.
const SLOW = `here="$(dirname "$0")"
echo "$@" > "$here/argv"
pwd > "$here/cwd"
echo "$OUTSIDE_VOICE_PROVIDER" > "$here/provider"
sleep 30 &
echo $! > "$here/pid.tmp"
mv "$here/pid.tmp" "$here/pid"
wait`

test('a build that starts during a call kills the call and its children', async (t) => {
  const dir = fakeOutsideVoice(t, SLOW)
  const read = (name: string) => fs.readFileSync(path.join(dir, name), 'utf8').trim()
  const judge = outsideJudge({ buildRunning: () => fs.existsSync(path.join(dir, 'pid')), outsideLog: '/none', pollMs: 50 })
  await assert.rejects(judge('prompt', 'heavy'), Yielded)
  await until(() => !alive(Number(read('pid'))), 'the child is dead')
  const scratch = read('cwd')
  assert.equal(read('argv'), `--tier heavy --schema ${path.join(ROOT, 'schemas', 'score-env-friction.json')} -o ${scratch}/answer.json -`)
  assert.equal(read('provider'), 'antigravity')
  assert.match(path.basename(scratch), /^factory-score-/)
  assert.equal(fs.existsSync(scratch), false)
})

test('a build that started before the call means the model is never called', async (t) => {
  const dir = fakeOutsideVoice(t, SLOW)
  await assert.rejects(outsideJudge({ buildRunning: () => true, outsideLog: '/none', pollMs: 1_500 })('prompt', 'heavy'), Yielded)
  assert.equal(fs.existsSync(path.join(dir, 'argv')), false)
})

test('a call that takes too long is killed and fails', async (t) => {
  const dir = fakeOutsideVoice(t, SLOW)
  const judge = outsideJudge({ buildRunning: () => false, outsideLog: '/none', timeoutMs: 1_500 })
  await assert.rejects(judge('prompt', 'heavy'), (error: Error) => !(error instanceof Yielded) && /no answer after/.test(error.message))
  await until(() => !alive(Number(fs.readFileSync(path.join(dir, 'pid'), 'utf8'))), 'the child is dead')
})

test('the grader is the model outside-voice logged for this call, or the tier when it logged none', async (t) => {
  const dir = fakeOutsideVoice(t, `here="$(dirname "$0")"
cat > "$here/prompt"
echo '{"instances":[]}' > answer.json
[ "$2" = light ] || echo "{\\"dir\\":\\"$(pwd)\\",\\"provider\\":\\"antigravity\\",\\"model\\":\\"gemini-test\\"}" >> "$here/runs.jsonl"`)
  const judge = outsideJudge({ buildRunning: () => false, outsideLog: path.join(dir, 'runs.jsonl') })
  assert.deepEqual(await judge('the prompt', 'heavy'), { answer: { instances: [] }, grader: 'antigravity/gemini-test' })
  assert.equal(fs.readFileSync(path.join(dir, 'prompt'), 'utf8'), 'the prompt')
  assert.equal((await judge('the prompt', 'light')).grader, 'antigravity/light')
})

test('a call that fails without reading a long prompt says what outside-voice said', async (t) => {
  fakeOutsideVoice(t, 'echo "out of quota" >&2\nexit 3')
  await assert.rejects(outsideJudge({ buildRunning: () => false, outsideLog: '/none' })('x'.repeat(1_000_000), 'heavy'), /ended with 3: out of quota/)
})

test('the rubric changes only with its version', () => {
  const why = 'The rubric or the compactor changed: calibrate it again (bin/calibrate-friction.ts), bump SCORER_VERSION in lib/score.ts, then record the new values here.'
  const hash = createHash('sha256')
  for (const file of ['prompts/score-env-friction.md', 'schemas/score-env-friction.json']) hash.update(fs.readFileSync(path.join(ROOT, file)))
  assert.deepEqual({ version: SCORER_VERSION, hash: hash.digest('hex') }, { version: '1', hash: '1459ad64336cc5e3b17277c8b4a6c27e2557b1f7fcfd47622fc9f01804c6c291' }, why)
  const { COMMAND_CHARS, OK_CHARS, ERROR_CHARS, MIDDLE_LINES, LINE_CHARS, TEXT_CHARS, HEAD_BYTES, TAIL_BYTES, MAX_BYTES, ERROR_LINE } = compact
  assert.deepEqual([COMMAND_CHARS, OK_CHARS, ERROR_CHARS, MIDDLE_LINES, LINE_CHARS, TEXT_CHARS, HEAD_BYTES, TAIL_BYTES, MAX_BYTES], [400, 250, 400, 8, 200, 300, 80 * 1024, 160 * 1024, 240 * 1024], why)
  assert.equal(String(ERROR_LINE), String.raw`/error|fail|fatal|not found|unable|denied|no such|cannot|can't|timed? ?out|refused|missing|invalid|exception|blocked|EINVAL|EADDRINUSE|ENOENT/i`, why)
})

// The command itself, with a fake outside-voice that notes it was run.
function command(f: { home: string }, script: string) {
  const bin = temp('fake')
  fs.writeFileSync(path.join(bin, 'outside-voice'), `#!/bin/sh\ntouch "${bin}/ran"\n${script}\n`, { mode: 0o755 })
  const env = { ...process.env, FACTORY_HOME: f.home, XDG_STATE_HOME: temp('state'), PATH: `${bin}:${process.env.PATH}` }
  return { bin, env, args: [path.join(ROOT, 'bin', 'factory.ts'), 'score'], ran: () => fs.existsSync(path.join(bin, 'ran')) }
}

function cli(f: { home: string }, script: string, ...args: string[]) {
  const given = command(f, script)
  const run = spawnSync('node', [...given.args, ...args], { encoding: 'utf8', timeout: 30_000, env: given.env })
  return { ...run, ran: given.ran() }
}

const claim = (store: Store) => store.claim({ repo: 'owner/app', design: DESIGN, base: 'main', startedAt: NOW, prs: [], runId: RUN })

function lock(home: string) {
  const file = path.join(home, 'worktrees', 'owner__app', 'build.pid')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, String(process.pid))
}

test('factory score refuses a replay under a whole number or with no version', () => {
  const numbered = cli(factory(), '', '--replay', '--version', '2')
  assert.deepEqual([numbered.status, numbered.stderr, numbered.ran], [1, 'a replay version must not be a whole number: 2\n', false])
  const unnamed = cli(factory(), '', '--replay')
  assert.deepEqual([unnamed.status, unnamed.stderr, unnamed.ran], [1, '--replay needs --version\n', false])
})

test('factory score gives way to a running build without calling the model', () => {
  const f = factory()
  f.merged(1, 10)
  claim(f.store)
  lock(f.home)
  const run = cli(f, 'exit 1')
  assert.deepEqual([run.status, run.ran], [0, false], run.stderr)
  assert.match(run.stdout, /^a build is running; stopping\n/)
})

test('factory score refuses to run beside another one', () => {
  const f = factory()
  f.merged(1, 10)
  fs.writeFileSync(path.join(f.home, 'score.pid'), String(process.pid))
  const run = cli(f, 'exit 1')
  assert.deepEqual([run.status, run.ran], [1, false])
  assert.match(run.stderr, /^A factory score is already running on /)
  assert.equal(fs.readFileSync(path.join(f.home, 'score.pid'), 'utf8'), String(process.pid))
})

test('factory score grades a PR in the factory home it is given', () => {
  const f = factory()
  f.merged(1, 10)
  const run = cli(f, `cat > /dev/null; echo '${JSON.stringify({ instances: [instance()] })}' > answer.json`)
  assert.equal(run.status, 0, run.stderr)
  assert.equal(run.stdout, `graded owner/app ${DESIGN} PR 1: score 0.6, 1 instances\ngraded 1, failed 0, done\n`)
  assert.deepEqual(f.scores()[0].instances, [instance()])
  assert.equal(f.events().length, 1)
  assert.equal(fs.existsSync(path.join(f.home, 'score.pid')), false)
})

test('stopping factory score takes the model call down with it', async () => {
  const f = factory()
  f.merged(1, 10)
  const { bin, env, args } = command(f, SLOW)
  const child = spawn('node', args, { env, stdio: 'ignore' })
  await until(() => fs.existsSync(path.join(bin, 'pid')), 'the model is called')
  child.kill('SIGTERM')
  const [code] = await once(child, 'exit')
  assert.equal(code, 143)
  await until(() => !alive(Number(fs.readFileSync(path.join(bin, 'pid'), 'utf8'))), 'the child is dead')
  assert.equal(fs.existsSync(fs.readFileSync(path.join(bin, 'cwd'), 'utf8').trim()), false)
  assert.deepEqual(f.scores(), [])
})
