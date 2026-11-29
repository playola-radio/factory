import { test } from 'node:test'
import assert from 'node:assert/strict'

import { isTransient, retryTransient } from '../lib/workshop.ts'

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
