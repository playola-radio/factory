// Run by hand after a change to the friction rubric, before its version is bumped: grades the runs of an answer key with
// the real outside model, so a person can match what it found to the key. Nothing is recorded or sent.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'

import { checkOptions, gradePr, outsideJudge, SCORER_VERSION } from '../lib/score.ts'
import { readSignatures } from '../lib/signatures.ts'

const USAGE = 'Usage: node bin/calibrate-friction.ts <answer-key.json> <output-folder> [--tier heavy|mid|light]'

async function main() {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: { tier: { type: 'string' } } })
  if (positionals.length !== 2) throw new Error(USAGE)
  const [keyFile, outputDir] = positionals
  const { tier } = checkOptions(values)
  const runsDir = path.join(process.env.FACTORY_HOME || path.join(os.homedir(), '.factory'), 'runs')
  const outsideLog = path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'outside-voice', 'runs.jsonl')
  const deps = {
    // Whoever runs this decides whether it may share the model's quota with a build.
    judge: outsideJudge({ buildRunning: () => false, outsideLog }),
    signatures: readSignatures(path.join(import.meta.dirname, '..', 'known-signatures.json')),
    homeDir: os.homedir(),
    tier,
    version: SCORER_VERSION,
  }
  const { runs } = JSON.parse(fs.readFileSync(keyFile, 'utf8')) as { runs: { id: string; trace: string }[] }
  fs.mkdirSync(outputDir, { recursive: true })
  for (const { id, trace } of runs) {
    try {
      const { score, dropped, compacted } = await gradePr({ files: [path.join(runsDir, trace)] }, deps)
      for (const reason of dropped) console.error(`${id}: ${reason}`)
      fs.writeFileSync(path.join(outputDir, `${id}.compact.txt`), compacted)
      fs.writeFileSync(path.join(outputDir, `${id}.json`), `${JSON.stringify(score.instances, null, 2)}\n`)
      console.log(`${id}: ${score.instances.length} instances, from ${score.grader}`)
    } catch (error) {
      console.error(`${id} failed: ${(error as Error).message}`)
      process.exitCode = 1
    }
  }
}

main().catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})
