import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { evidenceDir, evidenceNote, evidenceStampOf, publishEvidenceFiles } from '../lib/evidence.ts'
import type { EvidencePost } from '../lib/evidence.ts'

const COMMENT_URL = 'https://github.com/owner/app/pull/7#issuecomment-99'

function scratch(manifest?: unknown, files: string[] = []): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-evidence-'))
  fs.mkdirSync(path.join(dir, 'shots'))
  for (const file of files) fs.writeFileSync(path.join(dir, file), 'media')
  if (manifest !== undefined) fs.writeFileSync(path.join(dir, 'evidence.json'), typeof manifest === 'string' ? manifest : JSON.stringify(manifest))
  return dir
}

// Stands in for `gh pr comment --attach`, which rewrites each local reference to its hosted address: an image keeps
// its Markdown, and a video alone in its paragraph becomes the bare address so GitHub renders a player.
function fakeGitHub() {
  const posts: { body: string; attachments: string[] }[] = []
  const post: EvidencePost = (body, attachments) => {
    posts.push({ body, attachments })
    let n = 0
    const hosted = () => `https://github.com/user-attachments/assets/a${++n}`
    return { url: COMMENT_URL, body: body.replace(/!\[\]\(\.\/[^)]+\.mp4\)|\]\(\.\/[^)]+\)/g, (match) => (match.startsWith('!') ? hosted() : `](${hosted()})`)) }
  }
  return { posts, post }
}

const MANIFEST = {
  files: [
    { file: 'demo.mp4', kind: 'functional', caption: 'Saving a new show from start to finish' },
    { file: 'shots/empty.png', kind: 'visual', caption: 'The empty schedule' },
  ],
}

test('the canonical evidence folder is evidence/ inside the scratch folder', () => {
  assert.equal(evidenceDir('/scratch/pr-1'), path.join('/scratch/pr-1', 'evidence'))
})

test('with no evidence folder at all nothing is posted', () => {
  const github = fakeGitHub()
  assert.equal(publishEvidenceFiles(path.join(os.tmpdir(), 'factory-evidence-missing', 'evidence'), github.post), null)
  assert.equal(github.posts.length, 0)
})

test('a manifest that lists no files posts nothing', () => {
  const github = fakeGitHub()
  assert.equal(publishEvidenceFiles(scratch({ files: [] }), github.post), null)
  assert.equal(github.posts.length, 0)
})

test('every file in the manifest is attached to one comment, captioned in manifest order, and returned with its hosted address', () => {
  const github = fakeGitHub()
  const dir = scratch(MANIFEST, ['demo.mp4', 'shots/empty.png'])
  const published = publishEvidenceFiles(dir, github.post)
  assert.equal(github.posts.length, 1)
  const [{ body, attachments }] = github.posts
  assert.deepEqual(attachments, [path.join(dir, 'demo.mp4'), path.join(dir, 'shots/empty.png')])
  assert.match(body, /Saving a new show from start to finish[\s\S]*!\[\]\(\.\/demo\.mp4\)[\s\S]*The empty schedule[\s\S]*!\[The empty schedule\]\(\.\/shots\/empty\.png\)/)
  assert.deepEqual(published, {
    comment: COMMENT_URL,
    files: [
      { ...MANIFEST.files[0], url: 'https://github.com/user-attachments/assets/a1' },
      { ...MANIFEST.files[1], url: 'https://github.com/user-attachments/assets/a2' },
    ],
  })
})

test('a manifest naming a file that was never recorded fails before posting', () => {
  const github = fakeGitHub()
  assert.throws(() => publishEvidenceFiles(scratch(MANIFEST, ['demo.mp4']), github.post), /shots\/empty\.png/)
  assert.equal(github.posts.length, 0)
})

test('a manifest naming a file outside the evidence folder, directly or through a link, fails before posting', () => {
  const github = fakeGitHub()
  const secret = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'factory-secret-')), 'secret.png')
  fs.writeFileSync(secret, 'private')
  const dir = scratch({ files: [{ file: `../${path.basename(path.dirname(secret))}/secret.png`, kind: 'visual', caption: 'x' }] })
  assert.throws(() => publishEvidenceFiles(dir, github.post), /outside/)
  const linked = scratch({ files: [{ file: 'secret.png', kind: 'visual', caption: 'x' }] })
  fs.symlinkSync(secret, path.join(linked, 'secret.png'))
  assert.throws(() => publishEvidenceFiles(linked, github.post), /outside/)
  assert.equal(github.posts.length, 0)
})

