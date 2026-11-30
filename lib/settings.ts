import fs from 'node:fs'
import path from 'node:path'

// The account that authors the factory's commits, pushes, opens its PRs and replies to reviewers.
export interface GithubActor {
  login: string
  name: string
  email: string
}

export const DEFAULT_ACTOR: GithubActor = { login: 'marge-watson', name: 'Marge', email: '263082108+marge-watson@users.noreply.github.com' }

const FIELDS = ['login', 'name', 'email'] as const
const invalid = (problem: string) => new Error(`settings.json: ${problem}`)
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

// Only a file that is not there, or one that does not name an account, gives the default: a mistake in it throws, so
// the factory never acts as an account its owner did not choose.
export function readSettings(home: string): { githubActor: GithubActor } {
  const file = path.join(home, 'settings.json')
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) return { githubActor: DEFAULT_ACTOR }
  let settings: unknown
  try {
    settings = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (error) {
    throw invalid(`cannot be read as JSON (${(error as Error).message})`)
  }
  if (!isObject(settings)) throw invalid(`must be a JSON object, not ${JSON.stringify(settings)}`)
  const unknown = Object.keys(settings).find((key) => key !== 'githubActor')
  if (unknown !== undefined) throw invalid(`unknown key ${JSON.stringify(unknown)}; the only key is "githubActor"`)
  const actor = settings.githubActor
  if (actor === undefined) return { githubActor: DEFAULT_ACTOR }
  if (!isObject(actor)) throw invalid(`"githubActor" must be an object with "login", "name" and "email", not ${JSON.stringify(actor)}`)
  const extra = Object.keys(actor).find((key) => !FIELDS.some((field) => field === key))
  if (extra !== undefined) throw invalid(`unknown key ${JSON.stringify(`githubActor.${extra}`)}; its keys are "login", "name" and "email"`)
  for (const field of FIELDS) {
    const value = actor[field]
    if (typeof value !== 'string' || value.trim() === '') throw invalid(`"githubActor.${field}" must be a non-empty string, not ${JSON.stringify(value) ?? 'missing'}`)
  }
  return { githubActor: actor as unknown as GithubActor }
}
