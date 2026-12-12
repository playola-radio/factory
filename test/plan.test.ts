import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { readDesign } from '../lib/design.ts'
import { earlierReviews, finalizePlan, saveReviewFindings } from '../lib/finalize.ts'
import { checkPlan, parsePlan, renderPlan, tidyPlan } from '../lib/plan.ts'
import { designStatuses } from '../lib/readiness.ts'
import type { Finding } from '../lib/types.ts'

const HAND_WRITTEN = `# 001-example — Implementation plan

The design files beside this plan are the truth; this plan only says how to build them.

One PR does it all.

| PR | Title | Depends on | Hard |
|---|---|---|---|
| 1 | feature: do the thing | — | no |

## PR 1 — feature: do the thing

A user can do the thing.

**Changes**

- Add the thing to \`Thing.swift\`.

**Tests**

- The thing works.

**Screenshots it must match**

- \`screenshots/a--default.png\`

**"Done when" items it delivers**

- 1. first outcome
`

function repoWithPlan(planText: string | null) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-finalize-'))
  const dir = path.join(repo, 'factory', 'ready', '001-example')
  fs.mkdirSync(path.join(dir, 'screenshots'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'screenshots', 'a--default.png'), 'png')
  fs.writeFileSync(path.join(dir, 'Design.md'), '![a](screenshots/a--default.png)\n\n## Done when\n\n- [ ] first outcome\n')
  if (planText !== null) fs.writeFileSync(path.join(dir, 'ImplementationPlan.md'), planText)
  let reviews = 0
  const finalize = (findings: Finding[] = [], duringReview = () => {}, earlierRounds = 0) =>
    finalizePlan(
      repo,
      readDesign(repo, '001'),
      async () => {
        reviews++
        duringReview()
        return { findings }
      },
      earlierRounds,
    )
  return { repo, dir, finalize, reviews: () => reviews, buildable: () => designStatuses(repo)[0].buildable }
}
const finding = (severity: Finding['severity']): Finding => ({ severity, where: 'PR 1', problem: 'p', fix: 'f' })

test('a hand-written plan in the agreed layout reads as its PRs', () => {
  assert.deepEqual(parsePlan(HAND_WRITTEN), {
    summary: 'One PR does it all.',
    prs: [{ number: 1, title: 'feature: do the thing', goal: 'A user can do the thing.', changes: ['Add the thing to `Thing.swift`.'], tests: ['The thing works.'], dependsOn: [], screenshots: ['a--default.png'], doneWhen: [1], hard: false }],
  })
})

test('checkPlan accepts a design with no screenshots when no PR lists any', () => {
  const pr = parsePlan(HAND_WRITTEN).prs[0]
  const design = { name: 'd', dir: 'd', files: [], screenshots: [], doneWhen: ['one'] }
  assert.deepEqual(checkPlan({ prs: [{ ...pr, screenshots: [] }] }, design), [])
})

test('checkPlan reports unassigned, doubled and unknown items', () => {
  const pr = parsePlan(HAND_WRITTEN).prs[0]
  const design = { name: 'd', dir: 'd', files: [], screenshots: ['a--default.png', 'b.png'], doneWhen: ['one'] }
  const problems = checkPlan({ prs: [{ ...pr, doneWhen: [1, 1, 2] }] }, design).join(' ')
  assert.match(problems, /item 1 is assigned to 2 PRs/)
  assert.match(problems, /item 2 is not in the design/)
  assert.match(problems, /Screenshot b.png is assigned to 0 PRs/)
})

test('a plan that passes review is finished and the design becomes buildable', async () => {
  const { finalize, buildable } = repoWithPlan(HAND_WRITTEN)
  assert.deepEqual(await finalize([finding('P3')]), { state: 'finished', remainingFindings: [finding('P3')] })
  assert.equal(buildable(), true)
})

test('a blocking finding leaves the design not buildable', async () => {
  const { finalize, buildable } = repoWithPlan(HAND_WRITTEN)
  assert.equal((await finalize([finding('P2')])).state, 'review found problems')
  assert.equal(buildable(), false)
})

