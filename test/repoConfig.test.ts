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
const DEFAULTS = { approver: 'briankeane', reviewBot: REVIEW_BOTS.greptile, skills: [], autoMerge: true, riskFactors: [] }

test('a repo with no config file is approved by briankeane and reviewed by Greptile', () => {
  assert.deepEqual(readRepoConfig(checkout()), DEFAULTS)
})

test('a config file holding only afterPush changes nothing', () => {
  assert.deepEqual(read({ afterPush: { command: 'make after-push' } }), DEFAULTS)
})

test('a repo can name its approver and have no review bot', () => {
  assert.deepEqual(read({ approver: 'someone', reviewBot: null }), { ...DEFAULTS, approver: 'someone', reviewBot: null })
})

test('a key left out takes its default', () => {
  assert.deepEqual(read({ approver: 'someone' }), { ...DEFAULTS, approver: 'someone' })
  assert.deepEqual(read({ reviewBot: null }), { ...DEFAULTS, reviewBot: null })
  assert.deepEqual(read({ reviewBot: 'greptile' }), DEFAULTS)
})

test('a repo can list the skills its Claude runs may use', () => {
  assert.deepEqual(read({ skills: ['pfw-testing', 'ux-evidence'] }), { ...DEFAULTS, skills: ['pfw-testing', 'ux-evidence'] })
})

const ALLOWED = /Allowed keys: "approver" \(a GitHub login\), "reviewBot" \("greptile" or null\), "skills" \(names of skills in ~\/\.claude\/skills\), "autoMerge" \(true or false\), "riskFactors" \(an array of \{ name, paths, note\? \}\), "afterPush" \(ignored\)\./

for (const [what, config, names] of [
  ['an unknown key', '{ "aprover": "someone" }', /"aprover"/],
  ['a key that is only special to JavaScript', '{ "__proto__": { "approver": "someone" } }', /"__proto__"/],
  ['a review bot the factory does not know', '{ "reviewBot": "coderabbit" }', /reviewBot.*"coderabbit"/],
  ['a review bot named like a built-in property', '{ "reviewBot": "toString" }', /reviewBot.*"toString"/],
  ['an empty approver', '{ "approver": "" }', /approver.*""/],
  ['a blank approver', '{ "approver": " " }', /approver.*" "/],
  ['an approver with a space after it', '{ "approver": "someone " }', /approver.*"someone "/],
  ['an approver that is null', '{ "approver": null }', /approver.*null/],
  ['skills that are not a list', '{ "skills": "pfw-testing" }', /skills.*"pfw-testing"/],
  ['a skill name that reaches outside the skills folder', '{ "skills": ["../hooks"] }', /skills.*"\.\.\/hooks"/],
  ['a skill name that is not a string', '{ "skills": [7] }', /skills.*7/],
  ['a JSON array', '["someone"]', /\["someone"\]/],
  ['a bare null', 'null', /null/],
  ['a file that is not JSON', '{ approver }', /JSON/],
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

test('a repo with no config file gets autoMerge on and no risk factors', () => {
  assert.deepEqual(readRepoConfig(checkout()), DEFAULTS)
})

test('autoMerge can be turned off', () => {
  assert.equal(read({ autoMerge: false }).autoMerge, false)
})

test('risk factors are parsed with an optional note', () => {
  const withNote = [{ name: 'scheduler', paths: ['app/scheduler/**'], note: 'n' }]
  assert.deepEqual(read({ riskFactors: withNote }).riskFactors, withNote)
  const noNote = [{ name: 'scheduler', paths: ['app/scheduler/**'] }]
  assert.deepEqual(read({ riskFactors: noNote }).riskFactors, noNote)
})

for (const [what, config] of [
  ['a non-boolean autoMerge', { autoMerge: 'yes' }],
  ['riskFactors that is not an array', { riskFactors: 'x' }],
  ['a risk factor with no name', { riskFactors: [{ paths: ['a'] }] }],
  ['a risk factor whose paths is not an array', { riskFactors: [{ name: 'x', paths: 'a' }] }],
  ['a risk factor with empty paths', { riskFactors: [{ name: 'x', paths: [] }] }],
  ['a risk factor with an empty path string', { riskFactors: [{ name: 'x', paths: [''] }] }],
  ['a risk factor whose note is not a string', { riskFactors: [{ name: 'x', paths: ['a'], note: 5 }] }],
  ['a risk factor with an unknown key', { riskFactors: [{ name: 'x', paths: ['a'], path: 'b' }] }],
  ['a risk factor with a whitespace-only name', { riskFactors: [{ name: '  ', paths: ['a'] }] }],
  ['a risk factor with a whitespace-only path', { riskFactors: [{ name: 'x', paths: ['   '] }] }],
  ['a risk factor path using brace alternation the matcher ignores', { riskFactors: [{ name: 'x', paths: ['src/**/*.{ts,js}'] }] }],
  ['a risk factor path using a character class the matcher ignores', { riskFactors: [{ name: 'x', paths: ['src/[a-z]*.ts'] }] }],
  ['a risk factor path with a leading slash', { riskFactors: [{ name: 'x', paths: ['/src/**'] }] }],
] as const) {
  test(`${what} is refused`, () => {
    assert.throws(() => read(config), /factory\/config\.json:/)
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
