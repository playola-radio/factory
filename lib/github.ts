import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

import type { RepoFacts } from './requirements.ts'

export interface GithubDeps {
  fetch: typeof fetch
  token(): Promise<string>
  sleep(ms: number): Promise<void>
}

export type Reading =
  | { state: 'missing' }
  | { state: 'no base' }
  | { state: 'empty' }
  | { state: 'read'; facts: RepoFacts }

interface Answer { status: number; text: string }

const API = 'https://api.github.com'
const RAW = 'application/vnd.github.raw'
const TRIES = 3

async function request(path: string, accept: string, ok: number[], token: string, deps: GithubDeps): Promise<Answer> {
  for (let attempt = 1; ; attempt++) {
    let status: number | null = null
    let text = ''
    try {
      const response = await deps.fetch(`${API}${path}`, {
        headers: { authorization: `Bearer ${token}`, accept, 'x-github-api-version': '2022-11-28' },
        signal: AbortSignal.timeout(15_000),
      })
      status = response.status
      text = await response.text()
    } catch {
      status = null
    }
    if (status !== null && status !== 429 && status < 500) {
      if (status < 300 || ok.includes(status)) return { status, text }
      throw new Error(`GitHub answered ${status} for ${path}`)
    }
    if (attempt === TRIES) throw new Error(status === null ? `GitHub did not answer for ${path}` : `GitHub answered ${status} for ${path}`)
    await deps.sleep(2000 * 2 ** (attempt - 1))
  }
}

const JSON_TYPE = 'application/vnd.github+json'

interface RepoInfo { full_name: string; default_branch: string; permissions?: { push?: boolean } }

async function repoInfo(repo: string, token: string, deps: GithubDeps): Promise<RepoInfo | null> {
  const answer = await request(`/repos/${repo}`, JSON_TYPE, [404], token, deps)
  return answer.status === 404 ? null : (JSON.parse(answer.text) as RepoInfo)
}

async function commitSha(repo: string, base: string, token: string, deps: GithubDeps): Promise<string | Reading> {
  const answer = await request(`/repos/${repo}/commits/${encodeURIComponent(base)}`, JSON_TYPE, [404, 409, 422], token, deps)
  if (answer.status === 409) return { state: 'empty' }
  if (answer.status === 404 || answer.status === 422) return { state: 'no base' }
  return (JSON.parse(answer.text) as { sha: string }).sha
}

export async function headCommit(repo: string, base: string, deps: GithubDeps): Promise<string | Reading> {
  const token = await deps.token()
  const head = await commitSha(repo, base, token, deps)
  if (typeof head !== 'string' && head.state === 'no base' && !(await repoInfo(repo, token, deps))) return { state: 'missing' }
  return head
}

export async function readRepo(repo: string, base: string | null, greptileKnown: boolean, deps: GithubDeps): Promise<Reading> {
  const token = await deps.token()
  const info = await repoInfo(repo, token, deps)
  if (!info) return { state: 'missing' }
  const fullName = info.full_name

  let branch = base
  if (branch === null) {
    const develop = await request(`/repos/${fullName}/branches/develop`, JSON_TYPE, [404], token, deps)
    branch = develop.status === 404 ? info.default_branch : 'develop'
  }
  const sha = await commitSha(fullName, branch, token, deps)
  if (typeof sha !== 'string') return sha

  const isDir = (text: string): boolean => {
    if (!text.trimStart().startsWith('[')) return false
    try {
      return Array.isArray(JSON.parse(text))
    } catch {
      return false
    }
  }
  const read = async (file: string) => {
    const answer = await request(`/repos/${fullName}/contents/${file}?ref=${sha}`, RAW, [404], token, deps)
    return answer.status === 404 || isDir(answer.text) ? null : answer.text
  }
  const agentFiles: RepoFacts['agentFiles'] = []
  for (const name of ['CLAUDE.md', 'AGENTS.md'] as const) {
    const text = await read(name)
    if (text !== null) agentFiles.push({ name, text })
  }
  const hasDemo = (await read('factory/DEMO.md')) !== null

  const listing = await request(`/repos/${fullName}/contents/design?ref=${sha}`, JSON_TYPE, [404], token, deps)
  const entries: unknown = listing.status === 404 ? [] : JSON.parse(listing.text)
  const hasCanvas = Array.isArray(entries) && entries.some((entry: { name: string; type: string }) => entry.type === 'file' && entry.name.endsWith('.pen'))

  let greptile = greptileKnown
  if (!greptile) {
    const search = await request(`/search/issues?q=repo:${fullName}+is:pr+commenter:app/greptile-apps`, JSON_TYPE, [], token, deps)
    greptile = (JSON.parse(search.text) as { total_count: number }).total_count > 0
  }

  return { state: 'read', facts: { repo: info.full_name, base: branch, sha, canPush: info.permissions?.push === true, agentFiles, hasDemo, hasCanvas, greptile } }
}

const execFileAsync = promisify(execFile)

export function failureDetail(error: unknown): string {
  const { stderr, message } = error as { stderr?: unknown; message?: string }
  const lines = typeof stderr === 'string' ? stderr.split('\n').map((line) => line.trim()).filter(Boolean) : []
  return lines.at(-1) ?? (message ?? '').split('\n')[0]
}

export function realGithubDeps(bot: string): GithubDeps {
  return {
    fetch,
    token: async () => {
      try {
        const { stdout } = await execFileAsync('gh', ['auth', 'token', '--user', bot], { timeout: 30_000 })
        const token = stdout.trim()
        if (!token) throw new Error('empty output')
        return token
      } catch (error) {
        throw new Error(`Could not get a GitHub token for ${bot} from gh: ${failureDetail(error)}`)
      }
    },
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  }
}
