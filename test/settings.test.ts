import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { DEFAULT_ACTOR, readSettings } from '../lib/settings.ts'

function home(settings?: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-settings-'))
  if (settings !== undefined) fs.writeFileSync(path.join(dir, 'settings.json'), settings)
  return dir
}
const BOT = { login: 'other-bot', name: 'Other Bot', email: 'bot@example.com' }
const MARGE = { login: 'marge-watson', name: 'Marge', email: '263082108+marge-watson@users.noreply.github.com' }

test('a machine with no settings file acts as marge-watson', () => {
  assert.deepEqual(DEFAULT_ACTOR, MARGE)
  assert.deepEqual(readSettings(home()), { githubActor: DEFAULT_ACTOR })
})

test('a settings file that names no account changes nothing', () => {
  assert.deepEqual(readSettings(home('{}')), { githubActor: DEFAULT_ACTOR })
})

test('a full githubActor is returned as written', () => {
  assert.deepEqual(readSettings(home(JSON.stringify({ githubActor: BOT }))), { githubActor: BOT })
})

const { email: _, ...NO_EMAIL } = BOT
for (const [what, settings, names] of [
  ['a missing email', { githubActor: NO_EMAIL }, /"githubActor\.email"/],
  ['an empty login', { githubActor: { ...BOT, login: '' } }, /"githubActor\.login".*""/],
  ['a blank name', { githubActor: { ...BOT, name: ' ' } }, /"githubActor\.name".*" "/],
  ['an email that is not a string', { githubActor: { ...BOT, email: 5 } }, /"githubActor\.email".*5/],
  ['an extra key in githubActor', { githubActor: { ...BOT, token: 'x' } }, /"githubActor\.token"/],
  ['an extra top-level key', { githubActor: BOT, model: 'opus' }, /"model"/],
  ['an extra top-level key without githubActor', { model: 'opus' }, /"model"/],
  ['a misspelled githubActor', { github_actor: BOT }, /"github_actor"/],
  ['a githubActor that is null', { githubActor: null }, /"githubActor".*null/],
  ['a githubActor that is a list', { githubActor: [] }, /"githubActor".*\[\]/],
  ['a JSON array', [], /\[\]/],
  ['a bare null', null, /null/],
] as const) {
  test(`${what} is refused by name`, () => {
    assert.throws(() => readSettings(home(JSON.stringify(settings))), (error: Error) => {
      assert.match(error.message, /^settings\.json: /)
      assert.match(error.message, names)
      return true
    })
  })
}

test('a settings file that is not JSON is refused', () => {
  assert.throws(() => readSettings(home('{ githubActor }')), /^Error: settings\.json: .*JSON/)
})

test('a settings file that is there but cannot be read is an error, not the default', () => {
  const dir = home()
  fs.symlinkSync('missing.json', path.join(dir, 'settings.json'))
  assert.throws(() => readSettings(dir), /^Error: settings\.json: /)
})
