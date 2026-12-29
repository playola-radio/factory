import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { stripVTControlCharacters } from 'node:util'

import { parseObject } from './metrics.ts'

// Turns a PR's step traces into the one plain-text run the friction judge reads. These sizes are part of the rubric that
// was calibrated: changing one needs a new calibration and a new SCORER_VERSION (test/score.test.ts pins them).
export const COMMAND_CHARS = 400
export const OK_CHARS = 250
export const ERROR_CHARS = 400
export const MIDDLE_LINES = 8
export const LINE_CHARS = 200
export const TEXT_CHARS = 300
export const HEAD_BYTES = 80 * 1024
export const TAIL_BYTES = 160 * 1024
export const MAX_BYTES = 240 * 1024
// Picks which lines survive from the cut middle of a long result.
export const ERROR_LINE = /error|fail|fatal|not found|unable|denied|no such|cannot|can't|timed? ?out|refused|missing|invalid|exception|blocked|EINVAL|EADDRINUSE|ENOENT/i

const BINARY_SHARE = 0.02
// The tools whose successful output is shown; file contents and search hits rarely show friction and are most of the bulk.
const SHOWN_WHEN_OK = ['Bash', 'Task']

type Clean = (text: string) => string

function cutStart(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}[… ${text.length - max} chars cut …]`
}

function cutMiddle(text: string, each: number): string {
  if (text.length <= 2 * each) return text
  const middle = text.slice(each, -each)
  const errors = middle.split('\n').filter((line) => ERROR_LINE.test(line)).slice(0, MIDDLE_LINES)
  const cut = errors.length === 0
    ? [`[… ${middle.length} chars cut …]`]
    : [`[… ${middle.length} chars cut; error-looking lines kept: …]`, ...errors.map((line) => line.trim().slice(0, LINE_CHARS)), '[…]']
  return [text.slice(0, each), ...cut, text.slice(-each)].join('\n')
}

// Matches a folder's path, but not that of a longer-named neighbour (pr-1 in pr-10).
const folderPattern = (folder: string) => new RegExp(`${RegExp.escape(folder)}(?![\\w-])`, 'g')

function cleaner(worktree: string, home: string): Clean {
  // The worktree sits under the home folder, so it goes first.
  const folders = [[worktree, '<wt>'], [home, '~']].filter(([folder]) => folder !== '').map(([folder, name]) => [folderPattern(folder), name] as const)
  return (text) => folders.reduce((result, [pattern, name]) => result.replace(pattern, name), stripVTControlCharacters(text).replaceAll('\0', ''))
}

function isBinary(text: string): boolean {
  const controls = text.match(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g)?.length ?? 0
  return controls > text.length * BINARY_SHARE
}

function resultBody(content: unknown, isError: boolean, tool: string | undefined, clean: Clean): string {
  const parts: { type?: string; text?: string }[] = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : []
  const printed = (part: (typeof parts)[number]) => (typeof part?.text === 'string' ? part.text : `[${part?.type}]`)
  let text = stripVTControlCharacters(parts.map(printed).join('\n'))
  const exit = text.match(/^Exit code (\d+)\n?/)
  const status = exit ? `exit ${exit[1]}` : isError ? 'error' : 'ok'
  if (exit) text = text.slice(exit[0].length)
  if (status === 'ok' && !SHOWN_WHEN_OK.includes(tool ?? '')) {
    const words = parts.filter((part) => typeof part?.text === 'string')
    const others = parts.filter((part) => typeof part?.text !== 'string').map(printed)
    const size = words.reduce((total, part) => total + part.text!.length, 0)
    return `ok: ${[...(words.length > 0 || others.length === 0 ? [`(${size} chars)`] : []), ...others].join(' ')}`
  }
  if (isBinary(text)) return `${status}: [binary output, ${text.length} chars]`
  return `${status}: ${cutMiddle(clean(text).trim(), status === 'ok' ? OK_CHARS : ERROR_CHARS)}`
}

function inputText(input: Record<string, unknown> | undefined): string {
  return String(input?.command ?? input?.file_path ?? JSON.stringify(input ?? {}))
}

// Keeps the start and the end of a run too long for one prompt, so its latest attempt and blockers survive.
function omitMiddle(run: string): string {
  const bytes = Buffer.from(run)
  if (bytes.length <= MAX_BYTES) return run
  const headEnd = bytes.lastIndexOf('\n', HEAD_BYTES)
  const tailStart = bytes.indexOf('\n', bytes.length - TAIL_BYTES - 1) + 1
  return `${bytes.subarray(0, headEnd)}\n[… ${Math.round((tailStart - headEnd) / 1024)} KB of the run omitted …]\n${bytes.subarray(tailStart)}`
}

// `files` are the PR's step traces in the order they ran.
export async function compactPr(files: string[], home: string): Promise<string> {
  const out: string[] = []
  const calls = new Map<unknown, { number: number; tool: string }>()
  for (const file of files) {
    out.push(`=== ${path.basename(file)} ===`)
    let worktree: string | undefined
    let clean = cleaner('', home)
    // Streamed, since one trace can be 86 MB. The top-level `tool_use_result`, a second copy of each result, is never used.
    for await (const line of readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity })) {
      const entry = parseObject(line)
      if (!entry) continue
      if (entry.type === 'system' && entry.subtype === 'init' && worktree === undefined) {
        worktree = String(entry.cwd ?? '')
        clean = cleaner(worktree, home)
      } else if (entry.type === 'system' && entry.subtype === 'task_notification') {
        out.push(`(background task ${entry.status}: ${cutStart(clean(String(entry.summary ?? '')), TEXT_CHARS)})`)
      } else if (entry.type === 'result') {
        const answer = entry.structured_output as { status?: string; blockers?: unknown } | null | undefined
        out.push(`=== attempt ended: status=${answer?.status ?? entry.subtype ?? 'unknown'} blockers=${clean(JSON.stringify(answer?.blockers ?? []))} ===`)
      }
      if (entry.type !== 'assistant' && entry.type !== 'user') continue
      const content = (entry.message as { content?: unknown } | null | undefined)?.content
      const [indent, tag] = entry.parent_tool_use_id ? ['  ', ' (sub)'] : ['', '']
      for (const block of Array.isArray(content) ? content : []) {
        if (block?.type === 'text' && entry.type === 'assistant') {
          const words = clean(String(block.text)).trim()
          if (words) out.push(`${indent}agent: ${cutStart(words, TEXT_CHARS)}`)
        } else if (block?.type === 'tool_use') {
          const number = calls.size + 1
          calls.set(block.id, { number, tool: block.name })
          out.push(`${indent}[${number}]${tag} ${block.name}: ${cutStart(clean(inputText(block.input)), COMMAND_CHARS)}`)
        } else if (block?.type === 'tool_result') {
          const call = calls.get(block.tool_use_id)
          out.push(`${indent}  -> [${call?.number ?? '?'}]${tag} ${resultBody(block.content, block.is_error === true, call?.tool, clean)}`)
        }
      }
    }
  }
  // Last, since clipping can cut a surrogate pair in half.
  return omitMiddle(out.join('\n').replace(/\p{Surrogate}/gu, ''))
}
