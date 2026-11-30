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

// Bound every docker call in teardown so a hung daemon can't wedge cleanup — and with it the build.pid lock — forever.
const DOCKER_TIMEOUT_MS = 2 * 60 * 1000

// Runs `docker <args>` and returns stdout. Injected into tearDownDemoStacks so tests drive matched teardowns without a
// real daemon; the default enforces the timeout above.
export type DockerRun = (args: string[]) => string
const realDocker: DockerRun = (args) => execFileSync('docker', args, { encoding: 'utf8', timeout: DOCKER_TIMEOUT_MS })

// realpathSync, or the path unchanged when it cannot be resolved (e.g. already deleted).
const realpathOr = (p: string) => {
  try {
    return fs.realpathSync(p)
  } catch {
    return p
  }
}

// One demo Compose project rooted in a worktree: its name and the compose files docker recorded for it.
export interface DemoStack {
  project: string
  configFiles: string[]
}

// Given `docker ps -a` output of "<project>\t<working_dir>\t<config_files>" lines (config_files is docker's
// comma-separated list), the demo stacks whose working_dir is exactly `worktree`, first-seen order, deduped by
// project. Exact match keeps a sibling like "<worktree>-backup" or a nested path from being mistaken for this
// worktree's own stack, so teardown can never reach another build's containers. `normalize` canonicalizes a path
// before the compare (identity by default); the teardown passes a realpath resolver, because the merge path holds the
// literal `cd` path docker recorded while the abandon path holds git's symlink-resolved path.
export function demoProjectsUnder(worktree: string, psOutput: string, normalize: (p: string) => string = (p) => p): DemoStack[] {
  const target = normalize(worktree)
  const stacks: DemoStack[] = []
  for (const line of psOutput.split('\n')) {
    const [project, dir, configs = ''] = line.split('\t')
    if (!project?.trim() || dir === undefined || normalize(dir) !== target) continue
    const name = project.trim()
    if (stacks.some((s) => s.project === name)) continue
    stacks.push({ project: name, configFiles: configs.split(',').map((f) => f.trim()).filter(Boolean) })
  }
  return stacks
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

// Best-effort teardown of every demo Docker stack rooted in `worktree`: its containers, networks and named volumes.
// Run as the worktree is removed, while its compose files still exist, and pinned to those files with -f so `down
// --volumes` uses the stack's own volume definitions rather than whatever compose file happens to sit in the cwd. Any
// docker failure (daemon down or hung, binary absent, one project's teardown failing) is logged and swallowed, and the
// bounded timeout on each call keeps a wedged daemon from ever blocking worktree removal.
export function tearDownDemoStacks(worktree: string, run: DockerRun = realDocker): void {
  try {
    const ps = run([
      'ps',
      '-a',
      '--format',
      '{{.Label "com.docker.compose.project"}}\t{{.Label "com.docker.compose.project.working_dir"}}\t{{.Label "com.docker.compose.project.config_files"}}',
    ])
    for (const { project, configFiles } of demoProjectsUnder(worktree, ps, realpathOr)) {
      const files = configFiles.flatMap((f) => ['-f', f])
      try {
        run(['compose', '-p', project, ...files, 'down', '--volumes', '--remove-orphans'])
      } catch (error) {
        console.error(`demo-stack teardown: failed to remove ${project}: ${(error as Error).message}`)
      }
    }
  } catch (error) {
    console.error(`demo-stack teardown: could not query docker: ${(error as Error).message}`)
  }
}

// Removes one PR's worktree, its local branch, and its scratch folder. When the PR has merged its work is in the
// base and removal is always safe; otherwise (abandon) it leaves everything in place and returns false if the branch
// still has commits not on its remote — a squash- or rebase-merged branch would look unpushed, which is why the
// merged caller skips the check. Removal force-clears build junk and returns true.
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
