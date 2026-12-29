import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const DEPLOY = path.resolve(import.meta.dirname, '..', 'deploy')
const LABELS = ['com.playola.factory-watch', 'com.playola.factory-updater', 'com.playola.factory-metrics', 'com.playola.factory-score']

// A fake HOME with a recording `launchctl` on PATH that also tracks which jobs are "loaded": bootout of a job
// that is not loaded fails (as the real one does), so the install's `|| true` is actually exercised.
function sandbox(options: { factoryHome?: string; deployDir?: string } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-deploy-'))
  const bin = path.join(home, 'bin')
  const log = path.join(home, 'launchctl.log')
  const state = path.join(home, 'loaded')
  fs.mkdirSync(bin, { recursive: true })
  fs.mkdirSync(state, { recursive: true })
  fs.writeFileSync(path.join(bin, 'launchctl'), [
    '#!/bin/sh',
    'printf "%s\\n" "$*" >> "$LAUNCHCTL_LOG"',
    'case "$1" in',
    '  bootout) label=$(basename "$2"); if [ -e "$LAUNCHCTL_STATE/$label" ]; then rm -f "$LAUNCHCTL_STATE/$label"; exit 0; else exit 1; fi ;;',
    '  bootstrap) label=$(basename "$3" .plist); : > "$LAUNCHCTL_STATE/$label"; exit 0 ;;',
    'esac',
    'exit 0',
    '',
  ].join('\n'))
  fs.chmodSync(path.join(bin, 'launchctl'), 0o755)
  const factoryHome = options.factoryHome ?? path.join(home, '.factory')
  const env = { ...process.env, HOME: home, FACTORY_HOME: factoryHome, PATH: `${bin}:${process.env.PATH}`, LAUNCHCTL_LOG: log, LAUNCHCTL_STATE: state }
  const deployDir = options.deployDir ?? DEPLOY
  const run = (script: string, ...args: string[]) => execFileSync('bash', [path.join(deployDir, script), ...args], { env })
  const plist = (label: string) => path.join(home, 'Library', 'LaunchAgents', `${label}.plist`)
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [])
  return { home, factoryHome, env, run, plist, calls }
}

test('install renders every plist with this machine paths and no leftover tokens', () => {
  const box = sandbox()
  box.run('install-launchd.sh')
  for (const label of LABELS) {
    const contents = fs.readFileSync(box.plist(label), 'utf8')
    assert.doesNotMatch(contents, /__REPO_DIR__|__FACTORY_HOME__/, `${label} still has unrendered tokens`)
    assert.ok(contents.includes(path.resolve(DEPLOY, '..')), `${label} should name the repo dir`)
    assert.ok(contents.includes(box.factoryHome), `${label} should name FACTORY_HOME`)
  }
})

test('every job carries FACTORY_HOME in their environment, including a custom one', () => {
  const custom = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-custom-home-'))
  const box = sandbox({ factoryHome: custom })
  box.run('install-launchd.sh')
  for (const label of LABELS) {
    const contents = fs.readFileSync(box.plist(label), 'utf8')
    assert.match(contents, /<key>EnvironmentVariables<\/key>\s*<dict>\s*<key>FACTORY_HOME<\/key>\s*<string>([^<]+)<\/string>/)
    const value = contents.match(/<key>FACTORY_HOME<\/key>\s*<string>([^<]+)<\/string>/)![1]
    assert.equal(value, custom, `${label} must pass the custom FACTORY_HOME to the job`)
  }
})

test('install boots out each job before loading it, and records every label', () => {
  const box = sandbox()
  box.run('install-launchd.sh')
  const calls = box.calls()
  for (const label of LABELS) {
    const bootout = calls.findIndex((line) => line.startsWith('bootout') && line.includes(label))
    const bootstrap = calls.findIndex((line) => line.startsWith('bootstrap') && line.includes(`${label}.plist`))
    assert.ok(bootout >= 0, `bootout for ${label} should be called`)
    assert.ok(bootstrap >= 0, `bootstrap for ${label} should be called`)
    assert.ok(bootout < bootstrap, `${label} must be booted out before it is bootstrapped`)
  }
})