test('a file name that would break its Markdown link fails before posting', () => {
  const github = fakeGitHub()
  const manifest = { files: [{ file: 'Save dialog.png', kind: 'visual', caption: 'x' }] }
  assert.throws(() => publishEvidenceFiles(scratch(manifest, ['Save dialog.png']), github.post), /Save dialog\.png/)
  assert.equal(github.posts.length, 0)
})

test('a manifest that is not valid fails with its path', () => {
  const github = fakeGitHub()
  assert.throws(() => publishEvidenceFiles(scratch('{ nope'), github.post), /evidence\.json/)
  assert.throws(() => publishEvidenceFiles(scratch({ files: [{ file: 'demo.mp4', kind: 'movie', caption: 'x' }] }, ['demo.mp4']), github.post), /kind/)
})

test('GitHub not hosting every attachment is reported instead of storing wrong addresses', () => {
  const post: EvidencePost = () => ({ url: COMMENT_URL, body: 'nothing rewritten' })
  assert.throws(() => publishEvidenceFiles(scratch(MANIFEST, ['demo.mp4', 'shots/empty.png']), post), /issuecomment-99/)
})

test('the evidence stamp is empty with no manifest and changes when a file is recorded again', () => {
  assert.equal(evidenceStampOf(scratch()), '')
  const dir = scratch(MANIFEST, ['demo.mp4', 'shots/empty.png'])
  const before = evidenceStampOf(dir)
  fs.utimesSync(path.join(dir, 'demo.mp4'), new Date(), new Date(Date.now() + 60_000))
  assert.notEqual(evidenceStampOf(dir), before)
})

test('the evidence stamp changes when file contents change with the same modification time', () => {
  const dir = scratch(MANIFEST, ['demo.mp4', 'shots/empty.png'])
  const file = path.join(dir, 'demo.mp4')
  const time = new Date('2025-01-01T00:00:00Z')
  fs.utimesSync(file, time, time)
  const before = evidenceStampOf(dir)
  assert.equal(evidenceStampOf(dir), before)
  fs.writeFileSync(file, 'other recording')
  fs.utimesSync(file, time, time)
  assert.notEqual(evidenceStampOf(dir), before)
})

const NOTHING = { posted: false, repoRecorded: false, changesScreens: false, failure: null }

test('a failed publish is reported with its error, whatever else happened', () => {
  for (const posted of [true, false]) for (const repoRecorded of [true, false]) for (const changesScreens of [true, false]) {
    assert.equal(evidenceNote({ posted, repoRecorded, changesScreens, failure: 'upload refused' }), '## Evidence publishing failed\n\n```\nupload refused\n```')
  }
})

test('a fence inside the error does not end the block the error is shown in', () => {
  assert.equal(evidenceNote({ ...NOTHING, failure: '```\nlog\n```' }), '## Evidence publishing failed\n\n````\n```\nlog\n```\n````')
})

test('no evidence in a PR that changes no screen says so', () => {
  assert.equal(evidenceNote(NOTHING), '## Evidence\n\nNo screen changes in this PR, so no evidence.')
})

test('no evidence in a PR that changes a screen says none was recorded', () => {
  assert.equal(evidenceNote({ ...NOTHING, changesScreens: true }), '## Evidence\n\nThis PR changes a screen, but no evidence was recorded.')
})

test('evidence the factory posted or the repo recorded needs no note', () => {
  for (const changesScreens of [true, false]) {
    assert.equal(evidenceNote({ ...NOTHING, changesScreens, posted: true }), null)
    assert.equal(evidenceNote({ ...NOTHING, changesScreens, repoRecorded: true }), null)
  }
})

