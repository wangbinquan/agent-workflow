// RFC-631 / RFC-632: backend frontend+doc contract test fast path executed when a push/PR modifies
// only `packages/frontend/**` (and/or docs-only Markdown files), mirroring `test-frontend`.
// Zero third-party dependencies: runs directly under Bun using `node:*`, `./backend-shards`,
// and `./backend-shared-pool`.
//
// Completeness against ALL `packages/backend/tests/**/*.{test,spec}.ts` (including transitive
// local helpers and symbol-aware frontend inspections) and exact sync with `.github/workflows/ci.yml:docs-fast-gate`
// are locked by `packages/backend/tests/architecture/rfc629-ci-optimization-invariants.test.ts`.
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir, totalmem } from 'node:os'
import { join, resolve } from 'node:path'
import { loadBackendTimingWeights } from './backend-shards'
import type { BackendContractScope } from './classify-ci-changes'
import {
  LOW_MEMORY_RUNNER_BYTES,
  partitionBackendCoreExecutionChannels,
  type BackendCorePoolChannel,
} from './run-backend-shard'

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
  'packages/backend/tests/rfc377-util-git-leaf-lock.test.ts',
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
  'packages/backend/tests/rfc632-ci-parallel-and-acceleration.test.ts',
  'packages/backend/tests/rfc634-ci-pg-tmpfs-scheduler-vitest-e2e-and-tiering.test.ts',
  'packages/backend/tests/rfc635-ci-e2e-lpt-backend-pool-pg-smart-reset-toolchain-and-tiering.test.ts',
  'packages/backend/tests/rfc691-ci-deep-consolidation.test.ts',
  'packages/backend/tests/rfc696-ci-wave2-consolidation.test.ts',
  'packages/backend/tests/rfc700-ci-wave3-consolidation.test.ts',
  'packages/backend/tests/rfc704-ci-wave4-consolidation.test.ts',
  'packages/backend/tests/rfc705-ci-wave5-consolidation.test.ts',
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
  'packages/backend/tests/docs-code-map.test.ts',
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

/**
 * RFC-634 Track B2: backend test files that import, read, walk, or assert against `e2e/` or
 * `playwright*.config.ts` (directly or via local helpers), locked bidirectionally by
 * `packages/backend/tests/architecture/rfc629-ci-optimization-invariants.test.ts`.
 */