test('after two earlier rounds a P2 no longer blocks; it is left for the owner', async () => {
  const { finalize, buildable } = repoWithPlan(HAND_WRITTEN)
  assert.deepEqual(await finalize([finding('P2')], undefined, 2), {
    state: 'finished',
    remainingFindings: [finding('P2')],
  })
  assert.equal(buildable(), true)
})

test('after two earlier rounds a P1 still blocks', async () => {
  const { finalize, buildable } = repoWithPlan(HAND_WRITTEN)
  assert.equal((await finalize([finding('P1')], undefined, 2)).state, 'review found problems')
  assert.equal(buildable(), false)
})

test('after one earlier round a P2 still blocks', async () => {
  const { finalize } = repoWithPlan(HAND_WRITTEN)
  assert.equal((await finalize([finding('P2')], undefined, 1)).state, 'review found problems')
})

test('earlier reviews are the findings saved by this design\'s finished reviews, oldest first', () => {
  const runs = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-runs-'))
  saveReviewFindings(path.join(runs, 'app-001-example-20261102T000000'), [finding('P2')])
  saveReviewFindings(path.join(runs, 'app-001-example-20261101T000000'), [finding('P1')])
  saveReviewFindings(path.join(runs, 'app-001-example-build'), [finding('P3')])
  saveReviewFindings(path.join(runs, 'app-002-other-20261101T000000'), [finding('P3')])
  saveReviewFindings(path.join(runs, 'other-001-example-20261101T000000'), [finding('P3')])
  const interrupted = path.join(runs, 'app-001-example-20261103T000000', 'traces')
  fs.mkdirSync(interrupted, { recursive: true })
  fs.writeFileSync(path.join(interrupted, 'review.last-message.json'), '{"find')
  assert.deepEqual(earlierReviews(runs, 'app', '001-example'), [[finding('P1')], [finding('P2')]])
})

test('earlier reviews are empty when no run has happened yet', () => {
  assert.deepEqual(earlierReviews(path.join(os.tmpdir(), 'factory-no-runs-here'), 'app', '001-example'), [])
})

test('a missing plan is reported without paying for a review', async () => {
  const { finalize, reviews } = repoWithPlan(null)
  assert.equal((await finalize()).state, 'plan needs fixing')
  assert.equal(reviews(), 0)
})

test('a plan that leaves a checklist item out is reported without paying for a review', async () => {
  const { finalize, reviews } = repoWithPlan(HAND_WRITTEN.replace('- 1. first outcome', '- none'))
  assert.deepEqual(await finalize(), { state: 'plan needs fixing', problems: ['"Done when" item 1 is assigned to 0 PRs; it must be assigned to exactly one.'] })
  assert.equal(reviews(), 0)
})

test('a plan in the wrong layout is reported without paying for a review', async () => {
  const { finalize, reviews } = repoWithPlan(HAND_WRITTEN.replace('**Tests**', '### Tests'))
  const report = await finalize()
  assert.match(JSON.stringify(report), /PR 1 has no \*\*Tests\*\* list/)
  assert.equal(reviews(), 0)
})

test('a design edited during the review is not marked finished', async () => {
  const { dir, finalize, buildable } = repoWithPlan(HAND_WRITTEN)
  await assert.rejects(finalize([], () => fs.appendFileSync(path.join(dir, 'Design.md'), '\nlate change\n')), /changed while it was being reviewed/)
  assert.equal(buildable(), false)
})

test('a design file added during the review is not marked finished', async () => {
  const { dir, finalize, buildable } = repoWithPlan(HAND_WRITTEN)
  await assert.rejects(finalize([], () => fs.writeFileSync(path.join(dir, 'ApiContract.md'), '# API\n')), /changed while it was being reviewed/)
  assert.equal(buildable(), false)
})

test('finalizing again after a finished plan was edited reviews the edited plan', async () => {
  const { dir, finalize, reviews, buildable } = repoWithPlan(HAND_WRITTEN)
  await finalize()
  const file = path.join(dir, 'ImplementationPlan.md')
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('The thing works.', 'The thing works twice.'))
  assert.equal(buildable(), false)
  await finalize()
  assert.equal(reviews(), 2)
  assert.equal(buildable(), true)
})

