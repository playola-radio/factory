import assert from 'node:assert/strict'
import test from 'node:test'

import type { RepoConfig } from '../lib/repoConfig.ts'
import { BUILTIN_MIGRATION_FACTOR, BUILTIN_RISK_FACTORS, effectiveRiskFactors, globMatches, riskFactorsTripped } from '../lib/risk.ts'

const config = (riskFactors: RepoConfig['riskFactors']): RepoConfig =>
  ({ approver: 'briankeane', autoMerge: true, riskFactors }) as RepoConfig

test('globMatches handles ** across segments', () => {
  assert.equal(globMatches('app/migrations/001.ts', '**/migrations/**'), true)
  assert.equal(globMatches('migrations.md', '**/migrations/**'), false)
  assert.equal(globMatches('app/scheduler/x.ts', 'app/scheduler/**'), true)
  assert.equal(globMatches('app/scheduler.ts', 'app/scheduler/**'), false)
})

test('globMatches * stays within a segment and ? matches one char', () => {
  assert.equal(globMatches('a/b.ts', 'a/*.ts'), true)
  assert.equal(globMatches('a/b/c.ts', 'a/*.ts'), false)
  assert.equal(globMatches('a/b.ts', 'a/?.ts'), true)
  assert.equal(globMatches('a/bc.ts', 'a/?.ts'), false)
  assert.equal(globMatches('a/bxts', 'a/b.ts'), false)
})

test('effectiveRiskFactors puts the universal built-ins first', () => {
  assert.deepEqual(effectiveRiskFactors(config([])), BUILTIN_RISK_FACTORS)
  const repo = { name: 'scheduler', paths: ['app/scheduler/**'], note: 'careful' }
  assert.deepEqual(effectiveRiskFactors(config([repo])), [...BUILTIN_RISK_FACTORS, repo])
})

test('the universal built-ins cover migrations, CI/deploy config, and the factory config', () => {
  assert.ok(BUILTIN_RISK_FACTORS.includes(BUILTIN_MIGRATION_FACTOR))
  const factors = BUILTIN_RISK_FACTORS
  // CI/deploy config
  assert.equal(riskFactorsTripped(['.github/workflows/deploy.yml'], factors).length, 1)
  assert.equal(riskFactorsTripped(['server/.circleci/config.yml'], factors).length, 1)
  assert.equal(riskFactorsTripped(['Dockerfile'], factors).length, 1)
  assert.equal(riskFactorsTripped(['deploy/app.Dockerfile'], factors).length, 1)
  assert.equal(riskFactorsTripped(['render.yaml'], factors).length, 1)
  assert.equal(riskFactorsTripped(['scripts/auto-update.sh'], factors).length, 1)
  assert.equal(riskFactorsTripped(['launchd/com.playola.plist'], factors).length, 1)
  // deploy directory and its scripts/templates
  assert.equal(riskFactorsTripped(['deploy/run-watch.sh'], factors).length, 1)
  assert.equal(riskFactorsTripped(['deploy/install-launchd.sh'], factors).length, 1)
  assert.equal(riskFactorsTripped(['deploy/com.playola.factory-watch.plist.template'], factors).length, 1)
  // factory control plane: config and the evidence executable the build runs
  assert.equal(riskFactorsTripped(['factory/config.json'], factors).length, 1)
  assert.equal(riskFactorsTripped(['factory/evidence'], factors).length, 1)
  assert.equal(riskFactorsTripped(['server/factory/evidence/record.sh'], factors).length, 1)
  // but an ordinary source file trips nothing
  assert.equal(riskFactorsTripped(['server/src/index.ts'], factors).length, 0)
  // and the churny design folders the factory moves on every PR are not blanket-flagged
  assert.equal(riskFactorsTripped(['factory/done/001-x/plan.md'], factors).length, 0)
  assert.equal(riskFactorsTripped(['factory/ready/002-y/design.md'], factors).length, 0)
})

test('riskFactorsTripped returns the factors whose globs match a path', () => {
  const repo = { name: 'scheduler', paths: ['app/scheduler/**'], note: 'careful' }
  const factors = effectiveRiskFactors(config([repo]))
  assert.deepEqual(riskFactorsTripped(['db/migrations/1.ts'], factors), [BUILTIN_MIGRATION_FACTOR])
  assert.deepEqual(riskFactorsTripped(['app/scheduler/x.ts'], factors), [repo])
  assert.equal(riskFactorsTripped(['app/scheduler/x.ts'], factors)[0].note, 'careful')
  assert.deepEqual(riskFactorsTripped(['README.md'], factors), [])
})

test('a leading **/ also matches the repo root', () => {
  assert.equal(globMatches('migrations/001.ts', '**/migrations/**'), true)
})

test('** matches a path containing a newline (git -z preserves newlines in names)', () => {
  assert.equal(globMatches('migrations/a\nb.sql', '**/migrations/**'), true)
})
