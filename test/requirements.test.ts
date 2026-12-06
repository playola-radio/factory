import assert from 'node:assert/strict'
import test from 'node:test'

import { evaluate, lostAccessCheck, requirements, type RepoFacts } from '../lib/requirements.ts'

const QA = '# Repo\n\n## QA\n\nRun the tests with make test and lint with make lint. Record proof as a screenshot.\n'
const BOT = 'marge-watson'

function facts(overrides: Partial<RepoFacts> = {}): RepoFacts {
  return {
    repo: 'o/n',
    base: 'main',
    sha: 'a'.repeat(40),
    canPush: true,
    agentFiles: [{ name: 'CLAUDE.md', text: QA }, { name: 'AGENTS.md', text: 'Agents.\n' }],
    hasDemo: true,
    hasCanvas: true,
    greptile: true,
    ...overrides,
  }
}

function check(id: string, overrides: Partial<RepoFacts> = {}, context: 'watched' | 'add' = 'watched') {
  return evaluate(facts(overrides), BOT, context).checks.find((c) => c.requirementId === id)!
}

test('the list has six requirements in order, with the bot named in the push description', () => {
  const list = requirements(BOT)
  assert.deepEqual(list.map((r) => r.id), ['marge_watson_push', 'greptile', 'agent_instructions', 'qa_section', 'demo_environment', 'design_canvas'])
  assert.equal(list[0].description, 'marge-watson can push branches and open pull requests.')
})

test('a very long bot login still gives a description within the limit', () => {
  assert.ok(requirements('x'.repeat(300))[0].description.length <= 300)
})

test('a repo that meets everything gets six passes and no fix prompt', () => {
  const result = evaluate(facts(), BOT, 'watched')
  assert.equal(result.checks.length, 6)
  for (const c of result.checks) assert.deepEqual([c.status, c.detail, c.step], ['pass', null, null])
  assert.equal(result.fixPrompt, null)
})

test('read-only access fails the push check with a step to the collaborator settings', () => {
  const watched = check('marge_watson_push', { canPush: false })
  assert.equal(watched.status, 'fail')
  assert.equal(watched.detail, 'marge-watson has read access only.')
  assert.deepEqual({ ...watched.step, text: undefined }, { title: 'Give marge-watson write access', text: undefined, linkLabel: 'Open collaborator settings', url: 'https://github.com/o/n/settings/access' })
  assert.ok(watched.step!.text.endsWith('Then wait for the next check.'))
  assert.ok(check('marge_watson_push', { canPush: false }, 'add').step!.text.endsWith('Then check again.'))
  assert.equal(evaluate(facts({ canPush: false }), BOT, 'watched').fixPrompt, null)
})

test('Greptile not installed fails with the wording for the context', () => {
  const watched = check('greptile', { greptile: false })
  assert.equal(watched.detail, "Greptile hasn't reviewed a pull request here yet.")
  assert.equal(check('greptile', { greptile: false }, 'add').detail, "You didn't tick “Greptile is installed”, and Greptile hasn't reviewed a pull request here yet.")
  assert.equal(watched.step!.url, 'https://app.greptile.com/repositories')
  assert.equal(watched.step!.linkLabel, 'Open Greptile')
  assert.equal(watched.step!.title, 'Install Greptile on this repo')
  assert.equal(watched.step!.text, 'In Greptile → Repositories, add o/n. Then it passes once Greptile reviews a pull request here.')
  assert.equal(check('greptile', { greptile: false }, 'add').step!.text, 'In Greptile → Repositories, add o/n. Then check again and tick “Greptile is installed”.')
})

test('without agent files, the instructions and QA checks fail without a step', () => {
  const a = check('agent_instructions', { agentFiles: [] })
  const q = check('qa_section', { agentFiles: [] })
  assert.equal(a.detail, 'No CLAUDE.md or AGENTS.md at the root of main.')
  assert.equal(q.detail, 'No CLAUDE.md or AGENTS.md on main, so no “## QA” section.')
  assert.equal(a.step, null)
  assert.equal(q.step, null)
})

test('QA passes from AGENTS.md alone', () => {
  assert.equal(check('qa_section', { agentFiles: [{ name: 'AGENTS.md', text: QA }] }).status, 'pass')
})

test('QA fails without the heading, naming CLAUDE.md', () => {
  const c = check('qa_section', { agentFiles: [{ name: 'CLAUDE.md', text: '# Repo\n\nrun tests\n' }, { name: 'AGENTS.md', text: 'x' }] })
  assert.equal(c.detail, 'CLAUDE.md on main has no “## QA” section.')
})

test('QA names what its section leaves out', () => {
  const c = check('qa_section', { agentFiles: [{ name: 'CLAUDE.md', text: '## QA\n\nRun the tests.\n' }] })
  assert.equal(c.status, 'fail')
  assert.match(c.detail!, /lint/)
  assert.match(c.detail!, /proof/)
  assert.doesNotMatch(c.detail!, /tests/)
})

