import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { readSignatures } from '../lib/signatures.ts'

const GOOD = { id: 'tool-missing', pattern: 'tool not found', fixLocation: 'host', fix: 'Install the tool.' }

function fileOf(...entries: unknown[]): string {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'factory-signatures-')), 'known-signatures.json')
  fs.writeFileSync(file, JSON.stringify(entries))
  return file
}

test("the factory's own known signatures load", () => {
  const signatures = readSignatures(path.join(import.meta.dirname, '..', 'known-signatures.json'))
  assert.equal(signatures.length, 8)
  assert.ok(signatures[0].pattern.test('zsh: no matches found: --include=*.ts'))
})

test('an entry whose pattern is not a regular expression is named', () => {
  assert.throws(() => readSignatures(fileOf(GOOD, { ...GOOD, id: 'bad-pattern', pattern: '(' })), /^Error: known-signatures\.json entry 1 \(bad-pattern\): .*Invalid regular expression/)
})

test('an entry with an unknown fix location is named', () => {
  assert.throws(() => readSignatures(fileOf({ ...GOOD, fixLocation: 'cloud' })), /^Error: known-signatures\.json entry 0 \(tool-missing\): fixLocation .*"cloud"/)
})

test('two entries with the same id are refused', () => {
  assert.throws(() => readSignatures(fileOf(GOOD, GOOD)), /entry 1 \(tool-missing\): another entry has the same id/)
})

test('an entry with a key the file does not have is refused', () => {
  assert.throws(() => readSignatures(fileOf({ ...GOOD, severity: 'high' })), /entry 0 \(tool-missing\): unknown key "severity"/)
})

test('a malformed id, or a fix that is not one short line, is refused', () => {
  assert.throws(() => readSignatures(fileOf({ ...GOOD, id: 'Bad_Id' })), /entry 0 \(Bad_Id\): id must be/)
  for (const fix of ['Install it.\nThen restart.', 'x'.repeat(201), '']) {
    assert.throws(() => readSignatures(fileOf({ ...GOOD, fix })), /entry 0 \(tool-missing\): fix must be one line/)
  }
})

test('an entry that is not an object, or lacks a pattern, is refused', () => {
  assert.throws(() => readSignatures(fileOf('tool-missing')), /entry 0 \(no id\): it is not an object/)
  const { pattern: _, ...noPattern } = GOOD
  assert.throws(() => readSignatures(fileOf(noPattern)), /entry 0 \(tool-missing\): pattern must be a string/)
})
