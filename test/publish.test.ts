import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { publishWindow } from '../lib/metrics.ts'
import { alreadyPublished, publishReport } from '../lib/publish.ts'
import { derivedUuid, diskStore } from '../lib/store.ts'
import type { Store } from '../lib/store.ts'
import { repoIdOfClone } from '../lib/sync.ts'

const REPO = 'playola-radio/factory'
const WEEK = { since: '2026-12-21', until: '2026-12-27' }
const NOW = '2026-12-28T14:00:03.120Z'
const HEADLINE = '**2026-12-21 to 2026-12-27:** clean runs 3 of 9 (33%) · 8 PRs merged · top friction: none'
const TEXT = 'factory metrics: PRs first started 2026-12-21 to 2026-12-27 (UTC)\n\nTotals (n = 9 PRs)'

const LIST = ['issue', 'list', '-R', REPO, '--label', 'factory-weekly-metrics', '--state', 'open', '--json', 'number', '--limit', '1']
const LABEL = ['label', 'create', 'factory-weekly-metrics', '-R', REPO, '--color', '0E8A16', '--description', 'Weekly factory metrics report']
const CREATE = [
  'issue', 'create', '-R', REPO, '--title', 'Weekly run metrics', '--label', 'factory-weekly-metrics',
  '--body', "The factory comments last week's factory metrics report here every Monday. Run history: Marge.",
]
const comment = (number: number) => ['issue', 'comment', String(number), '-R', REPO, '--body-file', '-']

const newStore = () => diskStore(fs.mkdtempSync(path.join(os.tmpdir(), 'factory-publish-')))
const events = (store: Store) => store.eventLog().split('\n').filter(Boolean).map((line) => JSON.parse(line))

// A `gh` that answers by its first two words, and fails when the answer is an error.
function fakeGh(answers: Record<string, string | Error> = {}) {
  const calls: { args: string[]; input?: string }[] = []
  const gh = (args: string[], input?: string) => {
    calls.push({ args, input })
    const command = args.slice(0, 2).join(' ')
    const answer = answers[command] ?? { 'issue list': '[]\n', 'issue create': `https://github.com/${REPO}/issues/61\n` }[command] ?? ''
    if (answer instanceof Error) throw answer
    return answer
  }
  return { gh, calls }
}

const publish = (store: Store, gh: ReturnType<typeof fakeGh>['gh'], text = TEXT) => publishReport({ store, repo: REPO, window: WEEK, text, headline: HEADLINE, gh, now: NOW })

test('the first report creates the label and the issue, comments on it, then records the report', () => {
  const store = newStore()
  const { gh, calls } = fakeGh()
  assert.equal(publish(store, gh), 'published')
  assert.deepEqual(calls.map(({ args }) => args), [LIST, LABEL, CREATE, comment(61)])
  assert.equal(calls[3].input, `${HEADLINE}\n\n<details><summary>Full report</summary>\n\n\`\`\`text\n${TEXT}\n\`\`\`\n\n</details>\n`)
  const [{ id, ...event }, ...others] = events(store)
  assert.deepEqual(others, [])
  assert.deepEqual(event, { runId: derivedUuid('metrics report\n2026-12-21\n2026-12-27'), repo: REPO, design: 'weekly-metrics', at: NOW, type: 'metrics report', artifactId: id })
  assert.deepEqual(store.artifact(id), { ...WEEK, text: TEXT })
})

test('with the issue already open, a report only comments on it', () => {
  const { gh, calls } = fakeGh({ 'issue list': '[{"number":12}]\n' })
  assert.equal(publish(newStore(), gh), 'published')
  assert.deepEqual(calls.map(({ args }) => args), [LIST, comment(12)])
})

test('a label that already exists is fine, but any other label failure is not', () => {
  const failed = (stderr: string) => Object.assign(new Error('Command failed: gh label create'), { stderr })
  const exists = fakeGh({ 'label create': failed('label with name "factory-weekly-metrics" already exists; use `--force` to update its color and description\n') })
  assert.equal(publish(newStore(), exists.gh), 'published')
  assert.deepEqual(exists.calls.map(({ args }) => args), [LIST, LABEL, CREATE, comment(61)])

  const store = newStore()
  const refused = fakeGh({ 'label create': failed('HTTP 403: Resource not accessible\n') })
  assert.throws(() => publish(store, refused.gh), /Command failed/)
  assert.deepEqual(events(store), [])
})

test('a week already published is not published again, but the next one is', () => {
  const store = newStore()
  assert.equal(alreadyPublished(store, WEEK), false)
  publish(store, fakeGh().gh)
  assert.equal(alreadyPublished(store, WEEK), true)
  const { gh, calls } = fakeGh()
  assert.equal(publish(store, gh), 'already published')
  assert.deepEqual(calls, [])
  assert.equal(events(store).length, 1)
  assert.equal(alreadyPublished(store, { since: '2026-12-28', until: '2027-01-03' }), false)
})