export const BACKEND_E2E_CONTRACT_TESTS = Object.freeze([
  'packages/backend/tests/api-contract-coverage.test.ts',
  'packages/backend/tests/architecture/rfc319-ci-topology.test.ts',
  'packages/backend/tests/architecture/rfc319-route-coverage.test.ts',
  'packages/backend/tests/architecture/rfc319-ui-sweep-coverage.test.ts',
  'packages/backend/tests/architecture/rfc359-w5-t19c-startup-sequence.test.ts',
  'packages/backend/tests/architecture/rfc376-structural-guards.test.ts',
  'packages/backend/tests/architecture/rfc395-fixture-direct-reads.test.ts',
  'packages/backend/tests/architecture/rfc395-r1-target-dormancy.test.ts',
  'packages/backend/tests/architecture/rfc629-ci-optimization-invariants.test.ts',
  'packages/backend/tests/architecture/rfc735-export-readers.test.ts',
  'packages/backend/tests/ci-e2e-timing-refresh.test.ts',
  'packages/backend/tests/e2e-development-type-ref.test.ts',
  'packages/backend/tests/e2e-release-cli-budget.test.ts',
  'packages/backend/tests/e2e-sqlite-fixture-lock-contention.test.ts',
  'packages/backend/tests/local-gate-runner.test.ts',
  'packages/backend/tests/rfc254-e2e-node-runtime-guard.test.ts',
  'packages/backend/tests/rfc254-file-url-pathname-guard.test.ts',
  'packages/backend/tests/rfc254-windows-e2e-exclusions.test.ts',
  'packages/backend/tests/rfc271-ac-coverage.test.ts',
  'packages/backend/tests/rfc271-capability-removal.test.ts',
  'packages/backend/tests/rfc276-runtime-hardening-deprecation.test.ts',
  'packages/backend/tests/rfc338-soak-timing-gates.test.ts',
  'packages/backend/tests/rfc349-evidence-latency-stats.test.ts',
  'packages/backend/tests/rfc349-postgresql-hosted-evidence.test.ts',
  'packages/backend/tests/rfc395-bfa2-storage-access.test.ts',
  'packages/backend/tests/rfc395-maintenance-soak-dataset.test.ts',
  'packages/backend/tests/rfc395-model-fixtures.test.ts',
  'packages/backend/tests/rfc395-target-model-builders.test.ts',
  'packages/backend/tests/rfc471-development-delivery-code-host-bridge.test.ts',
  'packages/backend/tests/rfc472-auth-session-facade-retirement.test.ts',
  'packages/backend/tests/rfc473-execution-outcome-and-resource-sessions.test.ts',
  'packages/backend/tests/rfc474-entry-adapter-bootstrap-assembly.test.ts',
  'packages/backend/tests/rfc475-commit-push-owner-split.test.ts',
  'packages/backend/tests/rfc476-task-delete-and-review-queue-owners.test.ts',
  'packages/backend/tests/rfc477-rollback-limits-launch-preflight-owners.test.ts',
  'packages/backend/tests/rfc478-task-service-retirement.test.ts',
  'packages/backend/tests/rfc494-development-employee-type-package-out-of-composition-boundary.test.ts',
  'packages/backend/tests/rfc495-development-platform-work-items-out-of-composition-boundary.test.ts',
  'packages/backend/tests/rfc496-development-employee-workspace-out-of-composition-boundary.test.ts',
  'packages/backend/tests/rfc497-development-mission-and-config-operations-out-of-composition-boundary.test.ts',
  'packages/backend/tests/rfc498-development-graph-delivery-bridge-out-of-composition-boundary.test.ts',
  'packages/backend/tests/rfc499-source-control-transport-and-preparation-into-infrastructure-boundary.test.ts',
  'packages/backend/tests/rfc500-integration-development-event-observers-out-of-composition-boundary.test.ts',
  'packages/backend/tests/rfc501-integration-webhook-admission-out-of-composition-boundary.test.ts',
  'packages/backend/tests/rfc502-integration-development-use-cases-out-of-composition-boundary.test.ts',
  'packages/backend/tests/rfc503-intent-use-cases-out-of-composition-boundary.test.ts',
  'packages/backend/tests/rfc504-resource-catalog-use-cases-out-of-composition-boundary.test.ts',
  'packages/backend/tests/rfc505-employee-jobs-disk-report-runtime-snapshots-out-of-composition-boundary.test.ts',
  'packages/backend/tests/rfc506-password-reset-catalog-actor-binding-out-of-composition-boundary.test.ts',
  'packages/backend/tests/rfc507-graph-development-evidence-acceptance-out-of-composition-boundary.test.ts',
  'packages/backend/tests/rfc508-delivery-pipeline-evidence-mr-facts-out-of-composition-boundary.test.ts',
  'packages/backend/tests/rfc509-development-automation-composition-remainder-boundary.test.ts',
  'packages/backend/tests/rfc510-task-execution-port-completeness-checks-out-of-composition-boundary.test.ts',
  'packages/backend/tests/rfc511-source-control-port-completeness-checks-out-of-composition-boundary.test.ts',
  'packages/backend/tests/rfc512-source-control-repository-mirror-use-cases-out-of-composition-boundary.test.ts',
  'packages/backend/tests/rfc513-code-history-and-package-recovery-throws-out-of-composition-boundary.test.ts',
  'packages/backend/tests/rfc514-task-execution-composition-try-throw-out-boundary.test.ts',
  'packages/backend/tests/rfc516-module-root-runtime-logic-out-boundary.test.ts',
  'packages/backend/tests/rfc517-module-root-runtime-logic-out-boundary.test.ts',
  'packages/backend/tests/rfc519-hosted-implementations-out-of-composition-boundary.test.ts',
  'packages/backend/tests/rfc550-public-unconsumed-sweep-lock.test.ts',
  'packages/backend/tests/rfc551-public-unconsumed-sweep-lock.test.ts',
  'packages/backend/tests/rfc615-ci-calculation-admission.test.ts',
  'packages/backend/tests/rfc624-test-execution-contracts.test.ts',
  'packages/backend/tests/rfc627-ci-change-classification.test.ts',
  'packages/backend/tests/rfc634-ci-pg-tmpfs-scheduler-vitest-e2e-and-tiering.test.ts',
  'packages/backend/tests/rfc635-ci-e2e-lpt-backend-pool-pg-smart-reset-toolchain-and-tiering.test.ts',
  'packages/backend/tests/rfc690-ci-zero-loss-consolidation.test.ts',
  'packages/backend/tests/rfc691-ci-deep-consolidation.test.ts',
  'packages/backend/tests/rfc696-ci-wave2-consolidation.test.ts',
  'packages/backend/tests/rfc700-ci-wave3-consolidation.test.ts',
  'packages/backend/tests/rfc704-ci-wave4-consolidation.test.ts',
  'packages/backend/tests/rfc705-ci-wave5-consolidation.test.ts',
  'packages/backend/tests/root-test-entrypoint.test.ts',
  'packages/backend/tests/route-error-code-coverage.test.ts',
  'packages/backend/tests/test-suite-policy.test.ts',
] as const)

