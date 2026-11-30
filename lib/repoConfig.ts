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

const KEYS = ['approver', 'reviewBot', 'afterPush']
const ALLOWED = 'Allowed keys: "approver" (a GitHub login), "reviewBot" ("greptile" or null), "afterPush" (ignored).'
const invalid = (problem: string) => new Error(`factory/config.json: ${problem}. ${ALLOWED}`)

// Only a file that is not there gives the defaults: one that cannot be read or understood throws, so a mistake in it
// never hands merge approval back to the default approver.
export function readRepoConfig(checkout: string): RepoConfig {
  const file = path.join(checkout, 'factory', 'config.json')
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) return { approver: 'briankeane', reviewBot: REVIEW_BOTS.greptile }
  let config: unknown
  try {
    config = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (error) {
    throw invalid(`cannot be read as JSON (${(error as Error).message})`)
  }
  if (typeof config !== 'object' || config === null || Array.isArray(config)) throw invalid(`must be a JSON object, not ${JSON.stringify(config)}`)
  const unknown = Object.keys(config).find((key) => !KEYS.includes(key))
  if (unknown !== undefined) throw invalid(`unknown key ${JSON.stringify(unknown)}`)
  const { approver = 'briankeane', reviewBot = 'greptile' } = config as { approver?: unknown; reviewBot?: unknown }
  if (typeof approver !== 'string' || !/^\S+$/.test(approver)) throw invalid(`"approver" cannot be ${JSON.stringify(approver)}`)
  if (reviewBot !== 'greptile' && reviewBot !== null) throw invalid(`"reviewBot" cannot be ${JSON.stringify(reviewBot)}`)
  return { approver, reviewBot: reviewBot && REVIEW_BOTS[reviewBot] }
}