test('a comment that fails records nothing, so the next run tries again', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-publish-'))
  const store = diskStore(home)
  const refused = new Error('HTTP 502')
  assert.throws(() => publish(store, fakeGh({ 'issue comment': refused }).gh), refused)
  assert.deepEqual(events(store), [])
  assert.deepEqual(fs.readdirSync(path.join(home, 'artifacts')), [])
  assert.equal(publish(store, fakeGh().gh), 'published')
})

test('a report that cannot be saved posts and records nothing, so the next run tries again', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-publish-'))
  const store = diskStore(home)
  fs.writeFileSync(path.join(home, 'artifacts'), 'not a directory')
  const { gh, calls } = fakeGh()
  assert.throws(() => publish(store, gh), /EEXIST|ENOTDIR/)
  assert.deepEqual(calls, [])
  assert.deepEqual(events(store), [])
  fs.rmSync(path.join(home, 'artifacts'))
  assert.equal(publish(store, gh), 'published')
  assert.deepEqual(store.artifact(events(store)[0].artifactId), { ...WEEK, text: TEXT })
})

test('a report too long for a GitHub comment is cut there at a line end, and kept whole for the report server', () => {
  const store = newStore()
  const { gh, calls } = fakeGh()
  const line = '  owner/app 001-first PR 1: gate stopped at round limit'
  const text = Array(2_000).fill(line).join('\n')
  assert.equal(publish(store, gh, text), 'published')
  const body = calls.at(-1)!.input!
  assert.ok(body.length <= 65_536, `${body.length} characters`)
  assert.ok(body.startsWith(HEADLINE))
  assert.ok(body.endsWith(`${line}\n\n…cut to fit GitHub. For the rest, run: factory metrics --since 2026-12-21 --until 2026-12-27\n\`\`\`\n\n</details>\n`))
  assert.deepEqual(store.artifact(events(store)[0].artifactId), { ...WEEK, text })
})

// Runs the real command against a home of its own, with a fake `gh` that keeps every call and hands out a stub token.
function machine(commentFails = false) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-publish-home-'))
  const bin = path.join(home, 'bin')
  const log = path.join(home, 'gh.log')
  const body = path.join(home, 'comment.md')
  fs.mkdirSync(bin)
  fs.writeFileSync(path.join(bin, 'gh'), [
    '#!/bin/sh',
    `printf '%s\\n' "$*" >> '${log}'`,
    'if [ "$1 $2" = "auth token" ]; then echo stub-token; exit 0; fi',
    '[ "$GH_TOKEN" = stub-token ] || { echo "wrong token" >&2; exit 1; }',
    'case "$1 $2" in',
    "  'issue list') echo '[]' ;;",
    `  'issue create') echo 'https://github.com/${REPO}/issues/61' ;;`,
    `  'issue comment') ${commentFails ? "printf 'trying\\nHTTP 502: Bad Gateway\\n' >&2; exit 1" : `cat > '${body}'`} ;;`,
    'esac',
    '',
  ].join('\n'), { mode: 0o755 })
  const env = { ...process.env, FACTORY_HOME: home, XDG_STATE_HOME: path.join(home, 'state'), PATH: `${bin}${path.delimiter}${process.env.PATH}` }
  const factory = path.resolve(import.meta.dirname, '..', 'bin', 'factory.ts')
  return {
    store: diskStore(home),
    run: (...args: string[]) => spawnSync(process.execPath, [factory, 'metrics', '--publish', ...args], { encoding: 'utf8', timeout: 30_000, env }),
    calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []),
    comment: () => fs.readFileSync(body, 'utf8'),
  }
}

test('factory metrics --publish posts last week once, as the bot', () => {
  const { store, run, calls, comment } = machine()
  const weeks = [publishWindow(new Date())]
  const first = run()
  weeks.push(publishWindow(new Date()))
  assert.equal(first.status, 0, first.stderr)
  assert.equal(first.stdout, 'published\n')
  assert.deepEqual(calls().map((call) => call.split(' ').slice(0, 2).join(' ')), ['auth token', 'issue list', 'label create', 'issue create', 'issue comment'])
  const [event, ...others] = events(store)
  assert.deepEqual(others, [])
  assert.deepEqual([event.type, event.repo], ['metrics report', repoIdOfClone(path.resolve(import.meta.dirname, '..'))])
  const { since, until, text } = store.artifact(event.id) as { since: string; until: string; text: string }
  assert.ok(weeks.some((week) => week.since === since && week.until === until), `${since} to ${until}`)
  assert.ok(comment().startsWith(`**${since} to ${until}:** clean runs 0 of 0 (—)`))
  assert.ok(comment().includes(text))

  // The same week by name, so a run that crosses midnight still asks for the one just published.
  const before = calls().length
  const second = run('--since', since, '--until', until)
  assert.equal(second.status, 0, second.stderr)
  assert.equal(second.stdout, 'already published\n')
  assert.equal(calls().length, before)
  assert.equal(events(store).length, 1)
})

test('factory metrics --publish exits 1 with the last line gh printed when it fails', () => {
  const { store, run } = machine(true)
  const { status, stdout, stderr } = run()
  assert.deepEqual([status, stdout, stderr], [1, '', 'HTTP 502: Bad Gateway\n'])
  assert.equal(store.eventLog(), '')
})