/**
 * RFC-635 Track D4: backend tests referencing visual regression snapshot directories (`*-snapshots/`).
 */
export const BACKEND_VISUAL_CONTRACT_TESTS = Object.freeze([
  'packages/backend/tests/architecture/rfc319-ui-sweep-coverage.test.ts',
  'packages/backend/tests/architecture/rfc629-ci-optimization-invariants.test.ts',
  'packages/backend/tests/rfc634-ci-pg-tmpfs-scheduler-vitest-e2e-and-tiering.test.ts',
  'packages/backend/tests/rfc635-ci-e2e-lpt-backend-pool-pg-smart-reset-toolchain-and-tiering.test.ts',
] as const)

/**
 * RFC-635 Track D4: backend tests validating `.github/*-test-timings*.json` schemas, planners,
 * and refresh workflows.
 */
export const BACKEND_TIMINGS_CONTRACT_TESTS = Object.freeze([
  'packages/backend/tests/architecture/rfc629-ci-optimization-invariants.test.ts',
  'packages/backend/tests/ci-backend-timing-refresh.test.ts',
  'packages/backend/tests/ci-e2e-timing-refresh.test.ts',
  'packages/backend/tests/rfc615-ci-calculation-admission.test.ts',
  'packages/backend/tests/rfc627-backend-shard-planner.test.ts',
  'packages/backend/tests/rfc627-ci-change-classification.test.ts',
  'packages/backend/tests/rfc631-ci-batch-and-tiering.test.ts',
  'packages/backend/tests/rfc632-ci-parallel-and-acceleration.test.ts',
  'packages/backend/tests/rfc634-ci-pg-tmpfs-scheduler-vitest-e2e-and-tiering.test.ts',
  'packages/backend/tests/rfc635-ci-e2e-lpt-backend-pool-pg-smart-reset-toolchain-and-tiering.test.ts',
  'packages/backend/tests/rfc696-ci-wave2-consolidation.test.ts',
  'packages/backend/tests/rfc700-ci-wave3-consolidation.test.ts',
  'packages/backend/tests/rfc704-ci-wave4-consolidation.test.ts',
  'packages/backend/tests/rfc705-ci-wave5-consolidation.test.ts',
  'packages/backend/tests/root-test-entrypoint.test.ts',
] as const)

function sortedUnion(...lists: readonly (readonly string[])[]): readonly string[] {
  return Object.freeze([...new Set(lists.flat())].sort((a, b) => a.localeCompare(b)))
}

