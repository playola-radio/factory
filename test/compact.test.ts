import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { compactPr, HEAD_BYTES, TAIL_BYTES } from '../lib/compact.ts'

const HOME = '/Users/someone'
const WORKTREE = `${HOME}/factory/worktrees/owner__app/factory__001-first__pr-1`

const line = (value: unknown) => `${JSON.stringify(value)}\n`
const init = (cwd = WORKTREE) => line({ type: 'system', subtype: 'init', cwd })
const text = (words: string, extra: object = {}) => line({ type: 'assistant', message: { content: [{ type: 'text', text: words }] }, ...extra })
const ended = (extra: object = {}) => line({ type: 'result', subtype: 'success', ...extra })

let calls = 0
function call(name: string, input: object, content: unknown, { failed = false, ...extra }: { failed?: boolean; [key: string]: unknown } = {}): string {
  const id = `toolu_${++calls}`
  return (
    line({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] }, ...extra }) +
    line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error: failed }] }, ...extra })
  )
}
const bash = (command: string, content: unknown, extra: object = {}) => call('Bash', { command }, content, extra)

function traces(files: Record<string, string>): string[] {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-compact-'))
  return Object.entries(files).map(([name, body]) => {
    fs.writeFileSync(path.join(folder, name), body)
    return path.join(folder, name)
  })
}
const compact = (...parts: string[]) => compactPr(traces({ 'implement-pr-1.jsonl': parts.join('') }), HOME)

test('a failed command shows its exit code and what followed it', async () => {
  assert.equal(await compact(bash('make demo-env', 'Exit code 1\nno demo database', { failed: true })), [
    '=== implement-pr-1.jsonl ===',
    '[1] Bash: make demo-env',
    '  -> [1] exit 1: no demo database',
  ].join('\n'))
})

test('a tool that failed without an exit code reads as an error, with its text', async () => {
  assert.match(await compact(call('Read', { file_path: '/x' }, 'File does not exist.', { failed: true })), /^ {2}-> \[1\] error: File does not exist\.$/m)
})

test('a successful read shows its size and never its text', async () => {
  const out = await compact(call('Read', { file_path: '/etc/hosts' }, 'PRIVATE_TEXT'))
  assert.match(out, /^\[1\] Read: \/etc\/hosts\n {2}-> \[1\] ok: \(12 chars\)$/m)
  assert.doesNotMatch(out, /PRIVATE_TEXT/)
})

test('a long result keeps its two ends and the error-looking line cut from its middle', async () => {
  const error = 'Error: listen EINVAL'
  const head = 'a'.repeat(250)
  const tail = 'z'.repeat(250)
  const middle = `${'b'.repeat(2000)}\n${error}\n${'c'.repeat(5000 - 500 - 2002 - error.length)}`
  assert.equal((head + middle + tail).length, 5000)
  assert.equal(await compact(bash('npm test', head + middle + tail)), [
    '=== implement-pr-1.jsonl ===',
    '[1] Bash: npm test',
    `  -> [1] ok: ${head}`,
    '[… 4500 chars cut; error-looking lines kept: …]',
    error,
    '[…]',
    tail,
  ].join('\n'))
})

test('a long result with no error in its middle just says how much was cut', async () => {
  assert.match(await compact(bash('ls', 'x'.repeat(1500))), /x{250}\n\[… 1000 chars cut …\]\nx{250}$/)
})

test('a long failure keeps 400 characters at each end', async () => {
  const out = await compact(bash('ls', `Exit code 2\n${'x'.repeat(1000)}`, { failed: true }))
  assert.match(out, /exit 2: x{400}\n\[… 200 chars cut …\]\nx{400}$/)
})

test('a long command is cut to 400 characters and long agent words to 300', async () => {
  const out = await compact(bash('c'.repeat(500), ''), text('w'.repeat(400)))
  assert.match(out, /^\[1\] Bash: c{400}\[… 100 chars cut …\]$/m)
  assert.match(out, /^agent: w{300}\[… 100 chars cut …\]$/m)
})

test('an image prints as a word, whichever tool returned it', async () => {
  const image = { type: 'image', source: { type: 'base64', data: 'BASE64DATA' } }
  const out = await compact(bash('shot', [{ type: 'text', text: 'saved' }, image]), call('Read', { file_path: '/a.png' }, [image]))
  assert.match(out, /-> \[1\] ok: saved\n\[image\]$/m)
  assert.match(out, /-> \[2\] ok: \[image\]$/m)
  assert.doesNotMatch(out, /BASE64DATA/)
})

test('a result that is mostly control characters prints as binary', async () => {
  assert.match(await compact(bash('cat x.bin', '\u0001\u0002\u0003\u0000abc')), /-> \[1\] ok: \[binary output, 7 chars\]$/)
})

test('coloured text is not taken for binary, and loses its colours', async () => {
  assert.match(await compact(bash('npm test', '\u001b[31mred\u001b[0m \u001b[32mgreen\u001b[0m')), /-> \[1\] ok: red green$/)
})

