// RFC-631: backend frontend+doc contract test fast path executed when a push/PR modifies
// only `packages/frontend/**` (and/or docs-only Markdown files), mirroring `test-frontend`.
// Zero third-party dependencies: runs directly under Bun using `node:*` and `./backend-shared-pool`.
//
// Completeness against ALL `packages/backend/tests/**/*.{test,spec}.ts` (including transitive
// local helpers and symbol-aware frontend inspections) and exact sync with `.github/workflows/ci.yml:docs-fast-gate`
// are locked by `packages/backend/tests/architecture/rfc629-ci-optimization-invariants.test.ts`.
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { partitionSharedBatchFiles } from './backend-shared-pool'

/**
 * Backend test files (tracked on HEAD) that import, read, walk, or assert against
 * `packages/frontend/**` (directly or via local helpers / multi-package symbols).
 */
export const BACKEND_FRONTEND_CONTRACT_TESTS = Object.freeze([
  'packages/backend/tests/agent-multi-grep-guard.test.ts',
  'packages/backend/tests/architecture/rfc317-architecture-ledgers.test.ts',
  'packages/backend/tests/architecture/rfc317-guard-corpus-floor.test.ts',
  'packages/backend/tests/architecture/rfc317-guard-negative-fixture.test.ts',
  'packages/backend/tests/architecture/rfc317-prompt-fencing-adoption.test.ts',
  'packages/backend/tests/architecture/rfc317-registry-reverse-completeness.test.ts',
  'packages/backend/tests/architecture/rfc317-stale-assertion-invariants.test.ts',
  'packages/backend/tests/architecture/rfc319-route-coverage.test.ts',
  'packages/backend/tests/architecture/rfc319-ui-sweep-coverage.test.ts',
  'packages/backend/tests/architecture/rfc359-w5-t19c-startup-sequence.test.ts',
  'packages/backend/tests/architecture/rfc371-v2-observation-boundaries.test.ts',
  'packages/backend/tests/architecture/rfc376-report.test.ts',
  'packages/backend/tests/architecture/rfc376-structural-guards.test.ts',
  'packages/backend/tests/architecture/rfc629-ci-optimization-invariants.test.ts',
  'packages/backend/tests/architecture/rfc629-shared-program-guards.test.ts',
  'packages/backend/tests/depcheck-gate.test.ts',
  'packages/backend/tests/intent-teaching-registry.test.ts',
  'packages/backend/tests/no-nul-bytes-in-source.test.ts',
  'packages/backend/tests/rfc064-source-grep-guards.test.ts',
  'packages/backend/tests/rfc074-prc-cci-retirement.test.ts',
  'packages/backend/tests/rfc145-error-message-machine-read-guard.test.ts',
  'packages/backend/tests/rfc146-kind-predicate-guard.test.ts',
  'packages/backend/tests/rfc147-system-channel-ports.test.ts',
  'packages/backend/tests/rfc165-banned-locks.test.ts',
  'packages/backend/tests/rfc199-starter-validator-golden.test.ts',
  'packages/backend/tests/rfc200-source-lock.test.ts',
  'packages/backend/tests/rfc202-source-locks.test.ts',
  'packages/backend/tests/rfc217-architecture-locks.test.ts',
  'packages/backend/tests/rfc254-file-url-pathname-guard.test.ts',
  'packages/backend/tests/rfc271-ac-coverage.test.ts',
  'packages/backend/tests/rfc271-capability-removal.test.ts',
  'packages/backend/tests/rfc276-runtime-hardening-deprecation.test.ts',
  'packages/backend/tests/rfc285-b5-stale-code-unification.test.ts',
  'packages/backend/tests/rfc292-trigger-source-locks.test.ts',
  'packages/backend/tests/rfc305-architecture-lock.test.ts',
  'packages/backend/tests/rfc308-source-cutover.test.ts',
  'packages/backend/tests/rfc310-ac-evidence-index.test.ts',
  'packages/backend/tests/rfc310-digital-employee-os-architecture.test.ts',
  'packages/backend/tests/rfc333-human-gate-source-locks.test.ts',
  'packages/backend/tests/rfc349-functional-evidence.test.ts',
  'packages/backend/tests/rfc370-committed-architecture-source.test.ts',
  'packages/backend/tests/rfc471-development-delivery-code-host-bridge.test.ts',
  'packages/backend/tests/rfc472-auth-session-facade-retirement.test.ts',
  'packages/backend/tests/rfc473-execution-outcome-and-resource-sessions.test.ts',
  'packages/backend/tests/rfc474-entry-adapter-bootstrap-assembly.test.ts',
  'packages/backend/tests/rfc475-commit-push-owner-split.test.ts',
  'packages/backend/tests/rfc476-task-delete-and-review-queue-owners.test.ts',
  'packages/backend/tests/rfc477-rollback-limits-launch-preflight-owners.test.ts',
  'packages/backend/tests/rfc478-task-service-retirement.test.ts',
  'packages/backend/tests/rfc578-release-registry-http-surface.test.ts',
  'packages/backend/tests/rfc624-test-execution-contracts.test.ts',
  'packages/backend/tests/rfc627-ci-change-classification.test.ts',
  'packages/backend/tests/root-test-entrypoint.test.ts',
  'packages/backend/tests/route-error-code-coverage.test.ts',
  'packages/backend/tests/test-suite-policy.test.ts',
] as const)

