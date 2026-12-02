import fs from 'node:fs'
import path from 'node:path'

export interface ReviewBot {
  login: string
  isItsCheck(name: string): boolean
  score(body: string): number | null
  reReviewComment: string
}

export interface RepoConfig {
  // The only account whose approval lets a PR merge, and whose comments count as the owner's.
  approver: string
  // Null when the repo has no review bot.
  reviewBot: ReviewBot | null
  // The skills in ~/.claude/skills that the repo's Claude runs may use. Factory runs load no other user setup.
  skills: string[]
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

const KEYS = ['approver', 'reviewBot', 'skills', 'afterPush']
const ALLOWED = 'Allowed keys: "approver" (a GitHub login), "reviewBot" ("greptile" or null), "skills" (names of skills in ~/.claude/skills), "afterPush" (ignored).'
const invalid = (problem: string) => new Error(`factory/config.json: ${problem}. ${ALLOWED}`)

// Only a file that is not there gives the defaults: one that cannot be read or understood throws, so a mistake in it
// never hands merge approval back to the default approver.
export function readRepoConfig(checkout: string): RepoConfig {
  const file = path.join(checkout, 'factory', 'config.json')
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) return { approver: 'briankeane', reviewBot: REVIEW_BOTS.greptile, skills: [] }
  let config: unknown
  try {
    config = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (error) {
    throw invalid(`cannot be read as JSON (${(error as Error).message})`)
  }
  if (typeof config !== 'object' || config === null || Array.isArray(config)) throw invalid(`must be a JSON object, not ${JSON.stringify(config)}`)
  const unknown = Object.keys(config).find((key) => !KEYS.includes(key))
  if (unknown !== undefined) throw invalid(`unknown key ${JSON.stringify(unknown)}`)
  const { approver = 'briankeane', reviewBot = 'greptile', skills = [] } = config as { approver?: unknown; reviewBot?: unknown; skills?: unknown }
  if (typeof approver !== 'string' || !/^\S+$/.test(approver)) throw invalid(`"approver" cannot be ${JSON.stringify(approver)}`)
  if (reviewBot !== 'greptile' && reviewBot !== null) throw invalid(`"reviewBot" cannot be ${JSON.stringify(reviewBot)}`)
  if (!Array.isArray(skills) || !skills.every((name) => typeof name === 'string' && /^[a-z0-9][a-z0-9-]*$/.test(name))) {
    throw invalid(`"skills" cannot be ${JSON.stringify(skills)}`)
  }
  return { approver, reviewBot: reviewBot && REVIEW_BOTS[reviewBot], skills }
}