const NESTED = HAND_WRITTEN.replace(
  '- Add the thing to `Thing.swift`.',
  '- Add `AiTaskPrompts.tsx`, plus components:\n  - `LiveNowStrip`, with a History button.\n    - Hidden when nothing is live.\n  - `PromptGrid`: desktop table.\n- Add the thing to `Thing.swift`.',
).replace('- The thing works.', '- The thing works\n  on every station.')
const EXAMPLE_DESIGN = { name: '001-example', dir: 'factory/ready/001-example', files: ['Design.md'], screenshots: ['a--default.png'], doneWhen: ['first outcome'] }
const finished = (text: string) => renderPlan(tidyPlan(parsePlan(text)), EXAMPLE_DESIGN)

test('a nested bullet list in Changes survives finishing unchanged', () => {
  assert.deepEqual(parsePlan(NESTED).prs[0].changes, [
    'Add `AiTaskPrompts.tsx`, plus components:\n  - `LiveNowStrip`, with a History button.\n    - Hidden when nothing is live.\n  - `PromptGrid`: desktop table.',
    'Add the thing to `Thing.swift`.',
  ])
  assert.equal(finished(NESTED), NESTED)
})

test('an indented continuation line stays attached to its item', () => {
  assert.deepEqual(parsePlan(NESTED).prs[0].tests, ['The thing works\n  on every station.'])
})

test('finalizing a finished nested plan again gives the same file', async () => {
  const { dir, finalize } = repoWithPlan(NESTED)
  const file = path.join(dir, 'ImplementationPlan.md')
  await finalize()
  const first = fs.readFileSync(file, 'utf8')
  await finalize()
  assert.equal(fs.readFileSync(file, 'utf8'), first)
  assert.ok(first.startsWith(NESTED))
})

test('a plan flattened by the old finalize still reads, and is left as it is', () => {
  const legacy = HAND_WRITTEN.replace('- Add the thing to `Thing.swift`.', '- Add the thing, plus:\n- - `LiveNowStrip`.')
  assert.deepEqual(parsePlan(legacy).prs[0].changes, ['Add the thing, plus:', '- `LiveNowStrip`.'])
  assert.equal(finished(legacy), legacy)
})

test('a one-line item with stray whitespace is still tidied to one line', () => {
  const messy = HAND_WRITTEN.replace('- Add the thing to `Thing.swift`.', '- Add  the\tthing to `Thing.swift`.   ')
  assert.deepEqual(tidyPlan(parsePlan(messy)).prs[0].changes, ['Add the thing to `Thing.swift`.'])
})

test('trailing spaces on a sub-bullet are dropped so the finished plan reads back the same', () => {
  const trailing = NESTED.replace('desktop table.', 'desktop table.   ')
  assert.equal(finished(trailing), NESTED)
})

test('an item hard-wrapped without indentation is tidied to one line', () => {
  const wrapped = HAND_WRITTEN.replace('- Add the thing to `Thing.swift`.', '- Add the thing\nto `Thing.swift`.\n  - Keep it small.')
  assert.deepEqual(tidyPlan(parsePlan(wrapped)).prs[0].changes, ['Add the thing to `Thing.swift`.\n  - Keep it small.'])
})

test('an item with extra spaces after its dash is still tidied to one line', () => {
  const spaced = HAND_WRITTEN.replace('- Add the thing to `Thing.swift`.', '-  Add  the thing.\n  - Keep it small.')
  assert.deepEqual(tidyPlan(parsePlan(spaced)).prs[0].changes, ['Add the thing.\n  - Keep it small.'])
})

test('a Changes list that does not start with a "- " item is reported', () => {
  const headless = HAND_WRITTEN.replace('- Add the thing to `Thing.swift`.', '*Server*\n- Add the thing to `Thing.swift`.')
  assert.throws(() => parsePlan(headless), /PR 1's \*\*Changes\*\* list must start with a "- " item/)
})
