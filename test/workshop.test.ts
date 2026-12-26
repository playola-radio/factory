import { test } from 'node:test'
import assert from 'node:assert/strict'

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { REVIEW_BOTS } from '../lib/repoConfig.ts'
import { DEFAULT_ACTOR } from '../lib/settings.ts'
import { isTransient, realWorkshop, retryTransient } from '../lib/workshop.ts'

const withStderr = (stderr: string) => Object.assign(new Error('Command failed'), { stderr })

test('isTransient matches GitHub 5xx and network blips', () => {
  for (const msg of ['gh: HTTP 504', 'HTTP 502', 'HTTP 503', 'error: timed out', 'request timeout', 'could not resolve host', 'connection reset by peer', 'connection refused', 'You have exceeded a secondary rate limit', 'was submitted too quickly']) {
    assert.equal(isTransient(withStderr(msg)), true, msg)
  }
})

test('isTransient rejects non-transient failures', () => {
  for (const msg of ['gh: HTTP 404', 'gh: Not Found', 'authentication required', 'GraphQL: Could not resolve to a node']) {
    assert.equal(isTransient(withStderr(msg)), false, msg)
  }
})

test('retryTransient returns after a transient failure then success', () => {
  let calls = 0
  const result = retryTransient(() => {
    calls++
    if (calls < 2) throw withStderr('HTTP 504')
    return 'ok'
  }, { delayMs: () => 0 })
  assert.equal(result, 'ok')
  assert.equal(calls, 2)
})

test('retryTransient gives up after attempts and rethrows', () => {
  let calls = 0
  assert.throws(() => retryTransient(() => { calls++; throw withStderr('HTTP 504') }, { attempts: 3, delayMs: () => 0 }))
  assert.equal(calls, 3)
})

test('retryTransient does not retry a non-transient error', () => {
  let calls = 0
  assert.throws(() => retryTransient(() => { calls++; throw withStderr('HTTP 404') }, { delayMs: () => 0 }))
  assert.equal(calls, 1)
})

test("owner answers are read from the PR's worktree (ready, then done), then the base view", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-answers-'))
  const worktrees = path.join(tmp, 'worktrees')
  const worktree = path.join(worktrees, 'factory__001-first__pr-1')
  const config = { approver: 'owner', reviewBot: REVIEW_BOTS.greptile, skills: [], autoMerge: false, riskFactors: [] }
  const workshop = realWorkshop(tmp, 'owner/app', worktrees, path.join(tmp, 'run'), 'model', config, DEFAULT_ACTOR)
  const write = (root: string, folder: string, text: string) => {
    fs.mkdirSync(path.join(root, 'factory', folder, '001-first'), { recursive: true })
    fs.writeFileSync(path.join(root, 'factory', folder, '001-first', 'Answers.md'), text)
  }
  assert.equal(workshop.ownerAnswers('001-first', worktree), null)
  write(path.join(worktrees, 'base'), 'ready', 'base')
  assert.equal(workshop.ownerAnswers('001-first', worktree), 'base')
  assert.equal(workshop.ownerAnswers('001-first'), 'base')
  write(worktree, 'done', 'done')
  assert.equal(workshop.ownerAnswers('001-first', worktree), 'done')
  write(worktree, 'ready', 'ready')
  assert.equal(workshop.ownerAnswers('001-first', worktree), 'ready')
  assert.equal(workshop.ownerAnswers('001-first'), 'base')
})