test('an error too long for a GitHub comment keeps its end', () => {
  const note = evidenceNote({ ...NOTHING, failure: `${'x'.repeat(100_000)}\nupload refused` })!
  assert.ok(note.length < 65_536)
  assert.match(note, /x\nupload refused\n```$/)
})

const REGISTER_INTRO = {
  method: 'POST',
  path: '/v1/stations/:stationId/intros',
  purpose: 'register an uploaded intro',
  request: { s3Key: 'intros/s1/a.m4a', durationMS: 8200 },
  status: 201,
  response: { id: 'i1', type: 'commentary' },
}

test('an interface-only manifest posts one comment of interface changes with no attachments', () => {
  const github = fakeGitHub()
  const published = publishEvidenceFiles(scratch({ interface: [REGISTER_INTRO] }), github.post)
  assert.deepEqual(published, { comment: COMMENT_URL, files: [] })
  assert.equal(github.posts.length, 1)
  const [{ body, attachments }] = github.posts
  assert.deepEqual(attachments, [])
  assert.equal(body, [
    '## Interface changes',
    '**POST /v1/stations/:stationId/intros**: register an uploaded intro',
    'Request:\n\n```json\n{\n  "s3Key": "intros/s1/a.m4a",\n  "durationMS": 8200\n}\n```',
    'Response 201:\n\n```json\n{\n  "id": "i1",\n  "type": "commentary"\n}\n```',
  ].join('\n\n'))
})

test('an endpoint without a body says so, and a removed endpoint says it was removed', () => {
  const github = fakeGitHub()
  const manifest = {
    interface: [
      { method: 'DELETE', path: '/v1/intros/:id', purpose: 'delete an intro', request: null, status: 204, response: null },
      { method: 'GET', path: '/v1/old', purpose: 'listed old intros', removed: true },
    ],
  }
  publishEvidenceFiles(scratch(manifest), github.post)
  assert.match(github.posts[0].body, /\*\*DELETE \/v1\/intros\/:id\*\*: delete an intro\n\nRequest: no body\n\nResponse 204: no body/)
  assert.match(github.posts[0].body, /\*\*GET \/v1\/old\*\*: listed old intros\n\nRemoved\.$/)
})

test('a manifest with files and interface changes renders both in one comment', () => {
  const github = fakeGitHub()
  const published = publishEvidenceFiles(scratch({ ...MANIFEST, interface: [REGISTER_INTRO] }, ['demo.mp4', 'shots/empty.png']), github.post)
  assert.equal(published?.files.length, 2)
  assert.match(github.posts[0].body, /^## Demo evidence[\s\S]*!\[The empty schedule\][\s\S]*\n\n## Interface changes\n\n\*\*POST /)
})

test('a manifest whose lists are empty posts nothing', () => {
  const github = fakeGitHub()
  assert.equal(publishEvidenceFiles(scratch({ files: [], interface: [] }), github.post), null)
  assert.equal(publishEvidenceFiles(scratch({ interface: [] }), github.post), null)
  assert.equal(github.posts.length, 0)
})

test('invalid interface entries fail before posting and say what is wrong', () => {
  const github = fakeGitHub()
  const fails = (manifest: unknown, message: RegExp) => assert.throws(() => publishEvidenceFiles(scratch(manifest), github.post), message)
  fails({}, /"files" or "interface" list/)
  fails({ interface: {} }, /"interface" must be a list/)
  fails({ interface: [{ ...REGISTER_INTRO, method: 'post' }] }, /method/)
  fails({ interface: [{ ...REGISTER_INTRO, path: '' }] }, /path/)
  fails({ interface: [{ ...REGISTER_INTRO, purpose: 'two\nlines' }] }, /purpose/)
  fails({ interface: [{ ...REGISTER_INTRO, path: '/v1/intros ' }] }, /path/)
  fails({ interface: [{ ...REGISTER_INTRO, purpose: 'list\rintros' }] }, /purpose/)
  fails({ interface: [{ ...REGISTER_INTRO, status: '201' }] }, /status/)
  fails({ interface: [{ ...REGISTER_INTRO, status: 600 }] }, /status/)
  fails({ interface: [null] }, /method/)
  const { response: __, ...withoutResponse } = REGISTER_INTRO
  fails({ interface: [withoutResponse] }, /response/)
  fails({ interface: [{ method: 'GET', path: '/v1/old', purpose: 'p', removed: false }] }, /removed/)
  const { request: _, ...withoutRequest } = REGISTER_INTRO
  fails({ interface: [withoutRequest] }, /request/)
  fails({ interface: [{ method: 'GET', path: '/v1/old', purpose: 'p', removed: true, status: 200 }] }, /removed/)
  assert.equal(github.posts.length, 0)
})

test('long arrays and strings in an example are shortened', () => {
  const github = fakeGitHub()
  const response = { items: [1, 2, 3, 4, 5], note: 'n'.repeat(500) }
  publishEvidenceFiles(scratch({ interface: [{ ...REGISTER_INTRO, response }] }), github.post)
  const json = JSON.parse(/Response 201:\n\n```json\n([\s\S]*?)\n```/.exec(github.posts[0].body)![1])
  assert.deepEqual(json.items, [1, 2, 3, '…'])
  assert.ok(json.note.length < 200)
  assert.ok(json.note.endsWith('…'))
})

test('interface changes too long for one GitHub comment are cut, saying how many are not shown', () => {
  const github = fakeGitHub()
  const wide = Object.fromEntries(Array.from({ length: 400 }, (_, i) => [`field${i}`, 'v'.repeat(90)]))
  const entries = Array.from({ length: 40 }, (_, i) => ({ ...REGISTER_INTRO, path: `/v1/things/${i}`, request: wide, response: wide }))
  publishEvidenceFiles(scratch({ interface: entries }), github.post)
  const { body } = github.posts[0]
  assert.ok(body.length < 65_536)
  assert.match(body, /\*\*POST \/v1\/things\/0\*\*/)
  assert.match(body, /…and \d+ more interface changes not shown\.$/)
})

test('a fence inside an example does not end the block it is shown in', () => {
  const github = fakeGitHub()
  publishEvidenceFiles(scratch({ interface: [{ ...REGISTER_INTRO, response: { text: '```' } }] }), github.post)
  assert.match(github.posts[0].body, /Response 201:\n\n````json\n\{\n {2}"text": "```"\n\}\n````$/)
})

test('an attachment address inside an interface example is not taken for an uploaded file', () => {
  const github = fakeGitHub()
  const hosted = 'https://github.com/user-attachments/assets/0c1f2b9e-1111-2222-3333-444455556666'
  const change = { ...REGISTER_INTRO, response: { url: hosted } }
  assert.deepEqual(publishEvidenceFiles(scratch({ interface: [change] }), github.post), { comment: COMMENT_URL, files: [] })
  const published = publishEvidenceFiles(scratch({ ...MANIFEST, interface: [change] }, ['demo.mp4', 'shots/empty.png']), github.post)
  assert.deepEqual(published?.files.map((file) => file.url), ['https://github.com/user-attachments/assets/a1', 'https://github.com/user-attachments/assets/a2'])
})

test('a caption holding the interface heading does not hide the uploaded files', () => {
  const github = fakeGitHub()
  const files = [{ ...MANIFEST.files[0], caption: 'Before\n## Interface changes\nAfter' }, MANIFEST.files[1]]
  const hosted = ['https://github.com/user-attachments/assets/a1', 'https://github.com/user-attachments/assets/a2']
  assert.deepEqual(publishEvidenceFiles(scratch({ files }, ['demo.mp4', 'shots/empty.png']), github.post)?.files.map((file) => file.url), hosted)
  const mixed = publishEvidenceFiles(scratch({ files, interface: [REGISTER_INTRO] }, ['demo.mp4', 'shots/empty.png']), github.post)
  assert.deepEqual(mixed?.files.map((file) => file.url), hosted)
})

test('the evidence stamp changes when an interface-only manifest changes', () => {
  const dir = scratch({ interface: [REGISTER_INTRO] })
  const before = evidenceStampOf(dir)
  fs.writeFileSync(path.join(dir, 'evidence.json'), JSON.stringify({ interface: [{ ...REGISTER_INTRO, status: 200 }] }))
  assert.notEqual(evidenceStampOf(dir), before)
})
