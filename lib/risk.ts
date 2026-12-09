import type { RepoConfig, RiskFactor } from './repoConfig.ts'

export const BUILTIN_MIGRATION_FACTOR: RiskFactor = {
  name: 'database migration',
  paths: ['**/migrations/**', '**/alembic/versions/**'],
  note: 'A database migration; the owner reviews these.',
}

// Changes to how code is built, tested, or shipped are high-risk in any repo. Globs are deliberately broad (basename
// patterns carry a leading **/ so they match in subdirectories, and Dockerfile variants are caught by *Dockerfile*),
// fail-safe toward over-matching a config file rather than missing a deploy path.
export const BUILTIN_CI_DEPLOY_FACTOR: RiskFactor = {
  name: 'CI or deploy configuration',
  paths: [
    '**/.github/**',
    '**/.circleci/**',
    '**/*Dockerfile*',
    '**/docker-compose.yml',
    '**/docker-compose.yaml',
    '**/compose.yml',
    '**/compose.yaml',
    '**/render.yaml',
    '**/render.yml',
    '**/fly.toml',
    '**/fly.*.toml',
    '**/Procfile',
    '**/*.plist*',
    '**/deploy/**',
    '**/auto-update.sh',
    '**/app.json',
  ],
  note: 'Changes how code is built, tested, or deployed.',
}

// The factory's own control config: a PR that weakens the approver, autoMerge, or riskFactors must never auto-merge,
// or a PR could loosen the gate judging it. Narrow to the file itself — not factory/**, which markDesignBuilt churns.
export const BUILTIN_FACTORY_CONFIG_FACTOR: RiskFactor = {
  name: 'factory control plane',
  // The gate's own config, and the `factory/evidence` executable the build runs — narrow to these, not factory/**,
  // which markDesignBuilt churns (factory/ready -> factory/done on every final PR).
  paths: ['**/factory/config.json', '**/factory/evidence', '**/factory/evidence/**'],
  note: "Changes the factory's own merge gate or the evidence script the build runs.",
}

export const BUILTIN_RISK_FACTORS: RiskFactor[] = [BUILTIN_MIGRATION_FACTOR, BUILTIN_CI_DEPLOY_FACTOR, BUILTIN_FACTORY_CONFIG_FACTOR]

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
  // The `s` flag makes `.` (and so `*`/`**`) match a newline too: `git diff -z` keeps literal newlines in a filename,
  // and without it a risky path like "migrations/a\nb.sql" would slip past `**/migrations/**` as low-risk.
  return new RegExp(`^${re}$`, 's')
}

export function globMatches(filePath: string, glob: string): boolean {
  return globToRegExp(glob).test(filePath)
}

export function effectiveRiskFactors(config: RepoConfig): RiskFactor[] {
  return [...BUILTIN_RISK_FACTORS, ...config.riskFactors]
}

export function riskFactorsTripped(paths: string[], factors: RiskFactor[]): RiskFactor[] {
  return factors.filter((f) => f.paths.some((glob) => paths.some((p) => globMatches(p, glob))))
}
