import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'

import type { EvidenceFile, PublishedEvidence } from './store.ts'

// Posts one PR comment with every file attached (`gh pr comment --attach`), returning the comment's address and its
// body as GitHub stored it, where each local file reference has been rewritten to the address GitHub hosts it at.
export type EvidencePost = (body: string, attachments: string[]) => { url: string; body: string }

const MANIFEST = 'evidence.json'
// GitHub refuses a comment longer than 65,536 characters.
const MAX_FAILURE = 30_000
// Leaves room for GitHub rewriting each attached file's reference to its longer hosted address.
const MAX_COMMENT = 60_000
const MAX_EXAMPLE = 3_000
const MAX_ITEMS = 3
const MAX_STRING = 100
const KINDS = ['functional', 'visual']
const INTERFACE_HEADING = '## Interface changes'
const INTERFACE_SECTION = new RegExp(`^${INTERFACE_HEADING}$`, 'm')
const HOSTED = /https:\/\/github\.com\/user-attachments\/(?:assets|files)\/[\w.-]+/g

// Where an implementer working with `TMPDIR` set to `scratch` saves its recordings and their manifest.
export const evidenceDir = (scratch: string) => path.join(scratch, 'evidence')

// The manifest's text plus each file's modification time and contents, so re-recordings are detected.
export function evidenceStampOf(dir: string): string {
  const manifest = path.join(dir, MANIFEST)
  if (!fs.existsSync(manifest)) return ''
  let stamps: string[] = []
  try {
    stamps = readManifest(dir).files.map(({ file }) => {
      const full = path.join(dir, file)
      return `${fs.statSync(full).mtimeMs}:${createHash('sha256').update(fs.readFileSync(full)).digest('hex')}`
    })
  } catch {
    // An invalid manifest is stamped by its text alone; publishing it reports what is wrong.
  }
  return [fs.readFileSync(manifest, 'utf8'), ...stamps].join('\n')
}

// A new, changed or removed endpoint, with an example its tests made.
type InterfaceChange =
  | { method: string; path: string; purpose: string; removed: true }
  | { method: string; path: string; purpose: string; request: unknown; status: number; response: unknown }

interface Manifest {
  files: EvidenceFile[]
  interface: InterfaceChange[]
}

function readManifest(dir: string): Manifest {
  const manifest = path.join(dir, MANIFEST)
  if (!fs.existsSync(manifest)) return { files: [], interface: [] }
  let parsed: { files?: unknown; interface?: unknown }
  try {
    parsed = JSON.parse(fs.readFileSync(manifest, 'utf8'))
  } catch (error) {
    throw new Error(`${manifest} is not valid JSON: ${(error as Error).message}`)
  }
  if (parsed?.files === undefined && parsed?.interface === undefined) throw new Error(`${manifest} must hold a "files" or "interface" list.`)
  for (const key of ['files', 'interface'] as const) {
    if (parsed[key] !== undefined && !Array.isArray(parsed[key])) throw new Error(`${manifest}: "${key}" must be a list.`)
  }
  return {
    files: ((parsed.files ?? []) as EvidenceFile[]).map((entry) => readFileEntry(manifest, dir, entry)),
    interface: ((parsed.interface ?? []) as Record<string, unknown>[]).map((entry) => readInterfaceEntry(manifest, entry)),
  }
}

function readFileEntry(manifest: string, dir: string, entry: EvidenceFile): EvidenceFile {
  if (typeof entry?.file !== 'string' || typeof entry.caption !== 'string' || !KINDS.includes(entry.kind)) {
    throw new Error(`${manifest} has an entry without a file, a caption, and a kind of ${KINDS.join(' or ')}: ${JSON.stringify(entry)}`)
  }
  // Anything else (a space, a bracket) breaks the Markdown link GitHub rewrites, which would misplace hosted addresses.
  if (!/^[\w./-]+$/.test(entry.file)) throw new Error(`${manifest} names ${JSON.stringify(entry.file)}; use only letters, digits, dots, dashes and underscores.`)
  const full = path.resolve(dir, entry.file)
  if (!fs.existsSync(full)) throw new Error(`${manifest} names ${entry.file}, which is not in ${dir}.`)
  // Resolved through symlinks, so a link to a private file elsewhere on the machine is never uploaded.
  if (!fs.realpathSync(full).startsWith(fs.realpathSync(dir) + path.sep)) throw new Error(`${manifest} names ${entry.file}, which is outside ${dir}.`)
  return { file: entry.file, kind: entry.kind, caption: entry.caption }
}

const oneLine = (value: unknown) => typeof value === 'string' && /^\S(?:[^\r\n]*\S)?$/.test(value)

