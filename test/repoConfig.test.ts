import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { readRepoConfig, REVIEW_BOTS } from '../lib/repoConfig.ts'

function checkout(config?: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-config-'))
  fs.mkdirSync(path.join(dir, 'factory'))
  if (config !== undefined) fs.writeFileSync(path.join(dir, 'factory', 'config.json'), config)
  return dir
}
const read = (config: unknown) => readRepoConfig(checkout(JSON.stringify(config)))
const DEFAULTS = { approver: 'briankeane', reviewBot: REVIEW_BOTS.greptile }

test('a repo with no config file is approved by briankeane and reviewed by Greptile', () => {
  assert.deepEqual(readRepoConfig(checkout()), DEFAULTS)
})

test('a config file holding only afterPush changes nothing', () => {
  assert.deepEqual(read({ afterPush: { command: 'make after-push' } }), DEFAULTS)
})

test('a repo can name its approver and have no review bot', () => {
  assert.deepEqual(read({ approver: 'someone', reviewBot: null }), { approver: 'someone', reviewBot: null })
})

test('a key left out takes its default', () => {
  assert.deepEqual(read({ approver: 'someone' }), { approver: 'someone', reviewBot: REVIEW_BOTS.greptile })
  assert.deepEqual(read({ reviewBot: null }), { approver: 'briankeane', reviewBot: null })
  assert.deepEqual(read({ reviewBot: 'greptile' }), DEFAULTS)
})

const ALLOWED = /Allowed keys: "approver" \(a GitHub login\), "reviewBot" \("greptile" or null\), "afterPush" \(ignored\)\./

for (const [what, config, names] of [
  ['an unknown key', '{ "aprover": "someone" }', /"aprover"/],
  ['a key that is only special to JavaScript', '{ "__proto__": { "approver": "someone" } }', /"__proto__"/],
  ['a review bot the factory does not know', '{ "reviewBot": "coderabbit" }', /reviewBot.*"coderabbit"/],
  ['a review bot named like a built-in property', '{ "reviewBot": "toString" }', /reviewBot.*"toString"/],
  ['an empty approver', '{ "approver": "" }', /approver.*""/],
  ['a blank approver', '{ "approver": " " }', /approver.*" "/],
  ['an approver that is null', '{ "approver": null }', /approver.*null/],
  ['a list of approvers', '{ "approver": ["someone"] }', /approver.*\["someone"\]/],
  ['a JSON array', '["someone"]', /\["someone"\]/],
  ['a bare null', 'null', /null/],
  ['a file that is not JSON', '{ approver }', /JSON/],
  ['an empty file', '', /JSON/],
] as const) {
  test(`${what} is refused with the allowed keys and values`, () => {
    assert.throws(() => readRepoConfig(checkout(config)), (error: Error) => {
      assert.match(error.message, /^factory\/config\.json: /)
      assert.match(error.message.replace(ALLOWED, ''), names)
      assert.match(error.message, ALLOWED)
      return true
    })
  })
}

test('a config file that is there but cannot be read is an error, not the defaults', () => {
  const dir = checkout()
  fs.symlinkSync('missing.json', path.join(dir, 'factory', 'config.json'))
  assert.throws(() => readRepoConfig(dir), /^Error: factory\/config\.json: /)
})

test("Greptile's score is read from its comment, and is null when the comment has none", () => {
  assert.equal(REVIEW_BOTS.greptile.score('<h3>Confidence Score: 3/5</h3>'), 3)
  assert.equal(REVIEW_BOTS.greptile.score('Looking at this now.'), null)
})

test("Greptile's login, checks and re-review comment are the ones it uses", () => {
  const { login, isItsCheck, reReviewComment } = REVIEW_BOTS.greptile
  assert.deepEqual([login, reReviewComment], ['greptile-apps', '@greptile review this'])
  assert.deepEqual(['Greptile Review', 'make test'].map(isItsCheck), [true, false])
})