test('uninstall boots out and removes every plist', () => {
  const box = sandbox()
  box.run('install-launchd.sh')
  box.run('uninstall-launchd.sh')
  for (const label of LABELS) {
    assert.equal(fs.existsSync(box.plist(label)), false, `${label} plist should be gone`)
    assert.ok(box.calls().some((line) => line.startsWith('bootout') && line.includes(label)), `${label} should be booted out`)
  }
})

test('the metrics job runs on Mondays at 08:00 and not when it is loaded', () => {
  const box = sandbox()
  box.run('install-launchd.sh')
  const contents = fs.readFileSync(box.plist('com.playola.factory-metrics'), 'utf8')
  assert.match(contents, /<key>StartCalendarInterval<\/key>\s*<dict>\s*<key>Weekday<\/key>\s*<integer>1<\/integer>\s*<key>Hour<\/key>\s*<integer>8<\/integer>\s*<key>Minute<\/key>\s*<integer>0<\/integer>\s*<\/dict>/)
  assert.doesNotMatch(contents, /RunAtLoad|KeepAlive|StartInterval/)
  assert.ok(contents.includes(`<string>${path.join(DEPLOY, 'run-metrics.sh')}</string>`))
  assert.ok(contents.includes(`<string>${path.join(box.factoryHome, 'metrics.log')}</string>`))
})

test('the score job runs every night at 02:00 and not when it is loaded', () => {
  const box = sandbox()
  box.run('install-launchd.sh')
  const contents = fs.readFileSync(box.plist('com.playola.factory-score'), 'utf8')
  assert.match(contents, /<key>StartCalendarInterval<\/key>\s*<dict>\s*<key>Hour<\/key>\s*<integer>2<\/integer>\s*<key>Minute<\/key>\s*<integer>0<\/integer>\s*<\/dict>/)
  assert.doesNotMatch(contents, /Weekday|RunAtLoad|KeepAlive|StartInterval/)
  assert.ok(contents.includes(`<string>${path.join(DEPLOY, 'run-score.sh')}</string>`))
  assert.equal(contents.split(`<string>${path.join(box.factoryHome, 'score.log')}</string>`).length, 3, 'stdout and stderr both go to score.log')
})

test('installing one job loads it and leaves the others alone', () => {
  const box = sandbox()
  box.run('install-launchd.sh', 'com.playola.factory-score')
  assert.deepEqual(box.calls().map((line) => [line.split(' ')[0], line.match(/com\.playola\.[a-z-]+/)?.[0]]), [
    ['bootout', 'com.playola.factory-score'],
    ['bootstrap', 'com.playola.factory-score'],
  ])
  assert.deepEqual(LABELS.filter((label) => fs.existsSync(box.plist(label))), ['com.playola.factory-score'])
})

test('uninstalling one job removes it and leaves the others alone', () => {
  const box = sandbox()
  box.run('install-launchd.sh')
  const before = box.calls().length
  box.run('uninstall-launchd.sh', 'com.playola.factory-score')
  assert.deepEqual(LABELS.filter((label) => !fs.existsSync(box.plist(label))), ['com.playola.factory-score'])
  assert.deepEqual(box.calls().slice(before).map((line) => line.match(/com\.playola\.[a-z-]+/)?.[0]), ['com.playola.factory-score'])
})

test('an unknown job is refused before any other one is touched', () => {
  const twoInOne = 'com.playola.factory-watch com.playola.factory-updater'
  for (const [script, job] of [['install-launchd.sh', 'nope'], ['uninstall-launchd.sh', 'nope'], ['install-launchd.sh', twoInOne]]) {
    const box = sandbox()
    const run = spawnSync('bash', [path.join(DEPLOY, script), 'com.playola.factory-score', job], { env: box.env, encoding: 'utf8' })
    assert.equal(run.status, 1)
    assert.equal(run.stderr, `unknown job: ${job}\n`)
    assert.deepEqual(box.calls(), [])
    assert.equal(fs.existsSync(path.join(box.home, 'Library')), false)
  }
})

test('install is safe to run twice', () => {
  const box = sandbox()
  box.run('install-launchd.sh')
  box.run('install-launchd.sh')
  assert.equal(fs.existsSync(box.plist('com.playola.factory-watch')), true)
})

