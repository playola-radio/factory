import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { runTracesDir, sharedTraceDirs, traceProgressAt } from '../lib/sync.ts'

function tmpHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'trace-progress-'))
}

function traces(home: string, repoPath: string, design: string): string {
  const dir = runTracesDir(home, repoPath, design)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

function writeAt(file: string, when: string): void {
  fs.writeFileSync(file, 'x')
  fs.utimesSync(file, new Date(when), new Date(when))
}

test('the trace progress time is the newest streamed trace write', () => {
  const dir = traces(tmpHome(), '/clones/playola', '005-classifier-model-grid')
  writeAt(path.join(dir, 'implement-pr-1.prompt.md'), '2026-12-12T15:23:00.000Z')
  writeAt(path.join(dir, 'gate-pr-1.jsonl'), '2026-12-12T15:40:00.000Z')
  writeAt(path.join(dir, 'implement-pr-1.jsonl'), '2026-12-12T16:32:00.000Z')
  assert.equal(traceProgressAt(dir), '2026-12-12T16:32:00.000Z')
})

test('the liveness heartbeat on the .alive sidecar is not taken for trace progress', () => {
  const dir = traces(tmpHome(), '/clones/playola', '005-classifier-model-grid')
  writeAt(path.join(dir, 'implement-pr-1.jsonl'), '2026-12-12T15:23:00.000Z')
  // The heartbeat keeps touching the sidecar long after the agent last wrote any real output.
  writeAt(path.join(dir, 'implement-pr-1.jsonl.alive'), '2026-12-12T16:50:00.000Z')
  assert.equal(traceProgressAt(dir), '2026-12-12T15:23:00.000Z')
})

test('there is no trace progress time when the run has no streamed traces', () => {
  const dir = traces(tmpHome(), '/clones/playola', '005-classifier-model-grid')
  writeAt(path.join(dir, 'implement-pr-1.prompt.md'), '2026-12-12T15:23:00.000Z')
  assert.equal(traceProgressAt(dir), null)
  assert.equal(traceProgressAt(path.join(dir, 'missing')), null)
})

test('two builds with the same clone basename and design share a trace directory', () => {
  const home = tmpHome()
  const upstream = runTracesDir(home, '/repos/upstream/app', '005-classifier-model-grid')
  const fork = runTracesDir(home, '/repos/fork/app', '005-classifier-model-grid')
  const other = runTracesDir(home, '/repos/upstream/app', '004-something-else')
  assert.equal(upstream, fork)
  assert.deepEqual(sharedTraceDirs([upstream, fork, other]), new Set([upstream]))
  assert.deepEqual(sharedTraceDirs([upstream, other]), new Set())
})
