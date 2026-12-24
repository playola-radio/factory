import { parseObject } from './metrics.ts'
import type { Window } from './metrics.ts'
import { derivedUuid } from './store.ts'
import type { Store } from './store.ts'

// Posts a metrics report to the factory repo's "Weekly run metrics" issue, so GitHub emails the owner, and records it
// for the report server. The design is 002-run-metrics.

const LABEL = 'factory-weekly-metrics'
// GitHub refuses a comment longer than 65,536 characters; this leaves room for the headline and the fold.
const MAX_TEXT = 60_000

const runIdOf = ({ since, until }: Window) => derivedUuid(`metrics report\n${since}\n${until}`)

export function alreadyPublished(store: Store, window: Window): boolean {
  const runId = runIdOf(window)
  return store.eventLog().split('\n').map(parseObject).some((event) => event?.type === 'metrics report' && event.runId === runId)
}

export interface Publication {
  store: Store
  // The factory's own repo, as GitHub names it.
  repo: string
  window: Window
  text: string
  headline: string
  // Runs `gh`, giving it `input` on stdin, and throws when it fails.
  gh: (args: string[], input?: string) => string
  now: string
}

function openIssue(repo: string, gh: Publication['gh']): number | undefined {
  return JSON.parse(gh(['issue', 'list', '-R', repo, '--label', LABEL, '--state', 'open', '--json', 'number', '--limit', '1']))[0]?.number
}

function createIssue(repo: string, gh: Publication['gh']): number {
  try {
    gh(['label', 'create', LABEL, '-R', repo, '--color', '0E8A16', '--description', 'Weekly factory metrics report'])
  } catch (error) {
    const { stderr, message } = error as { stderr?: unknown; message?: string }
    if (!`${stderr}\n${message}`.includes('already exists')) throw error
  }
  const body = "The factory comments last week's factory metrics report here every Monday. Run history: Marge."
  const url = gh(['issue', 'create', '-R', repo, '--title', 'Weekly run metrics', '--label', LABEL, '--body', body]).trim()
  const number = url.match(/\/issues\/(\d+)$/)?.[1]
  if (!number) throw new Error(`gh issue create did not answer with the issue's address: ${url}`)
  return Number(number)
}

// The report as the comment shows it: whole, or cut at the end of a line when it is too long for GitHub.
function commentText(text: string, { since, until }: Window): string {
  if (text.length <= MAX_TEXT) return text
  const shown = text.slice(0, text.lastIndexOf('\n', MAX_TEXT))
  return `${shown}\n\n…cut to fit GitHub. For the rest, run: factory metrics --since ${since} --until ${until}`
}

export function publishReport({ store, repo, window, text, headline, gh, now }: Publication): 'published' | 'already published' {
  if (alreadyPublished(store, window)) return 'already published'
  // Saved before anything is posted, so a report that cannot be kept for the report server is not marked as published.
  const artifactId = store.saveReport({ since: window.since, until: window.until, text })
  try {
    const issue = openIssue(repo, gh) ?? createIssue(repo, gh)
    const body = `${headline}\n\n<details><summary>Full report</summary>\n\n\`\`\`text\n${commentText(text, window)}\n\`\`\`\n\n</details>\n`
    gh(['issue', 'comment', String(issue), '-R', repo, '--body-file', '-'], body)
  } catch (error) {
    store.forgetArtifact(artifactId)
    throw error
  }
  // Recorded only once the comment is up, so a failed one is tried again on the next run instead of being skipped.
  store.record({ runId: runIdOf(window), repo, design: 'weekly-metrics', at: now, type: 'metrics report', artifactId })
  return 'published'
}