test('a repo path with XML-special characters still renders valid plists', () => {
  // Copy the deploy dir under a path containing an ampersand; its parent becomes REPO_DIR.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-amp-'))
  const repoDir = path.join(root, 'a & b')
  const deployDir = path.join(repoDir, 'deploy')
  fs.mkdirSync(deployDir, { recursive: true })
  for (const file of fs.readdirSync(DEPLOY)) fs.copyFileSync(path.join(DEPLOY, file), path.join(deployDir, file))
  const box = sandbox({ deployDir })
  box.run('install-launchd.sh')
  for (const label of LABELS) {
    const target = box.plist(label)
    const contents = fs.readFileSync(target, 'utf8')
    assert.match(contents, /a &amp; b/, `${label} should XML-escape the ampersand`)
    assert.doesNotMatch(contents, /a & b/, `${label} should not leave a raw ampersand in the XML`)
    if (process.platform === 'darwin') execFileSync('plutil', ['-lint', target]) // plutil is macOS-only; throws if the rendered plist is not valid
  }
})

test('the watcher starts with the report token from secrets.env, after the machine env', () => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-run-'))
  fs.mkdirSync(path.join(repoDir, 'deploy'))
  fs.mkdirSync(path.join(repoDir, 'bin'))
  fs.copyFileSync(path.join(DEPLOY, 'run-watch.sh'), path.join(repoDir, 'deploy', 'run-watch.sh'))
  fs.writeFileSync(path.join(repoDir, 'bin', 'factory.ts'), '#!/bin/sh\necho "$1 $FACTORY_REPORT_TOKEN $MARGE_API_URL"\n')
  fs.chmodSync(path.join(repoDir, 'bin', 'factory.ts'), 0o755)
  const factoryHome = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-home-'))
  fs.writeFileSync(path.join(factoryHome, 'env'), 'MARGE_API_URL=http://localhost:8080\nFACTORY_REPORT_TOKEN=from-env\n')
  fs.writeFileSync(path.join(factoryHome, 'secrets.env'), 'FACTORY_REPORT_TOKEN=from-secrets\n')
  const { FACTORY_REPORT_TOKEN: _, MARGE_API_URL: __, ...env } = process.env
  const output = execFileSync('bash', [path.join(repoDir, 'deploy', 'run-watch.sh')], { env: { ...env, FACTORY_HOME: factoryHome }, encoding: 'utf8' })
  assert.equal(output.trim(), 'watch from-secrets http://localhost:8080')
})

test('the metrics job publishes with the machine env, then the secrets', () => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-run-'))
  fs.mkdirSync(path.join(repoDir, 'deploy'))
  fs.mkdirSync(path.join(repoDir, 'bin'))
  fs.copyFileSync(path.join(DEPLOY, 'run-metrics.sh'), path.join(repoDir, 'deploy', 'run-metrics.sh'))
  fs.writeFileSync(path.join(repoDir, 'bin', 'factory.ts'), "console.log(...process.argv.slice(2), process.env.FROM_ENV, process.env.FROM_BOTH)\n")
  const factoryHome = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-home-'))
  fs.writeFileSync(path.join(factoryHome, 'env'), 'FROM_ENV=machine\nFROM_BOTH=machine\n')
  fs.writeFileSync(path.join(factoryHome, 'secrets.env'), 'FROM_BOTH=secret\n')
  const output = execFileSync('bash', [path.join(repoDir, 'deploy', 'run-metrics.sh')], { env: { ...process.env, FACTORY_HOME: factoryHome }, encoding: 'utf8' })
  assert.equal(output.trim(), 'metrics --publish machine secret')
})

test('the score job reads the machine env and never the secrets', () => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-run-'))
  fs.mkdirSync(path.join(repoDir, 'deploy'))
  fs.mkdirSync(path.join(repoDir, 'bin'))
  fs.copyFileSync(path.join(DEPLOY, 'run-score.sh'), path.join(repoDir, 'deploy', 'run-score.sh'))
  fs.writeFileSync(path.join(repoDir, 'bin', 'factory.ts'), 'console.log(...process.argv.slice(2), process.env.FROM_ENV)\n')
  const factoryHome = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-home-'))
  fs.writeFileSync(path.join(factoryHome, 'env'), 'FROM_ENV=machine\n')
  fs.writeFileSync(path.join(factoryHome, 'secrets.env'), 'exit 9\n')
  const output = execFileSync('bash', [path.join(repoDir, 'deploy', 'run-score.sh')], { env: { ...process.env, FACTORY_HOME: factoryHome }, encoding: 'utf8' })
  assert.equal(output.trim(), 'score machine')
})