/** Deduplicated sorted union of frontend, documentation, E2E, visual, and timings contract tests. */
export const BACKEND_FRONTEND_FAST_PATH_TESTS: readonly string[] = sortedUnion(
  BACKEND_FRONTEND_CONTRACT_TESTS,
  BACKEND_DOC_CONTRACT_TESTS,
  BACKEND_E2E_CONTRACT_TESTS,
  BACKEND_VISUAL_CONTRACT_TESTS,
  BACKEND_TIMINGS_CONTRACT_TESTS,
)

const VALID_CONTRACT_SCOPES: ReadonlySet<string> = new Set<BackendContractScope>([
  'all',
  'frontend',
  'e2e',
  'visual',
  'timings',
])

export function resolveBackendContractScopeFiles(
  scope: BackendContractScope = 'all',
): readonly string[] {
  switch (scope) {
    case 'all':
      return BACKEND_FRONTEND_FAST_PATH_TESTS
    case 'frontend':
      return sortedUnion(
        BACKEND_FRONTEND_CONTRACT_TESTS,
        BACKEND_DOC_CONTRACT_TESTS,
        BACKEND_VISUAL_CONTRACT_TESTS,
      )
    case 'e2e':
      return sortedUnion(
        BACKEND_E2E_CONTRACT_TESTS,
        BACKEND_DOC_CONTRACT_TESTS,
        BACKEND_TIMINGS_CONTRACT_TESTS,
      )
    case 'visual':
      return sortedUnion(BACKEND_VISUAL_CONTRACT_TESTS, BACKEND_DOC_CONTRACT_TESTS)
    case 'timings':
      return sortedUnion(BACKEND_TIMINGS_CONTRACT_TESTS, BACKEND_DOC_CONTRACT_TESTS)
  }
}

/**
 * Heavy standalone shared-pool contract tests split into individual parallel units
 * when `--workers >= 2` so they overlap with the batched `census.ts` corpus group.
 */
const STANDALONE_HEAVY_SHARED_CONTRACT_FILES: ReadonlySet<string> = new Set([
  'packages/backend/tests/architecture/rfc629-shared-program-guards.test.ts',
  'packages/backend/tests/architecture/rfc629-ci-optimization-invariants.test.ts',
  'packages/backend/tests/test-suite-policy.test.ts',
])

export interface RunBackendFrontendContractArgs {
  seed?: string
  workers?: number
  scope?: BackendContractScope
}

export interface ContractFastPathChannelCommand {
  readonly channel: 'shared' | 'isolated'
  readonly poolChannel: BackendCorePoolChannel
  readonly files: readonly string[]
  readonly args: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  readonly highMemory?: boolean
}

export function parseRunBackendFrontendContractArgs(
  args: readonly string[],
): RunBackendFrontendContractArgs {
  let seed: string | undefined
  let workers = 1
  let scope: BackendContractScope = 'all'

  const parseWorkers = (raw: string | undefined): number => {
    if (raw === undefined || !/^[1-8]$/.test(raw)) {
      throw new Error(`Invalid --workers value '${raw ?? '(missing)'}': expected integer 1..8`)
    }
    return Number(raw)
  }

  const parseScope = (raw: string | undefined): BackendContractScope => {
    if (raw === undefined || !VALID_CONTRACT_SCOPES.has(raw)) {
      throw new Error(
        `Invalid --scope value '${raw ?? '(missing)'}': expected all|frontend|e2e|visual|timings`,
      )
    }
    return raw as BackendContractScope
  }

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
    } else if (arg === '--workers') {
      workers = parseWorkers(args[++index])
    } else if (arg.startsWith('--workers=')) {
      workers = parseWorkers(arg.slice('--workers='.length))
    } else if (arg === '--scope') {
      scope = parseScope(args[++index])
    } else if (arg.startsWith('--scope=')) {
      scope = parseScope(arg.slice('--scope='.length))
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }
  return { seed, workers, scope }
}

