import assert from 'node:assert/strict'
import test from 'node:test'

import type { RepoConfig } from '../lib/repoConfig.ts'
import { BUILTIN_MIGRATION_FACTOR, effectiveRiskFactors, globMatches, riskFactorsTripped } from '../lib/risk.ts'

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

test('effectiveRiskFactors puts the built-in migration factor first', () => {
  assert.deepEqual(effectiveRiskFactors(config([])), [BUILTIN_MIGRATION_FACTOR])
  const repo = { name: 'scheduler', paths: ['app/scheduler/**'], note: 'careful' }
  assert.deepEqual(effectiveRiskFactors(config([repo])), [BUILTIN_MIGRATION_FACTOR, repo])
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