/**
 * Backend doc-contract test files kept in exact sync with `.github/workflows/ci.yml:docs-fast-gate`,
 * ensuring mixed `frontend + docs` commits never skip any documentation contract guard.
 */
export const BACKEND_DOC_CONTRACT_TESTS = Object.freeze([
  'packages/backend/tests/architecture/rfc294-design-parity.test.ts',
  'packages/backend/tests/architecture/rfc317-architecture-ledgers.test.ts',
  'packages/backend/tests/architecture/rfc317-stale-assertion-invariants.test.ts',
  'packages/backend/tests/architecture/rfc326-review-tool-route-guard.test.ts',
  'packages/backend/tests/architecture/rfc546-module-singleton-exceptions.test.ts',
  'packages/backend/tests/docs-implementation-parity.test.ts',
  'packages/backend/tests/docs-node-kind-coverage.test.ts',
  'packages/backend/tests/docs-runbook-command-guard.test.ts',
  'packages/backend/tests/review-dispatch-cci.test.ts',
  'packages/backend/tests/rfc-index-status-drift.test.ts',
  'packages/backend/tests/rfc254-windows-e2e-exclusions.test.ts',
  'packages/backend/tests/rfc271-ac-coverage.test.ts',
  'packages/backend/tests/rfc276-runtime-hardening-deprecation.test.ts',
  'packages/backend/tests/rfc284-env-flags-registry.test.ts',
  'packages/backend/tests/rfc310-ac-evidence-index.test.ts',
  'packages/backend/tests/rfc321-repository-publication-ratchet.test.ts',
  'packages/backend/tests/rfc349-functional-evidence.test.ts',
  'packages/backend/tests/rfc473-execution-outcome-and-resource-sessions.test.ts',
  'packages/backend/tests/rfc474-entry-adapter-bootstrap-assembly.test.ts',
  'packages/backend/tests/rfc475-commit-push-owner-split.test.ts',
  'packages/backend/tests/rfc476-task-delete-and-review-queue-owners.test.ts',
  'packages/backend/tests/rfc477-rollback-limits-launch-preflight-owners.test.ts',
  'packages/backend/tests/rfc478-task-service-retirement.test.ts',
] as const)

/** Deduplicated sorted union of frontend and documentation contract tests. */
export const BACKEND_FRONTEND_FAST_PATH_TESTS: readonly string[] = Object.freeze(
  [...new Set([...BACKEND_FRONTEND_CONTRACT_TESTS, ...BACKEND_DOC_CONTRACT_TESTS])].sort((a, b) =>
    a.localeCompare(b),
  ),
)