function readInterfaceEntry(manifest: string, entry: Record<string, unknown>): InterfaceChange {
  const wrong = (what: string) => new Error(`${manifest} has an interface entry ${what}: ${JSON.stringify(entry)}`)
  if (typeof entry?.method !== 'string' || !/^[A-Z]+$/.test(entry.method)) throw wrong('whose method is not an upper-case HTTP method')
  if (!oneLine(entry.path)) throw wrong('without a one-line path')
  if (!oneLine(entry.purpose)) throw wrong('without a one-line purpose')
  const { method, path: route, purpose } = entry as { method: string; path: string; purpose: string }
  if (entry.removed !== undefined) {
    if (entry.removed !== true || 'request' in entry || 'status' in entry || 'response' in entry) throw wrong('marked removed that is not just "removed": true with no example')
    return { method, path: route, purpose, removed: true }
  }
  if (!Number.isInteger(entry.status) || (entry.status as number) < 100 || (entry.status as number) > 599) throw wrong('without an HTTP status')
  if (!('request' in entry) || !('response' in entry)) throw wrong('without a request and a response body (null for none)')
  return { method, path: route, purpose, request: entry.request, status: entry.status as number, response: entry.response }
}

const isVideo = (file: string) => /\.(mp4|mov|webm)$/i.test(file)

// Longer than any run of backticks in the text, so the text cannot end its own block.
function fenced(text: string, language = ''): string {
  const fence = '`'.repeat(Math.max(3, ...(text.match(/`+/g) ?? []).map((run) => run.length + 1)))
  return `${fence}${language}\n${text}\n${fence}`
}

// Keeps an example readable: long lists keep their first few items, long strings their start.
function shorten(value: unknown): unknown {
  if (Array.isArray(value)) return [...value.slice(0, MAX_ITEMS).map(shorten), ...(value.length > MAX_ITEMS ? ['…'] : [])]
  if (typeof value === 'string') return value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}…` : value
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, shorten(item)]))
  return value
}

function example(label: string, body: unknown): string {
  if (body === null) return `${label}: no body`
  const json = JSON.stringify(shorten(body), null, 2)
  return `${label}:\n\n${fenced(json.length > MAX_EXAMPLE ? `${json.slice(0, MAX_EXAMPLE)}\n…` : json, 'json')}`
}

function interfaceBlock(change: InterfaceChange): string {
  const heading = `**${change.method} ${change.path}**: ${change.purpose}`
  if ('removed' in change) return `${heading}\n\nRemoved.`
  return [heading, example('Request', change.request), example(`Response ${change.status}`, change.response)].join('\n\n')
}

function comment({ files, interface: changes }: Manifest): string {
  const sections: string[] = []
  if (files.length > 0) {
    const blocks = files.map(({ file, kind, caption }) => `**${caption}** (${kind})\n\n![${isVideo(file) ? '' : caption}](./${file})`)
    sections.push(['## Demo evidence', ...blocks].join('\n\n'))
  }
  if (changes.length > 0) {
    const blocks = changes.map(interfaceBlock)
    const shown: string[] = []
    // Kept back: room for the files above, the heading and the closing line.
    let room = MAX_COMMENT - sections.join('\n\n').length - 200
    for (const block of blocks) {
      room -= block.length + 2
      if (room < 0) break
      shown.push(block)
    }
    const hidden = blocks.length - shown.length
    if (hidden > 0) shown.push(`…and ${hidden} more interface change${hidden === 1 ? '' : 's'} not shown.`)
    sections.push([INTERFACE_HEADING, ...shown].join('\n\n'))
  }
  return sections.join('\n\n')
}

// Posts the evidence an implementer listed in `<dir>/evidence.json` to the PR and returns where GitHub hosts each
// file. Null when there is no manifest or it lists nothing, so a PR without UX evidence is never held up.
export function publishEvidenceFiles(dir: string, post: EvidencePost): PublishedEvidence | null {
  const manifest = readManifest(dir)
  const { files } = manifest
  if (files.length === 0 && manifest.interface.length === 0) return null
  const posted = post(comment(manifest), files.map(({ file }) => path.join(dir, file)))
  // Only the files' section, since an interface example may hold an attachment address. The factory's interface heading
  // is the last line like it: a caption may repeat it, but an example's JSON cannot.
  const parts = posted.body.split(INTERFACE_SECTION)
  const urls = (manifest.interface.length > 0 ? parts.slice(0, -1) : parts).join('').match(HOSTED) ?? []
  if (urls.length !== files.length) {
    throw new Error(`GitHub hosted ${urls.length} of the ${files.length} evidence files posted in ${posted.url}.`)
  }
  return { comment: posted.url, files: files.map((file, index) => ({ ...file, url: urls[index] })) }
}

// The factory's comment on what happened to a PR's evidence, or null when the published evidence already shows it.
export function evidenceNote({ posted, repoRecorded, changesScreens, failure }: { posted: boolean; repoRecorded: boolean; changesScreens: boolean; failure: string | null }): string | null {
  if (failure !== null) {
    return `## Evidence publishing failed\n\n${fenced(failure.slice(-MAX_FAILURE))}`
  }
  if (posted || repoRecorded) return null
  return `## Evidence\n\n${changesScreens ? 'This PR changes a screen, but no evidence was recorded.' : 'No screen changes in this PR, so no evidence.'}`
}