export function buildContractFastPathCommands(
  files: readonly string[] = BACKEND_FRONTEND_FAST_PATH_TESTS,
  options?: {
    seed?: string
    workers?: number
    weights?: Readonly<Record<string, number>>
    env?: Record<string, string | undefined>
  },
): {
  shared: string[]
  isolated: string[]
  commands: ContractFastPathChannelCommand[]
} {
  if (files.length === 0) {
    throw new Error('BACKEND_FRONTEND_FAST_PATH_TESTS must not be empty')
  }
  const workers = options?.workers ?? 1
  if (!Number.isInteger(workers) || workers < 1 || workers > 8) {
    throw new Error(`Invalid workers count: ${workers}`)
  }
  const baseEnv: Record<string, string | undefined> = options?.env ?? {
    AW_TEST_PROVIDERS: 'sqlite',
  }
  const partitioned = partitionBackendCoreExecutionChannels(files, {
    workers,
    sharedPool: true,
    weights: options?.weights,
    baseEnv,
    splitStandaloneSharedFiles: STANDALONE_HEAVY_SHARED_CONTRACT_FILES,
  })
  const seedFlags = options?.seed ? ['--randomize', `--seed=${options.seed}`] : []
  const multiWorkerTimeoutMs = 15_000

  const commands: ContractFastPathChannelCommand[] = partitioned.units.map((unit) => {
    const timeoutMs =
      workers === 1
        ? unit.timeoutMs
        : unit.timeoutMs !== undefined
          ? Math.max(multiWorkerTimeoutMs, unit.timeoutMs)
          : multiWorkerTimeoutMs
    const timeoutFlags = timeoutMs !== undefined ? [`--timeout=${timeoutMs}`] : []
    const isolateFlags = unit.isolate ? ['--isolate'] : []
    return {
      channel: unit.channel,
      poolChannel: unit.poolChannel,
      files: unit.files,
      args: ['bun', 'test', ...isolateFlags, ...seedFlags, ...timeoutFlags, ...unit.files],
      ...(unit.env ? { env: unit.env } : {}),
      ...(unit.highMemory ? { highMemory: true } : {}),
    }
  })

  return {
    shared: partitioned.shared,
    isolated: partitioned.isolated,
    commands,
  }
}

