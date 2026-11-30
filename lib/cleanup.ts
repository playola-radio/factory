import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim()
const gitOk = (dir: string, ...args: string[]) => {
  try {
    git(dir, ...args)
    return true
  } catch {
    return false
  }
}

// Given `docker ps -a` output of "<project>\t<working_dir>" lines, the unique Compose project names whose working_dir
// is exactly `worktree`, first-seen order. Exact match keeps a sibling like "<worktree>-backup" or a nested path from
// being mistaken for this worktree's own stack, so teardown can never reach another build's containers.
export function demoProjectsUnder(worktree: string, psOutput: string): string[] {
  const projects: string[] = []
  for (const line of psOutput.split('\n')) {
    const tab = line.indexOf('\t')
    if (tab === -1) continue
    const project = line.slice(0, tab).trim()
    if (!project || line.slice(tab + 1) !== worktree) continue
    if (!projects.includes(project)) projects.push(project)
  }
  return projects
}

// The factory-owned scratch folder for one PR's agents, kept beside the worktree under the factory home but never
// inside it, so build output there never shows up as uncommitted changes and can be deleted with the worktree.
export function scratchDir(worktreesDir: string, worktree: string): string {
  return path.join(worktreesDir, '.scratch', path.basename(worktree))
}

// True when the branch has commits that are not on its pushed remote branch, so removing it would lose work. Checked
// from the main repo rather than the worktree, so it is still correct when the worktree folder was deleted by hand
// (git keeps the branch ref) — otherwise a missing folder would let `git branch -D` destroy unpushed commits.
function hasUnpushedCommits(repo: string, branch: string, base: string): boolean {
  if (!gitOk(repo, 'rev-parse', '--verify', `refs/heads/${branch}`)) return false
  const head = git(repo, 'rev-parse', `refs/heads/${branch}`)
  // Compare against the branch's own remote tip. When it was never pushed (or was deleted on merge), fall back to the
  // freshly fetched base: a merged branch's HEAD is an ancestor of base, while unmerged, unpushed commits are not.
  let against: string
  if (gitOk(repo, 'fetch', 'origin', branch)) {
    against = git(repo, 'rev-parse', 'FETCH_HEAD')
  } else {
    gitOk(repo, 'fetch', 'origin', base)
    against = `origin/${base}`
  }
  return !gitOk(repo, 'merge-base', '--is-ancestor', head, against)
}

// Removes one PR's worktree, its local branch, and its scratch folder. When the PR has merged its work is in the
// base and removal is always safe; otherwise (abandon) it leaves everything in place and returns false if the branch
// still has commits not on its remote — a squash- or rebase-merged branch would look unpushed, which is why the
// merged caller skips the check. Removal force-clears build junk and returns true.
// Best-effort teardown of every demo Docker stack rooted in `worktree`: its containers, networks and named volumes.
// Run as the worktree is removed, while its compose file still exists. Any docker failure (daemon down, binary absent,
// one project's teardown failing) is logged and swallowed, so a dead or missing docker never blocks worktree removal.
export function tearDownDemoStacks(worktree: string): void {
  try {
    const ps = execFileSync(
      'docker',
      ['ps', '-a', '--format', '{{.Label "com.docker.compose.project"}}\t{{.Label "com.docker.compose.project.working_dir"}}'],
      { encoding: 'utf8' },
    )
    for (const project of demoProjectsUnder(worktree, ps)) {
      try {
        execFileSync('docker', ['compose', '-p', project, 'down', '--volumes', '--remove-orphans'], { stdio: 'ignore' })
      } catch (error) {
        console.error(`demo-stack teardown: failed to remove ${project}: ${(error as Error).message}`)
      }
    }
  } catch (error) {
    console.error(`demo-stack teardown: could not query docker: ${(error as Error).message}`)
  }
}

export function removeWorktree(repo: string, worktreesDir: string, worktree: string, branch: string, base: string, merged = false): boolean {
  if (!merged && hasUnpushedCommits(repo, branch, base)) return false
  // Tear the worktree's demo Docker stack down before the folder (and its compose file) goes, so it never outlives it.
  tearDownDemoStacks(worktree)
  if (fs.existsSync(worktree)) git(repo, 'worktree', 'remove', '--force', worktree)
  else gitOk(repo, 'worktree', 'prune')
  gitOk(repo, 'branch', '-D', branch)
  fs.rmSync(scratchDir(worktreesDir, worktree), { recursive: true, force: true })
  return true
}

interface WorktreeEntry {
  worktree: string
  branch: string
}

function listWorktrees(repo: string): WorktreeEntry[] {
  const entries: WorktreeEntry[] = []
  let current = ''
  for (const line of git(repo, 'worktree', 'list', '--porcelain').split('\n')) {
    if (line.startsWith('worktree ')) current = line.slice('worktree '.length)
    else if (line.startsWith('branch ')) entries.push({ worktree: current, branch: line.slice('branch refs/heads/'.length) })
  }
  return entries
}

// Removes every worktree of a design when it is abandoned, keeping any that still hold unpushed commits.
export function removeDesignWorktrees(repo: string, worktreesDir: string, design: string, base: string): { removed: string[]; kept: string[] } {
  const prefix = `factory/${design}/`
  // Git lists worktrees by their canonical path, so match against the canonical worktrees dir and require a real
  // directory boundary (not a bare string prefix, which would also match a sibling like `<dir>-backup`). Don't
  // realpath the worktree itself — the folder may have been deleted by hand, and git still lists its branch.
  const home = fs.existsSync(worktreesDir) ? fs.realpathSync(worktreesDir) : worktreesDir
  const removed: string[] = []
  const kept: string[] = []
  for (const { worktree, branch } of listWorktrees(repo)) {
    if (!branch.startsWith(prefix) || !worktree.startsWith(home + path.sep)) continue
    ;(removeWorktree(repo, worktreesDir, worktree, branch, base) ? removed : kept).push(branch)
  }
  return { removed, kept }
}
