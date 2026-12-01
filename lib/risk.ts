import type { RepoConfig, RiskFactor } from './repoConfig.ts'

export const BUILTIN_MIGRATION_FACTOR: RiskFactor = { name: 'database migration', paths: ['**/migrations/**'] }

function globToRegExp(glob: string): RegExp {
  let re = ''
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]
    if (c === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') {
          re += '(?:.*/)?'
          i += 2
        } else {
          re += '.*'
          i++
        }
      } else re += '[^/]*'
    } else if (c === '?') re += '[^/]'
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${re}$`)
}

export function globMatches(filePath: string, glob: string): boolean {
  return globToRegExp(glob).test(filePath)
}

export function effectiveRiskFactors(config: RepoConfig): RiskFactor[] {
  return [BUILTIN_MIGRATION_FACTOR, ...config.riskFactors]
}

export function riskFactorsTripped(paths: string[], factors: RiskFactor[]): RiskFactor[] {
  return factors.filter((f) => f.paths.some((glob) => paths.some((p) => globMatches(p, glob))))
}