export interface RunBackendFrontendContractOptions {
  repoRoot?: string
  files?: readonly string[]
  scope?: BackendContractScope
  seed?: string
  workers?: number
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
  buffered: boolean,
): Promise<number> {
  if (!buffered) {
    const proc = Bun.spawn([...command.args], {
      cwd,
      env: env as Record<string, string>,
      stdin: 'inherit',
      stdout: 'inherit',
      stderr: 'inherit',
    })
    return proc.exited
  }
  const startedAt = Date.now()
  const proc = Bun.spawn([...command.args], {
    cwd,
    env: env as Record<string, string>,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  const durationSec = ((Date.now() - startedAt) / 1000).toFixed(1)
  process.stdout.write(
    `\n=== Frontend-contract worker unit (channel=${command.channel}, files=${command.files.length}, exit=${exitCode}, ${durationSec}s) ===\n`,
  )
  if (stdout) process.stdout.write(stdout.endsWith('\n') ? stdout : `${stdout}\n`)
  if (stderr) process.stderr.write(stderr.endsWith('\n') ? stderr : `${stderr}\n`)
  return exitCode
}

export async function runBackendFrontendContractTests(
  options: RunBackendFrontendContractOptions = {},
): Promise<number> {
  const repoRoot = options.repoRoot ?? resolve(import.meta.dir, '../..')
  const scope: BackendContractScope = options.scope ?? 'all'
  const files = options.files ?? resolveBackendContractScopeFiles(scope)
  const workers = options.workers ?? 1
  if (!Number.isInteger(workers) || workers < 1 || workers > 8) {
    throw new Error(`Invalid workers count: ${workers}`)
  }
  const missing = files.filter((file) => !existsSync(resolve(repoRoot, file)))
  if (missing.length > 0) {
    throw new Error(`Missing backend frontend-contract test file(s):\n- ${missing.join('\n- ')}`)
  }
  const baseEnv = options.env ?? process.env
  const env: Record<string, string | undefined> = {
    ...baseEnv,
    AW_TEST_PROVIDERS: baseEnv.AW_TEST_PROVIDERS ?? 'sqlite',
  }
  const weights = workers > 1 ? loadBackendTimingWeights(repoRoot, 'core') : undefined
  const plan = buildContractFastPathCommands(files, {
    seed: options.seed,
    workers,
    weights,
    env,
  })
  const spawnChannel =
    options.spawnChannel ??
    ((command, cwd, workerEnv) => defaultSpawnChannel(command, cwd, workerEnv, workers > 1))
  console.log(
    `Running ${files.length} backend frontend+doc contract tests (shared=${plan.shared.length}, isolated=${plan.isolated.length}, workers=${workers}, units=${plan.commands.length})...`,
  )
  if (workers === 1) {
    for (const command of plan.commands) {
      const commandEnv = command.env ? { ...env, ...command.env } : env
      const exitCode = await spawnChannel(command, repoRoot, commandEnv)
      if (exitCode !== 0) return exitCode
    }
    return 0
  }

  const workRoot = mkdtempSync(join(tmpdir(), 'aw-fe-contract-'))
  try {
    const pending = plan.commands.map((_, idx) => idx)
    const highMemoryLimit = totalmem() < LOW_MEMORY_RUNNER_BYTES ? 1 : 2
    let activeHighMemory = 0
    const waiters: Array<() => void> = []
    const wakeAll = () => {
      while (waiters.length > 0) waiters.shift()!()
    }
    const exitCodes: number[] = Array.from({ length: plan.commands.length }, () => 0)
    const activeWorkers = Math.min(workers, plan.commands.length)
    const runWorker = async (workerIndex: number) => {
      const workerHome = join(workRoot, `w${workerIndex}`, 'home')
      const workerTmp = join(workRoot, `w${workerIndex}`, 'tmp')
      mkdirSync(workerHome, { recursive: true })
      mkdirSync(workerTmp, { recursive: true })
      const workerEnv: Record<string, string | undefined> = {
        ...env,
        AGENT_WORKFLOW_HOME: workerHome,
        AGENT_WORKFLOW_TEST_SHARD_HOME: workerHome,
        AGENT_WORKFLOW_TEST_SHARD_TMP: workerTmp,
        TMPDIR: workerTmp,
        TMP: workerTmp,
        TEMP: workerTmp,
      }
      while (pending.length > 0) {
        const pickPos = pending.findIndex((cmdIdx) => {
          const candidate = plan.commands[cmdIdx]!
          return !(candidate.highMemory && activeHighMemory >= highMemoryLimit)
        })
        if (pickPos === -1) {
          await new Promise<void>((resolveWait) => waiters.push(resolveWait))
          continue
        }
        const idx = pending.splice(pickPos, 1)[0]!
        const command = plan.commands[idx]!
        const acquiredHighMemory = command.highMemory === true
        if (acquiredHighMemory) activeHighMemory++
        if (pending.length === 0) wakeAll()
        try {
          const commandEnv = command.env ? { ...workerEnv, ...command.env } : workerEnv
          exitCodes[idx] = await spawnChannel(command, repoRoot, commandEnv)
        } finally {
          if (acquiredHighMemory) {
            activeHighMemory--
            wakeAll()
          }
        }
      }
    }
    await Promise.all(Array.from({ length: activeWorkers }, (_, idx) => runWorker(idx)))
    return exitCodes.find((code) => code !== 0) ?? 0
  } finally {
    rmSync(workRoot, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  const { seed, workers, scope } = parseRunBackendFrontendContractArgs(process.argv.slice(2))
  const exitCode = await runBackendFrontendContractTests({ seed, workers, scope })
  // process.exit() would drop the unit output still queued on the pipe: the CI log of run 47651674605 kept only the
  // first part of a failed 267-file unit, without its (fail) lines. Set the code and let the process end once it is written.
  if (exitCode !== 0) process.exitCode = exitCode
}