test('QA words after a later heading, or under a ### QA heading, do not count', () => {
  const later = '## QA\n\nRun the tests.\n\n## Other\n\nlint and proof\n'
  assert.equal(check('qa_section', { agentFiles: [{ name: 'CLAUDE.md', text: later }] }).status, 'fail')
  const deeper = '### QA\n\ntests, lint, proof\n'
  assert.equal(check('qa_section', { agentFiles: [{ name: 'CLAUDE.md', text: deeper }] }).detail, 'CLAUDE.md on main has no “## QA” section.')
})

test('a missing demo or canvas fails with its detail', () => {
  assert.equal(check('demo_environment', { hasDemo: false }).detail, 'No factory/DEMO.md on main.')
  assert.equal(check('design_canvas', { hasCanvas: false }).detail, 'No design/*.pen canvas on main.')
})

test('the fix prompt asks for what is missing in the repo and says nothing of GitHub requirements', () => {
  const prompt = evaluate(facts({ hasDemo: false, hasCanvas: false, canPush: false, greptile: false }), BOT, 'watched').fixPrompt!
  assert.ok(prompt.startsWith('You are working in o/n, on a new branch cut from origin/main.'))
  assert.match(prompt, /^1\. .*$/m)
  assert.match(prompt, /^2\. .*$/m)
  assert.match(prompt, /factory\/DEMO\.md/)
  assert.match(prompt, /design\/<name>\.pen/)
  assert.doesNotMatch(prompt, /## QA/)
  assert.doesNotMatch(prompt, /marge-watson|Greptile/)
})

test('the fix prompt names AGENTS.md only when it is the only agent file', () => {
  const only = evaluate(facts({ agentFiles: [{ name: 'AGENTS.md', text: 'x' }] }), BOT, 'watched').fixPrompt!
  assert.match(only, /`AGENTS\.md`/)
  assert.doesNotMatch(only, /CLAUDE\.md/)
  const none = evaluate(facts({ agentFiles: [] }), BOT, 'watched').fixPrompt!
  assert.match(none, /Create `CLAUDE\.md`/)
})

test('a long base name keeps every detail and step within its limit', () => {
  const result = evaluate(facts({ base: 'b'.repeat(255), repo: `${'o'.repeat(39)}/${'n'.repeat(100)}`, canPush: false, greptile: false, agentFiles: [], hasDemo: false, hasCanvas: false }), 'x'.repeat(300), 'add')
  for (const c of result.checks) {
    assert.ok((c.detail ?? '').length <= 300)
    assert.ok((c.step?.text ?? '').length <= 400)
  }
  assert.ok(result.fixPrompt!.length <= 16384)
})

test('lostAccessCheck fails the push check with the same step the watched push check gives', () => {
  const lost = lostAccessCheck('o/n', BOT)
  assert.equal(lost.requirementId, 'marge_watson_push')
  assert.equal(lost.status, 'fail')
  assert.equal(lost.detail, "marge-watson can't see this repo.")
  assert.deepEqual(lost.step, check('marge_watson_push', { canPush: false }).step)
})

test('a comment line inside a fenced block does not end the QA section', () => {
  const text = '## QA\n\n```bash\n# Run unit tests\nmake test\nmake lint\n# Record proof\nmake proof\n```\n'
  assert.equal(check('qa_section', { agentFiles: [{ name: 'CLAUDE.md', text }] }).status, 'pass')
})

test('a heading after the fence closes still ends the QA section', () => {
  const text = '## QA\n\n```\nmake test\n```\n\n## Other\n\nlint and proof\n'
  assert.equal(check('qa_section', { agentFiles: [{ name: 'CLAUDE.md', text }] }).status, 'fail')
})

test('a ## QA heading inside a fenced block is ignored, while a real ## QA section after it still counts', () => {
  const exampleOnly = '# Repo\n\n```markdown\n## QA\n\ntests, lint, proof\n```\n'
  assert.equal(check('qa_section', { agentFiles: [{ name: 'CLAUDE.md', text: exampleOnly }] }).detail, 'CLAUDE.md on main has no “## QA” section.')
  const exampleThenReal = `${exampleOnly}\n## QA\n\nRun tests, lint, and record proof.\n`
  assert.equal(check('qa_section', { agentFiles: [{ name: 'CLAUDE.md', text: exampleThenReal }] }).status, 'pass')
})

test('a shorter inner fence does not close a longer outer fence around an example ## QA heading', () => {
  const nestedBackticks = '# Repo\n\n````markdown\n```bash\n```\n## QA\n\ntests, lint, proof\n````\n'
  assert.equal(check('qa_section', { agentFiles: [{ name: 'CLAUDE.md', text: nestedBackticks }] }).detail, 'CLAUDE.md on main has no “## QA” section.')
  const nestedTildes = '# Repo\n\n~~~markdown\n```bash\n## QA\n\ntests, lint, proof\n```\n~~~\n\n## QA\n\nRun tests, lint, and record proof.\n'
  assert.equal(check('qa_section', { agentFiles: [{ name: 'CLAUDE.md', text: nestedTildes }] }).status, 'pass')
})
