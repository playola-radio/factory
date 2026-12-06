import { renderPrompt } from './prompts.ts'
import { DETAIL_LIMIT, MAX_FIX_PROMPT, STEP_TEXT_LIMIT } from './syncRules.ts'

type Scope = 'repo' | 'github'
export interface Requirement { id: string; title: string; description: string; scope: Scope }
export interface Step { title: string; text: string; linkLabel: string; url: string }
export interface Check { requirementId: string; status: 'pass' | 'fail'; detail: string | null; step: Step | null }
export interface RepoFacts {
  repo: string
  base: string
  sha: string
  canPush: boolean
  agentFiles: { name: 'CLAUDE.md' | 'AGENTS.md'; text: string }[]
  hasDemo: boolean
  hasCanvas: boolean
  greptile: boolean
}
type Context = 'watched' | 'add'

const cut = (text: string, limit: number) => (text.length <= limit ? text : `${text.slice(0, limit - 1)}…`)

export function requirements(bot: string): Requirement[] {
  return [
    { id: 'marge_watson_push', title: 'Push access', description: `${cut(bot, 39)} can push branches and open pull requests.`, scope: 'github' },
    { id: 'greptile', title: 'Greptile', description: "Greptile reviews the repo's pull requests.", scope: 'github' },
    { id: 'agent_instructions', title: 'Agent instructions', description: 'A CLAUDE.md or AGENTS.md at the root of the base branch, telling agents how the repo works.', scope: 'repo' },
    { id: 'qa_section', title: 'QA section', description: 'A “## QA” section in CLAUDE.md or AGENTS.md: how to run the tests and the linter, and how to record proof a change works.', scope: 'repo' },
    { id: 'demo_environment', title: 'Demo environment', description: 'factory/DEMO.md: one command that brings up a safe demo of the app that agents record their proof against.', scope: 'repo' },
    { id: 'design_canvas', title: 'Design canvas', description: 'A design/*.pen canvas, where feature designs draw their screens.', scope: 'repo' },
  ]
}

const pass = (requirementId: string): Check => ({ requirementId, status: 'pass', detail: null, step: null })
const fail = (requirementId: string, detail: string, step: Step | null = null): Check => ({
  requirementId,
  status: 'fail',
  detail: cut(detail, DETAIL_LIMIT),
  step: step && { ...step, text: cut(step.text, STEP_TEXT_LIMIT) },
})

function pushStep(repo: string, bot: string, context: Context): Step {
  const login = cut(bot, 39)
  const next = context === 'add' ? 'check again' : 'wait for the next check'
  return {
    title: `Give ${login} write access`,
    text: `Settings → Collaborators and teams → Add people → ${login}, role Write. Then ${next}.`,
    linkLabel: 'Open collaborator settings',
    url: `https://github.com/${repo}/settings/access`,
  }
}

function pushCheck(facts: RepoFacts, bot: string, context: Context): Check {
  if (facts.canPush) return pass('marge_watson_push')
  return fail('marge_watson_push', `${cut(bot, 39)} has read access only.`, pushStep(facts.repo, bot, context))
}

export function lostAccessCheck(repo: string, bot: string): Check {
  return fail('marge_watson_push', `${cut(bot, 39)} can't see this repo.`, pushStep(repo, bot, 'watched'))
}

function greptileCheck(facts: RepoFacts, context: Context): Check {
  if (facts.greptile) return pass('greptile')
  const reviewed = "Greptile hasn't reviewed a pull request here yet."
  const next = context === 'add' ? 'check again and tick “Greptile is installed”' : 'it passes once Greptile reviews a pull request here'
  return fail('greptile', context === 'add' ? `You didn't tick “Greptile is installed”, and ${reviewed}` : reviewed, {
    title: 'Install Greptile on this repo',
    text: `In Greptile → Repositories, add ${facts.repo}. Then ${next}.`,
    linkLabel: 'Open Greptile',
    url: 'https://app.greptile.com/repositories',
  })
}

