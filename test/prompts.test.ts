import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { renderPrompt } from '../lib/prompts.ts'

const PROMPTS_DIR = path.join(import.meta.dirname, '..', 'prompts')
const templates = fs
  .readdirSync(PROMPTS_DIR, { recursive: true, encoding: 'utf8' })
  .filter((file) => file.endsWith('.md') && file !== 'README.md' && !file.startsWith('.'))

for (const file of templates) {
  test(`prompt ${file} is sent as written`, () => {
    const source = fs.readFileSync(path.join(PROMPTS_DIR, file), 'utf8')

    assert.doesNotMatch(source.replace(/\{\{\w+\}\}/g, ''), /\{\{\w|\w\}\}|\{\w+\}/, 'a placeholder needs two braces on each side, {{like_this}}')
    assert.ok(!source.trimStart().startsWith('---'), 'front matter would be sent to the agent as text')
  })
}

test('a part fills its placeholders and drops its trailing newline, so it fits inside a sentence', () => {
  assert.equal(renderPrompt('parts/merge-merged', { base: 'develop' }), 'The latest `develop` has been merged in cleanly.')
})
