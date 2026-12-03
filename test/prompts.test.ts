import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { renderPrompt } from '../lib/prompts.ts'

const PROMPTS_DIR = path.join(import.meta.dirname, '..', 'prompts')
const templates = fs
  .readdirSync(PROMPTS_DIR, { recursive: true, encoding: 'utf8' })
  .filter((file) => file.endsWith('.md') && file !== 'README.md')
  .map((file) => file.replace(/\.md$/, ''))

for (const name of templates) {
  test(`prompt ${name} is sent as written`, () => {
    const source = fs.readFileSync(path.join(PROMPTS_DIR, `${name}.md`), 'utf8')
    const keys = [...source.matchAll(/\{\{(\w+)\}\}/g)].map((match) => match[1])
    const rendered = renderPrompt(name, Object.fromEntries(keys.map((key) => [key, `<${key}>`])))

    assert.doesNotMatch(source, /(?<!\{)\{[a-z_]+\}(?!\})/, 'a placeholder needs double braces, {{like_this}}')
    assert.ok(!rendered.startsWith('---'), 'front matter would be sent to the agent as text')
    assert.ok(!rendered.includes('\n\n\n'))
  })
}

test('a part fills its placeholders and drops its trailing newline, so it fits inside a sentence', () => {
  assert.equal(renderPrompt('parts/merge-merged', { base: 'develop' }), 'The latest `develop` has been merged in cleanly.')
})