function qaSection(text: string): string | null {
  let fence: { char: string; len: number } | null = null
  let kept: string[] | null = null
  for (const line of text.split('\n')) {
    const open = !fence && line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/)
    const close = fence && line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/)
    if (open && (open[1][0] === '~' || !open[2].includes('`'))) {
      fence = { char: open[1][0], len: open[1].length }
      if (kept) kept.push(line)
    } else if (close && close[1][0] === fence.char && close[1].length >= fence.len) {
      fence = null
      if (kept) kept.push(line)
    } else if (!fence && kept === null && /^##[ \t]+QA\b/.test(line)) {
      kept = []
    } else if (!fence && kept !== null && /^#{1,2}[ \t]/.test(line)) {
      break
    } else if (kept) {
      kept.push(line)
    }
  }
  return kept ? kept.join('\n') : null
}

function qaCheck(facts: RepoFacts): Check {
  const base = cut(facts.base, 80)
  if (facts.agentFiles.length === 0) return fail('qa_section', `No CLAUDE.md or AGENTS.md on ${base}, so no “## QA” section.`)
  const sections = facts.agentFiles.map((file) => ({ name: file.name, section: qaSection(file.text) }))
  const withSection = sections.filter((entry): entry is { name: typeof entry.name; section: string } => entry.section !== null)
  if (withSection.length === 0) return fail('qa_section', `${facts.agentFiles[0].name} on ${base} has no “## QA” section.`)
  const missing = (section: string) => [
    /\btests?\b/i.test(section) ? null : 'run the tests',
    /\blint/i.test(section) ? null : 'run lint',
    /\b(proof|evidence|record)/i.test(section) ? null : 'record proof',
  ].filter((what): what is string => what !== null)
  if (withSection.some((entry) => missing(entry.section).length === 0)) return pass('qa_section')
  const first = withSection[0]
  const phrases = missing(first.section).map((what) => `how to ${what}`)
  const list = phrases.length === 1 ? phrases[0] : `${phrases.slice(0, -1).join(', ')} or ${phrases[phrases.length - 1]}`
  return fail('qa_section', `The “## QA” section in ${first.name} on ${base} doesn't say ${list}.`)
}

function fixPrompt(facts: RepoFacts, failed: string[], bot: string): string | null {
  const needed = requirements(bot).filter((requirement) => requirement.scope === 'repo' && failed.includes(requirement.id)).map((requirement) => requirement.id)
  if (needed.length === 0) return null
  const base = facts.base
  const file = facts.agentFiles.length === 1 && facts.agentFiles[0].name === 'AGENTS.md' ? 'AGENTS.md' : 'CLAUDE.md'
  const items = needed
    .map((id, index) => `${index + 1}. ${renderPrompt(`parts/onboard-${id}`, { file }).replace(/\n/g, '\n   ')}`)
    .join('\n')
  return cut(renderPrompt('onboard-fix', { repo: facts.repo, base, items }), MAX_FIX_PROMPT)
}

export function evaluate(facts: RepoFacts, bot: string, context: Context): { checks: Check[]; fixPrompt: string | null } {
  const base = cut(facts.base, 80)
  const checks = [
    pushCheck(facts, bot, context),
    greptileCheck(facts, context),
    facts.agentFiles.length > 0 ? pass('agent_instructions') : fail('agent_instructions', `No CLAUDE.md or AGENTS.md at the root of ${base}.`),
    qaCheck(facts),
    facts.hasDemo ? pass('demo_environment') : fail('demo_environment', `No factory/DEMO.md on ${base}.`),
    facts.hasCanvas ? pass('design_canvas') : fail('design_canvas', `No design/*.pen canvas on ${base}.`),
  ]
  const failed = checks.filter((check) => check.status === 'fail').map((check) => check.requirementId)
  return { checks, fixPrompt: fixPrompt(facts, failed, bot) }
}