export interface RunBackendFrontendContractArgs {
  seed?: string
}

export interface ContractFastPathChannelCommand {
  readonly channel: 'shared' | 'isolated'
  readonly files: readonly string[]
  readonly args: readonly string[]
}

export function parseRunBackendFrontendContractArgs(
  args: readonly string[],
): RunBackendFrontendContractArgs {
  let seed: string | undefined
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!
    if (arg === '--seed') {
      const value = args[++index]
      if (!value) throw new Error('Missing value for --seed')
      seed = value
    } else if (arg.startsWith('--seed=')) {
      const value = arg.slice('--seed='.length)
      if (!value) throw new Error('Missing value for --seed')
      seed = value
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }
  return { seed }
}

export function buildContractFastPathCommands(
  files: readonly string[] = BACKEND_FRONTEND_FAST_PATH_TESTS,
  options?: { seed?: string },
): {
  shared: string[]
  isolated: string[]
  commands: ContractFastPathChannelCommand[]
} {
  if (files.length === 0) {
    throw new Error('BACKEND_FRONTEND_FAST_PATH_TESTS must not be empty')
  }
  const { shared, isolated } = partitionSharedBatchFiles(files)
  const seedFlags = options?.seed ? ['--randomize', `--seed=${options.seed}`] : []
  const commands: ContractFastPathChannelCommand[] = []
  if (shared.length > 0) {
    commands.push({
      channel: 'shared',
      files: shared,
      args: ['bun', 'test', ...seedFlags, ...shared],
    })
  }
  if (isolated.length > 0) {
    commands.push({
      channel: 'isolated',
      files: isolated,
      args: ['bun', 'test', '--isolate', ...seedFlags, ...isolated],
    })
  }
  return { shared, isolated, commands }
}

export interface RunBackendFrontendContractOptions {
  repoRoot?: string
  files?: readonly string[]
  seed?: string
  env?: Record<string, string | undefined>
  spawnChannel?: (
    command: ContractFastPathChannelCommand,
    cwd: string,
    env: Record<string, string | undefined>,
  ) => Promise<number>
}

async function defaultSpawnChannel(
  command: ContractFastPathChannelCommand,
  cwd: string,
  env: Record<string, string | undefined>,
): Promise<number> {
  const proc = Bun.spawn([...command.args], {
    cwd,
    env: env as Record<string, string>,
    stdin: 'inherit',
    stdout: 'inherit',
    stderr: 'inherit',
  })
  return proc.exited
}

export async function runBackendFrontendContractTests(
  options: RunBackendFrontendContractOptions = {},
): Promise<number> {
  const repoRoot = options.repoRoot ?? resolve(import.meta.dir, '../..')
  const files = options.files ?? BACKEND_FRONTEND_FAST_PATH_TESTS
  const missing = files.filter((file) => !existsSync(resolve(repoRoot, file)))
  if (missing.length > 0) {
    throw new Error(`Missing backend frontend-contract test file(s):\n- ${missing.join('\n- ')}`)
  }
  const plan = buildContractFastPathCommands(files, { seed: options.seed })
  const baseEnv = options.env ?? process.env
  const env: Record<string, string | undefined> = {
    ...baseEnv,
    AW_TEST_PROVIDERS: baseEnv.AW_TEST_PROVIDERS ?? 'sqlite',
  }
  const spawnChannel = options.spawnChannel ?? defaultSpawnChannel
  console.log(
    `Running ${files.length} backend frontend+doc contract tests (shared=${plan.shared.length}, isolated=${plan.isolated.length})...`,
  )
  for (const command of plan.commands) {
    const exitCode = await spawnChannel(command, repoRoot, env)
    if (exitCode !== 0) return exitCode
  }
  return 0
}

if (import.meta.main) {
  const { seed } = parseRunBackendFrontendContractArgs(process.argv.slice(2))
  const exitCode = await runBackendFrontendContractTests({ seed })
  if (exitCode !== 0) process.exit(exitCode)
}
