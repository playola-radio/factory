import fs from 'node:fs'

// The known environment friction `factory metrics` looks for, kept in known-signatures.json at the factory repo's root.
export interface Signature {
  id: string
  pattern: RegExp
  // Where the fix belongs.
  fixLocation: 'host' | 'repo' | 'factory'
  fix: string
}

const KEYS = ['id', 'pattern', 'fixLocation', 'fix']
export const FIX_LOCATIONS = ['host', 'repo', 'factory']
export const ID = /^[a-z][a-z0-9-]{1,59}$/
const MAX_FIX = 200

export function readSignatures(file: string): Signature[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (error) {
    throw new Error(`known-signatures.json cannot be read: ${(error as Error).message}`)
  }
  if (!Array.isArray(parsed)) throw new Error('known-signatures.json must be a JSON list.')
  const seen = new Set<string>()
  return parsed.map((value: unknown, index) => {
    const entry = (typeof value === 'object' && value !== null && !Array.isArray(value) ? value : {}) as Record<string, unknown>
    const { id, pattern, fixLocation, fix } = entry
    const wrong = (what: string) => new Error(`known-signatures.json entry ${index} (${typeof id === 'string' ? id : 'no id'}): ${what}`)
    if (entry !== value) throw wrong('it is not an object')
    const extra = Object.keys(entry).find((key) => !KEYS.includes(key))
    if (extra !== undefined) throw wrong(`unknown key "${extra}"`)
    if (typeof id !== 'string' || !ID.test(id)) throw wrong('id must be 2 to 60 lower-case letters, digits and hyphens, starting with a letter')
    if (seen.has(id)) throw wrong('another entry has the same id')
    seen.add(id)
    if (typeof fixLocation !== 'string' || !FIX_LOCATIONS.includes(fixLocation)) throw wrong(`fixLocation must be host, repo or factory, not ${JSON.stringify(fixLocation)}`)
    if (typeof fix !== 'string' || fix.length < 1 || fix.length > MAX_FIX || /[\r\n]/.test(fix)) throw wrong(`fix must be one line of 1 to ${MAX_FIX} characters`)
    if (typeof pattern !== 'string') throw wrong('pattern must be a string')
    try {
      return { id, pattern: new RegExp(pattern), fixLocation: fixLocation as Signature['fixLocation'], fix }
    } catch (error) {
      throw wrong((error as Error).message)
    }
  })
}
