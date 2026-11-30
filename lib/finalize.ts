import fs from 'node:fs'
import path from 'node:path'

import { checkPlan, parsePlan, renderPlan, tidyPlan } from './plan.ts'
import type { PlanContent } from './plan.ts'
import { readDesign } from './design.ts'
import { designHash, PLAN_FILE, readPlanBody, recordApprovedPlan } from './readiness.ts'
import type { Design, Finding, Review } from './types.ts'

const ROUNDS_BEFORE_ONLY_P1_BLOCKS = 2

export type FinalizeReport =
  | { state: 'finished'; remainingFindings: Finding[] }
  | { state: 'plan needs fixing'; problems: string[] }
  | { state: 'review found problems'; findings: Finding[] }

export async function finalizePlan(
  repo: string,
  design: Design,
  review: (planText: string) => Promise<Review>,
  earlierRounds = 0,
): Promise<FinalizeReport> {
  const written = readPlanBody(repo, design)
  if (written === null) return { state: 'plan needs fixing', problems: [`${PLAN_FILE} is missing; write it, then finalize.`] }
  let plan: PlanContent
  try {
    plan = tidyPlan(parsePlan(written))
  } catch (error) {
    return { state: 'plan needs fixing', problems: [(error as Error).message] }
  }
  const problems = checkPlan(plan, design)
  if (problems.length > 0) return { state: 'plan needs fixing', problems }

  const reviewedDesign = designHash(repo, design)
  const { findings } = await review(renderPlan(plan, design))
  const currentDesign = readDesign(repo, design.name.slice(0, 3))
  if (designHash(repo, currentDesign) !== reviewedDesign || readPlanBody(repo, currentDesign) !== written) {
    throw new Error('The design or the plan changed while it was being reviewed; run "factory finalize" again.')
  }
  const blocking = earlierRounds < ROUNDS_BEFORE_ONLY_P1_BLOCKS ? ['P1', 'P2'] : ['P1']
  if (findings.some((finding) => blocking.includes(finding.severity))) return { state: 'review found problems', findings }
  recordApprovedPlan(repo, design, plan)
  return { state: 'finished', remainingFindings: findings }
}

const FINDINGS_FILE = 'findings.json'

export function saveReviewFindings(runDir: string, findings: Finding[]): void {
  fs.mkdirSync(runDir, { recursive: true })
  fs.writeFileSync(path.join(runDir, FINDINGS_FILE), JSON.stringify(findings))
}

export function earlierReviews(runsDir: string, repoName: string, designName: string): Finding[][] {
  const prefix = `${repoName}-${designName}-`
  if (!fs.existsSync(runsDir)) return []
  return fs
    .readdirSync(runsDir)
    .filter((name) => name.startsWith(prefix) && /^\d{8}T\d{6}$/.test(name.slice(prefix.length)))
    .sort()
    .map((name) => path.join(runsDir, name, FINDINGS_FILE))
    .filter((file) => fs.existsSync(file))
    .map((file) => JSON.parse(fs.readFileSync(file, 'utf8')) as Finding[])
}

export function describeEarlierReviews(earlier: Finding[][]): string {
  if (earlier.length === 0) return 'None; this is the first review of this plan.'
  return earlier
    .map((findings, index) => {
      const lines = findings.map((finding) => `- ${finding.severity} (${finding.where}): ${finding.problem}`)
      return [`Round ${index + 1}:`, ...(lines.length > 0 ? lines : ['- no findings'])].join('\n')
    })
    .join('\n\n')
}
