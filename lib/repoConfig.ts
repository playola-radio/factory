import fs from 'node:fs'
import path from 'node:path'

export interface ReviewBot {
  login: string
  isItsCheck(name: string): boolean
  score(body: string): number | null
  reReviewComment: string
}

export interface RiskFactor {
  name: string
  paths: string[]
  note?: string
}

export interface RepoConfig {
  // The only account whose approval lets a PR merge, and whose comments count as the owner's.
  approver: string
  // Null when the repo has no review bot.
  reviewBot: ReviewBot | null
  // The skills in ~/.claude/skills that the repo's Claude runs may use. Factory runs load no other user setup.
  skills: string[]
  autoMerge: boolean
  riskFactors: RiskFactor[]
}

export const REVIEW_BOTS: Record<'greptile', ReviewBot> = {
  greptile: {
    login: 'greptile-apps',
    isItsCheck: (name) => /greptile/i.test(name),
    score(body) {
      const found = /Confidence Score: (\d)\/5/.exec(body)
      return found && Number(found[1])
    },
    reReviewComment: '@greptile review this',
  },
}

const KEYS = ['approver', 'reviewBot', 'skills', 'autoMerge', 'riskFactors', 'afterPush']
const ALLOWED = 'Allowed keys: "approver" (a GitHub login), "reviewBot" ("greptile" or null), "skills" (names of skills in ~/.claude/skills), "autoMerge" (true or false), "riskFactors" (an array of { name, paths, note? }), "afterPush" (ignored).'
const invalid = (problem: string) => new Error(`factory/config.json: ${problem}. ${ALLOWED}`)

const FACTOR_KEYS = ['name', 'paths', 'note']

// The glob matcher (lib/risk.ts) supports only `**`, `*`, and `?` on clean repo-relative paths. Brace alternation,
// character classes, leading `/`/`./`, trailing `/`, and backslashes are silently treated as literals there and would
// match nothing — so reject them here, loudly, rather than let a factor that guards nothing slip through as low-risk.
function unsupportedGlob(p: string): string | null {
  if (/[{}[\]\\]/.test(p)) return 'uses brace or character-class syntax, which the matcher does not support'
  if (p.startsWith('/')) return 'must not start with "/" (paths are relative to the repo root)'
  if (p.startsWith('./')) return 'must not start with "./"'
  if (p.endsWith('/')) return 'must not end with "/" (match a directory with a trailing /**)'
  return null
}

// Only a file that is not there gives the defaults: one that cannot be read or understood throws, so a mistake in it
// never hands merge approval back to the default approver.
export function readRepoConfig(checkout: string): RepoConfig {
  const file = path.join(checkout, 'factory', 'config.json')
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) return { approver: 'briankeane', reviewBot: REVIEW_BOTS.greptile, skills: [], autoMerge: true, riskFactors: [] }
  let config: unknown
  try {
    config = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (error) {
    throw invalid(`cannot be read as JSON (${(error as Error).message})`)
  }
  if (typeof config !== 'object' || config === null || Array.isArray(config)) throw invalid(`must be a JSON object, not ${JSON.stringify(config)}`)
  const unknown = Object.keys(config).find((key) => !KEYS.includes(key))
  if (unknown !== undefined) throw invalid(`unknown key ${JSON.stringify(unknown)}`)
  const { approver = 'briankeane', reviewBot = 'greptile', skills = [], autoMerge = true, riskFactors = [] } = config as {
    approver?: unknown
    reviewBot?: unknown
    skills?: unknown
    autoMerge?: unknown
    riskFactors?: unknown
  }
  if (typeof approver !== 'string' || !/^\S+$/.test(approver)) throw invalid(`"approver" cannot be ${JSON.stringify(approver)}`)
  if (reviewBot !== 'greptile' && reviewBot !== null) throw invalid(`"reviewBot" cannot be ${JSON.stringify(reviewBot)}`)
  if (!Array.isArray(skills) || !skills.every((name) => typeof name === 'string' && /^[a-z0-9][a-z0-9-]*$/.test(name))) {
    throw invalid(`"skills" cannot be ${JSON.stringify(skills)}`)
  }
  if (typeof autoMerge !== 'boolean') throw invalid(`"autoMerge" cannot be ${JSON.stringify(autoMerge)}`)
  if (!Array.isArray(riskFactors)) throw invalid(`"riskFactors" must be an array, not ${JSON.stringify(riskFactors)}`)
  for (const factor of riskFactors) {
    const shown = JSON.stringify(factor)
    if (typeof factor !== 'object' || factor === null || Array.isArray(factor)) throw invalid(`a "riskFactors" entry cannot be ${shown}`)
    const unknownFactorKey = Object.keys(factor).find((key) => !FACTOR_KEYS.includes(key))
    if (unknownFactorKey !== undefined) throw invalid(`a "riskFactors" entry has unknown key ${JSON.stringify(unknownFactorKey)}: ${shown}`)
    const { name, paths, note } = factor as { name?: unknown; paths?: unknown; note?: unknown }
    if (typeof name !== 'string' || name.trim() === '') throw invalid(`a "riskFactors" entry needs a non-empty "name": ${shown}`)
    if (!Array.isArray(paths) || paths.length === 0 || !paths.every((p) => typeof p === 'string' && p.trim() !== '')) {
      throw invalid(`a "riskFactors" entry needs "paths" of one or more non-empty strings: ${shown}`)
    }
    for (const p of paths as string[]) {
      const problem = unsupportedGlob(p)
      if (problem) throw invalid(`a "riskFactors" path ${JSON.stringify(p)} ${problem}: ${shown}`)
    }
    if (note !== undefined && typeof note !== 'string') throw invalid(`a "riskFactors" entry's "note" must be a string: ${shown}`)
  }
  return { approver, reviewBot: reviewBot && REVIEW_BOTS[reviewBot], skills, autoMerge, riskFactors: riskFactors as RiskFactor[] }
}