test('NULs and lone surrogates are removed, even one the clipping makes', async () => {
  const out = await compact(bash('cat', `${'a'.repeat(100)}\u0000b\ud800c`), text(`${'w'.repeat(299)}😀 more`))
  assert.match(out, /-> \[1\] ok: a{100}bc$/m)
  assert.match(out, /^agent: w{299}\[…/m)
  assert.ok(out.isWellFormed())
})

test('the second copy of a result is never read', async () => {
  assert.doesNotMatch(await compact(bash('ls', 'fine', { tool_use_result: { stdout: 'SECRET_MARKER' } })), /SECRET_MARKER/)
})

test("a subagent's calls are tagged and numbered in sequence", async () => {
  const sub = { parent_tool_use_id: 'toolu_parent' }
  assert.equal(await compact(bash('one', '1'), bash('two', '2', sub), text('looking', sub), bash('three', '3')), [
    '=== implement-pr-1.jsonl ===',
    '[1] Bash: one',
    '  -> [1] ok: 1',
    '  [2] (sub) Bash: two',
    '    -> [2] (sub) ok: 2',
    '  agent: looking',
    '[3] Bash: three',
    '  -> [3] ok: 3',
  ].join('\n'))
})

test('each attempt ends with its status and blockers', async () => {
  const out = await compact(ended({ structured_output: { status: 'blocked', blockers: ['needs owner: a key'] } }), ended({ structured_output: { status: 'done', blockers: [] } }))
  assert.deepEqual(out.split('\n').slice(1), [
    '=== attempt ended: status=blocked blockers=["needs owner: a key"] ===',
    '=== attempt ended: status=done blockers=[] ===',
  ])
})

test('a gate fix, which has no status of its own, shows how its run ended', async () => {
  assert.match(await compact(ended({ structured_output: { blockers: ['stuck'] } })), /^=== attempt ended: status=success blockers=\["stuck"\] ===$/m)
  assert.match(await compact(ended({ subtype: undefined })), /^=== attempt ended: status=unknown blockers=\[\] ===$/m)
})

test('a finished background task prints on a line of its own', async () => {
  const out = await compact(line({ type: 'system', subtype: 'task_notification', status: 'completed', summary: 'xcodebuild test' }))
  assert.match(out, /^\(background task completed: xcodebuild test\)$/m)
})

test('the worktree is shortened even though it sits under the home folder', async () => {
  const out = await compact(init(), bash(`cat ${WORKTREE}/a ${HOME}/b ${WORKTREE}0/c`, `${WORKTREE}/a: gone`))
  assert.match(out, /^\[1\] Bash: cat <wt>\/a ~\/b ~\/factory\/worktrees\/owner__app\/factory__001-first__pr-10\/c$/m)
  assert.match(out, /ok: <wt>\/a: gone$/m)
})

test('a trace that does not say where it ran only has the home folder shortened', async () => {
  assert.match(await compact(bash(`ls ${WORKTREE}`, '')), /^\[1\] Bash: ls ~\/factory\/worktrees\/owner__app\/factory__001-first__pr-1$/m)
  assert.match(await compact(init(''), bash('ls ab', '')), /^\[1\] Bash: ls ab$/m)
})

test('a line that is not JSON is skipped', async () => {
  assert.match(await compact('{"type":"assis\n', 'null\n', bash('ls', 'fine')), /^\[1\] Bash: ls$/m)
})

test('a run over the limit keeps its start and its end, cut at line ends', async () => {
  // Every line is 100 bytes with its newline, in characters of more than one byte, so bytes and characters differ.
  const words = (n: number) => `${String(n).padStart(6, '0')}${'é'.repeat(43)}`
  const count = 4000
  const out = await compact(...Array.from({ length: count }, (_, n) => text(words(n))))
  const header = '=== implement-pr-1.jsonl ===\n'
  const whole = Buffer.from(header + Array.from({ length: count }, (_, n) => `agent: ${words(n)}`).join('\n'))
  const [head, omitted, tail] = out.split(/\n(\[… \d+ KB of the run omitted …\])\n/)
  assert.equal(omitted, `[… ${Math.round((whole.length - Buffer.byteLength(head) - Buffer.byteLength(tail)) / 1024)} KB of the run omitted …]`)
  assert.ok(whole.subarray(0, HEAD_BYTES).toString().startsWith(`${head}\n`))
  assert.ok(whole.subarray(-TAIL_BYTES).toString().endsWith(`\n${tail}`))
  assert.ok(Buffer.byteLength(head) > HEAD_BYTES - 101 && Buffer.byteLength(tail) > TAIL_BYTES - 101)
})

test('steps print in the order given, and their calls are numbered across the whole PR', async () => {
  const files = traces({ 'implement-pr-1.jsonl': bash('one', '1'), 'gate-pr-1-round-1-fix.jsonl': bash('two', '2') })
  assert.deepEqual((await compactPr(files, HOME)).split('\n').filter((row) => /^(===|\[)/.test(row)), [
    '=== implement-pr-1.jsonl ===',
    '[1] Bash: one',
    '=== gate-pr-1-round-1-fix.jsonl ===',
    '[2] Bash: two',
  ])
})
