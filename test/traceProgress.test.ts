import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { traceProgressAt } from '../lib/sync.ts'

function tmpHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'trace-progress-'))
}

function tracesDir(home: string, repoPath: string, design: string): string {
  const dir = path.join(home, 'runs', `${path.basename(repoPath)}-${design}-build`, 'traces')
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

test('the trace progress time is the newest write across the run\'s traces', () => {
  const home = tmpHome()
  const dir = tracesDir(home, '/clones/playola', '005-classifier-model-grid')
  fs.writeFileSync(path.join(dir, 'implement-pr-1.prompt.md'), 'x')
  fs.utimesSync(path.join(dir, 'implement-pr-1.prompt.md'), new Date('2026-12-12T15:23:00.000Z'), new Date('2026-12-12T15:23:00.000Z'))
  fs.writeFileSync(path.join(dir, 'implement-pr-1.jsonl'), 'y')
  fs.utimesSync(path.join(dir, 'implement-pr-1.jsonl'), new Date('2026-12-12T16:32:00.000Z'), new Date('2026-12-12T16:32:00.000Z'))
  assert.equal(traceProgressAt(home, '/clones/playola', '005-classifier-model-grid'), '2026-12-12T16:32:00.000Z')
})

test('there is no trace progress time when the run has no traces', () => {
  const home = tmpHome()
  assert.equal(traceProgressAt(home, '/clones/playola', '005-classifier-model-grid'), null)
})
