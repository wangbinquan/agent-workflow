// RFC-359 AC7: current green -> exact historical regressions red -> current green.
// Only Bun/Node builtins are used by this runner. The subprocess preload replaces
// real exports in memory; all selected tests use their existing real DB harness.
// Usage: bun scripts/rfc359-p0-mutations.ts --providers sqlite,postgresql
//        --output-dir test-results/rfc359-p0-mutations
import { join } from 'node:path'
import {
  DEFAULT_REPOSITORY_ROOT,
  PHASES,
  parseOptions,
  runP0Mutations,
  sourceFiles,
  validatePhaseLog,
  type ExpectedFailure,
  type P0MutationRunSummary,
  type Phase,
  type PhaseLogVerdict,
  type PhaseRunResult,
  type Provider,
  type TestCase,
} from './ci/rfc359-p0-mutations-core'

export {
  DEFAULT_REPOSITORY_ROOT,
  PHASES,
  parseOptions,
  runP0Mutations,
  sourceFiles,
  validatePhaseLog,
  type ExpectedFailure,
  type P0MutationRunSummary,
  type Phase,
  type PhaseLogVerdict,
  type PhaseRunResult,
  type Provider,
  type TestCase,
}

async function main(): Promise<void> {
  const { providers, outputDir, concurrency } = parseOptions(process.argv.slice(2))
  const summary = await runP0Mutations({
    providers,
    outputDir,
    concurrency,
    repoRoot: DEFAULT_REPOSITORY_ROOT,
    baseEnv: process.env,
  })
  if (!summary.passed) {
    console.error(`[rfc359-p0] failed; see ${join(outputDir, 'results.json')}`)
    process.exitCode = 1
  } else {
    console.log(`[rfc359-p0] passed; see ${join(outputDir, 'results.json')}`)
  }
}

if (import.meta.main) await main()
