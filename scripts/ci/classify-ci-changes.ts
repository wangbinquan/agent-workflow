// RFC-627 / RFC-635: fail-closed CI change classifier against the latest verified green ancestor.
// Zero third-party dependencies: runs directly under Bun in `detect-changes` without `bun install`.
import { spawnSync } from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'
import { isMigrationTierTest, isValidBackendTestPath } from './backend-shards'
import { isKnownPureSqliteBackendTest } from './backend-shared-pool'

export type CiMode = 'docs-only' | 'standard' | 'full'
export type BackendTestMode = 'none' | 'contract' | 'targeted' | 'full'
export type FrontendTestMode = 'none' | 'contract' | 'targeted' | 'full'
export type BackendContractScope = 'all' | 'frontend' | 'e2e' | 'visual' | 'timings'

export const MAX_TARGETED_TEST_FILES = 10

export interface GitCommandResult {
  status: number
  stdout: string
  stderr: string
}

export type CiGitRunner = (args: readonly string[]) => GitCommandResult

export interface CompletedWorkflowRun {
  readonly id: number
  readonly conclusion: string | null
  readonly head_sha: string
  readonly head_repository?: { readonly full_name?: string }
}

export interface ChangeClassificationResult {
  mode: CiMode
  baseSha: string
  linksBaseSha: string
  runBackendFull: boolean
  runFrontendFull: boolean
  runE2e: boolean
  runCrossOsE2e: boolean
  runBackendSrcLint: boolean
  runDepcheck: boolean
  backendTestMode: BackendTestMode
  frontendTestMode: FrontendTestMode
  backendContractScope: BackendContractScope
  targetedBackendTests: readonly string[]
  targetedBackendNeedsPg: boolean
  targetedFrontendTests: readonly string[]
  gitleaksBaseSha: string
  reason: string
  changedCount: number
}

export const MAX_ANCESTOR_DISTANCE = 200
export const MAX_RUN_PAGES = 2
export const RUNS_PER_PAGE = 100
export const INITIAL_RUNS_PER_PAGE = 20

export const DOCS_ONLY_EXACT_PATHS = Object.freeze([
  'STATE.md',
  'CLAUDE.md',
  'AGENTS.md',
  'README.md',
  'README.zh-CN.md',
] as const)

export const DOCS_ONLY_DIR_PREFIXES = Object.freeze(['design/', 'docs/', 'proposal/'] as const)

/**
 * Markdown files under `design/` or `docs/` that are read by code/schema/vitest contract tests
 * outside `docs-fast-gate` and must therefore never take the `docs-only` fast path.
 */
export const DOCS_ONLY_EXCLUDED_PATHS = Object.freeze([
  'design/RFC-395-database-target-schema-rebuild/table-mapping.md',
  'design/RFC-349-postgresql-provider-one-click-migration/schema-contract.md',
  'docs/crewstation-automation.md',
] as const)

/** Exact repository files whose modification always promotes CI to `mode=full`. */
export const FULL_TRIGGER_EXACT_PATHS = Object.freeze([
  'packages/backend/src/main.ts',
  'packages/backend/src/platform/embedded/embeddedFiles.ts',
  'packages/backend/src/platform/embedded/embeddedFiles.generated.ts',
  'packages/backend/src/platform/contracts/migrationDecision.ts',
  'packages/backend/src/platform/contracts/historyRestriction.ts',
  'packages/backend/src/bootstrap/standalone.ts',
  'packages/backend/src/bootstrap/daemonStart.ts',
  'packages/backend/src/bootstrap/deployment.ts',
  'packages/backend/src/bootstrap/commandBootstraps.ts',
  'packages/backend/src/bootstrap/crewstation.ts',
  'packages/backend/src/bootstrap/doctorDiagnostics.ts',
  'packages/backend/src/bootstrap/repositoryBackupPreparation.ts',
  'packages/backend/src/bootstrap/conversionRules.ts',
  'packages/backend/src/bootstrap/persistenceSchema.ts',
  'packages/backend/src/bootstrap/persistenceHead.ts',
  'packages/backend/src/bootstrap/migrate.ts',
  'packages/backend/src/bootstrap/historyRestrictions.ts',
  'packages/backend/src/bootstrap/targetColumnDestinations.json',
  'packages/backend/src/bootstrap/targetSchemaRoster.json',
  'packages/backend/src/bootstrap/daemonProviderBootstrap.ts',
  'packages/backend/src/bootstrap/daemonProviderMigrationAdmission.ts',
  'packages/backend/src/bootstrap/daemonProviderRuntimeRouter.ts',
  'packages/backend/src/bootstrap/daemonProviderSession.ts',
  'packages/backend/src/bootstrap/daemonProviderRuntimeSession.ts',
  'packages/backend/src/bootstrap/daemonProviderRuntimeHandles.ts',
  'packages/backend/src/cli/epochMigration.ts',
  'packages/backend/src/cli/epochMigrationLegacy.ts',
  'packages/backend/src/cli/database.ts',
  'packages/backend/src/cli/dbCompact.ts',
  'packages/backend/src/cli/migrationReport.ts',
  'packages/backend/src/bootstrap/databaseCompaction.ts',
  'packages/backend/src/cli/backup.ts',
  'packages/backend/src/cli/restore.ts',
  'packages/backend/tests/migration-freeze.ts',
  'packages/backend/tests/helpers/eachProvider.ts',
  'packages/backend/tests/helpers/persistenceBaseline.ts',
  'packages/backend/tests/helpers/sqliteDatabase.ts',
  'packages/backend/tests/helpers/testDatabase.ts',
  'packages/backend/tests/helpers/testFixtureCache.ts',
  'packages/backend/tests/helpers/epochMigrationReachability.ts',
  'scripts/schema-history.ts',
  'scripts/rfc359-p0-mutations.ts',
  'scripts/ci/backend-shards.ts',
  'scripts/ci/backend-shared-pool.ts',
  'scripts/ci/classify-ci-changes.ts',
  'scripts/ci/plan-backend-shards.ts',
  'scripts/ci/rfc359-p0-mutations-core.ts',
  'scripts/ci/run-backend-shard.ts',
  'scripts/ci/run-postgresql-gate.ts',
  'scripts/ci/workflow-source.ts',
  '.github/scripts/release-upgrade.ts',
  '.github/scripts/release-upgrade.test.ts',
  'design/RFC-395-database-target-schema-rebuild/table-mapping.md',
  'design/RFC-349-postgresql-provider-one-click-migration/schema-contract.json',
  'design/RFC-349-postgresql-provider-one-click-migration/schema-contract.md',
  '.github/workflows/ci.yml',
  '.github/workflows/ci-work.yml',
  '.github/scripts/ci-postgresql-service.sh',
  'package.json',
  'bun.lock',
  'bunfig.toml',
] as const)

/**
 * RFC-635 Track D4: workflows that stay `mode=standard` (no 8-shard migration matrix).
 * Kept separate from `STANDARD_ONLY_CI_SCRIPTS` to preserve the `scripts/ci/` disk partition invariant.
 */
export const STANDARD_ONLY_NON_MIGRATION_WORKFLOWS = Object.freeze([
  '.github/workflows/backend-full-nightly.yml',
  '.github/workflows/ci-timings.yml',
] as const)

/**
 * RFC-634 Track B3 / RFC-635 Track D4: `scripts/ci/` scripts that do not modify backend migration/PG
 * execution or frontend Vitest contracts (stay `mode=standard`, `runFrontendFull=false`).
 * Any `scripts/ci/` file outside `STANDARD_ONLY_CI_SCRIPTS` fails closed to `mode=full`,
 * and any `scripts/ci/` file outside this subset fails closed to `runFrontendFull=true`.
 */
export const STANDARD_ONLY_NON_FRONTEND_CI_SCRIPTS = Object.freeze([
  'scripts/ci/check-design-links.ts',
  'scripts/ci/compose-backend-timings.ts',
  'scripts/ci/e2e-capability-evidence.ts',
  'scripts/ci/e2e-shards.ts',
  'scripts/ci/e2e-timings-reporter.ts',
  'scripts/ci/plan-e2e-shards.ts',
  'scripts/ci/refresh-backend-timings.ts',
  'scripts/ci/refresh-e2e-timings.ts',
  'scripts/ci/run-backend-file-list.ts',
  'scripts/ci/run-system-mocks-tests.ts',
] as const)

/**
 * RFC-634 Track B3: `scripts/ci/` contract runners that stay `mode=standard` (no migration tier)
 * while still triggering full frontend Vitest (`runFrontendFull=true`).
 */
export const STANDARD_ONLY_FRONTEND_CI_SCRIPTS = Object.freeze([
  'scripts/ci/refresh-frontend-timings.ts',
  'scripts/ci/run-frontend-contract-tests.ts',
  'scripts/ci/run-backend-frontend-contract-tests.ts',
] as const)

export const STANDARD_ONLY_CI_SCRIPTS = Object.freeze([
  ...STANDARD_ONLY_NON_FRONTEND_CI_SCRIPTS,
  ...STANDARD_ONLY_FRONTEND_CI_SCRIPTS,
] as const)

/**
 * RFC-635 Track D4: pure backend `*.test.ts`/`*.spec.ts` files outside `helpers/` and `fixtures/`
 * that are imported by other files; editing them must never take targeted single-file test mode
 * (fails closed to full/standard). Locked by AST guard in `rfc629-ci-optimization-invariants.test.ts`.
 */
export const IMPORTED_BACKEND_TEST_FILES = Object.freeze([
  'packages/backend/tests/rfc395-v2-generic-fixtures.test.ts',
  'packages/backend/tests/rfc626-engine-fixtures.test.ts',
  'packages/backend/tests/rfc626-target-fixtures.test.ts',
] as const)

/**
 * RFC-635 Track D4: pure frontend `*.test.ts(x)`/`*.spec.ts(x)` files imported by other files;
 * editing them must never take targeted test mode. Locked by AST guard in
 * `rfc629-ci-optimization-invariants.test.ts`.
 */
export const IMPORTED_FRONTEND_TEST_FILES: readonly string[] = Object.freeze([] as const)

/**
 * RFC-635 Track D4: backend meta-guard tests that walk or inventory `packages/backend/tests/`.
 * Always executed alongside `targetedBackendTests` in `test-backend-targeted` (and alone when
 * all changed test files were deleted), locked by AST guard in `rfc629-ci-optimization-invariants.test.ts`.
 */
export const BACKEND_TEST_META_GUARD_FILES = Object.freeze([
  'packages/backend/tests/architecture/rfc294-guard-corpus-sharing.test.ts',
  'packages/backend/tests/architecture/rfc349-postgresql-surface-guard.test.ts',
  'packages/backend/tests/architecture/rfc359-w5-postgresql-fake-runtime.test.ts',
  'packages/backend/tests/architecture/rfc359-w5-provider-pair-conformance.test.ts',
  'packages/backend/tests/architecture/rfc359-w5-provider-runtime-exercised.test.ts',
  'packages/backend/tests/architecture/rfc359-w5-t19d-coverage-parity.test.ts',
  'packages/backend/tests/architecture/rfc359-w5-t19f-test-engine-hardcoding.test.ts',
  'packages/backend/tests/architecture/rfc359-w8-capability-pair-conformance.test.ts',
  'packages/backend/tests/architecture/rfc395-fixture-direct-reads.test.ts',
  'packages/backend/tests/architecture/rfc395-fixture-direct-writes.test.ts',
  'packages/backend/tests/architecture/rfc395-r1-target-dormancy.test.ts',
  'packages/backend/tests/architecture/rfc624-migration-reference-guard.test.ts',
  'packages/backend/tests/architecture/rfc629-ci-optimization-invariants.test.ts',
  'packages/backend/tests/no-nul-bytes-in-source.test.ts',
  'packages/backend/tests/release-upgrade-matrix-guards.test.ts',
  'packages/backend/tests/rfc254-file-url-pathname-guard.test.ts',
  'packages/backend/tests/rfc271-ac-coverage.test.ts',
  'packages/backend/tests/rfc287-t1-scheduler-source-lock-inventory.test.ts',
  'packages/backend/tests/rfc395-ci-partitions.test.ts',
  'packages/backend/tests/rfc395-ii-pre-architecture-lock.test.ts',
  'packages/backend/tests/rfc398-split-test-coverage.test.ts',
  'packages/backend/tests/rfc454-services-one-hop-facade-sweep.test.ts',
  'packages/backend/tests/rfc455-resource-package-family.test.ts',
  'packages/backend/tests/rfc456-services-single-owner-placement.test.ts',
  'packages/backend/tests/rfc457-services-platform-mechanisms.test.ts',
  'packages/backend/tests/rfc458-envelope-parser-to-shared.test.ts',
  'packages/backend/tests/rfc459-resource-catalog-owner-name-and-launch-reservation.test.ts',
  'packages/backend/tests/rfc460-shared-ref-resolvers-and-envelope-nonce.test.ts',
  'packages/backend/tests/rfc463-startup-observation-judgments-to-shared.test.ts',
  'packages/backend/tests/rfc466-resource-acl-and-workgroups-facade-retirement.test.ts',
  'packages/backend/tests/rfc467-injection-oracle-relocation.test.ts',
  'packages/backend/tests/rfc468-node-run-mint-split.test.ts',
  'packages/backend/tests/rfc469-thin-services-facade-retirement.test.ts',
  'packages/backend/tests/rfc470-workflow-facades-retirement.test.ts',
  'packages/backend/tests/rfc471-development-delivery-code-host-bridge.test.ts',
  'packages/backend/tests/rfc472-auth-session-facade-retirement.test.ts',
  'packages/backend/tests/rfc473-execution-outcome-and-resource-sessions.test.ts',
  'packages/backend/tests/rfc474-entry-adapter-bootstrap-assembly.test.ts',
  'packages/backend/tests/rfc475-commit-push-owner-split.test.ts',
  'packages/backend/tests/rfc476-task-delete-and-review-queue-owners.test.ts',
  'packages/backend/tests/rfc477-rollback-limits-launch-preflight-owners.test.ts',
  'packages/backend/tests/rfc478-task-service-retirement.test.ts',
  'packages/backend/tests/rfc480-te-collaboration-public-lock.test.ts',
  'packages/backend/tests/rfc493-pure-logic-out-of-infrastructure-boundary.test.ts',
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
  'packages/backend/tests/rfc626-release-upgrade-fixtures.test.ts',
  'packages/backend/tests/rfc627-backend-shard-planner.test.ts',
  'packages/backend/tests/rfc627-ci-change-classification.test.ts',
  'packages/backend/tests/rfc631-ci-batch-and-tiering.test.ts',
  'packages/backend/tests/rfc632-ci-parallel-and-acceleration.test.ts',
  'packages/backend/tests/rfc634-ci-pg-tmpfs-scheduler-vitest-e2e-and-tiering.test.ts',
  'packages/backend/tests/rfc635-ci-e2e-lpt-backend-pool-pg-smart-reset-toolchain-and-tiering.test.ts',
  'packages/backend/tests/rfc690-ci-zero-loss-consolidation.test.ts',
  'packages/backend/tests/rfc691-ci-deep-consolidation.test.ts',
  'packages/backend/tests/rfc696-ci-wave2-consolidation.test.ts',
  'packages/backend/tests/rfc700-ci-wave3-consolidation.test.ts',
  'packages/backend/tests/rfc704-ci-wave4-consolidation.test.ts',
  'packages/backend/tests/rfc705-ci-wave5-consolidation.test.ts',
  'packages/backend/tests/root-test-entrypoint.test.ts',
  'packages/backend/tests/test-suite-policy.test.ts',
] as const)

/**
 * RFC-635 Track D4: non-empty frontend test-harness/meta guards always executed in
 * `test-frontend-targeted` (including when all changed frontend test files were deleted).
 * Locked by AST guard in `rfc629-ci-optimization-invariants.test.ts`.
 */
export const FRONTEND_TEST_META_GUARD_FILES = Object.freeze([
  'packages/frontend/tests/test-harness-isolation.test.ts',
  'packages/frontend/tests/unexpected-network-guard.test.ts',
] as const)

/** Existing directory prefixes whose modification always promotes CI to `mode=full`. */
export const FULL_TRIGGER_DIR_PREFIXES = Object.freeze([
  'packages/backend/src/platform/persistence/',
  'packages/backend/src/platform/content/migration/',
  'packages/backend/src/platform/content/inventory/',
  'packages/backend/src/modules/system-operations/',
  'packages/backend/db/',
  'packages/backend/tests/fixtures/release-upgrade/',
  'packages/backend/tests/fixtures/shipped-migrations/',
  'packages/backend/tests/helpers/releaseUpgrade/',
  'packages/backend/tests/helpers/epoch1Protocol/',
  'scripts/release-upgrade/',
] as const)

/** Filename prefixes (directory + leading filename stem) promoting CI to `mode=full`. */
export const FULL_TRIGGER_FILE_PREFIXES = Object.freeze([
  'packages/backend/src/bootstrap/epochMigration',
  'packages/backend/src/bootstrap/autoUpgrade',
  'packages/backend/tests/release-upgrade',
  'packages/backend/tests/helpers/epoch2',
] as const)

/** Regex patterns promoting CI to `mode=full`. */
export const FULL_TRIGGER_PATTERNS: readonly RegExp[] = Object.freeze([
  /^packages\/backend\/src\/(?:modules|platform)\/[^/]+\/(?:infrastructure\/)?migration\//,
  /^packages\/backend\/src\/(?:modules|platform)\/[^/]+\/composition\/conversion\.ts$/,
  /^packages\/backend\/src\/(?:modules|platform)\/[^/]+\/(?:composition|infrastructure\/persistence)\/[A-Za-z0-9_-]*[Ss]chema\.ts$/,
  /^packages\/backend\/tests\/helpers\/.*(?:rfc395|rfc398|rfc625|rfc626)/,
])

/** Exact repository files whose modification requires the full 2-shard frontend Vitest run. */
export const FRONTEND_FULL_TRIGGER_EXACT_PATHS = Object.freeze([
  'package.json',
  'bun.lock',
  'bunfig.toml',
  'tsconfig.base.json',
  'eslint.config.js',
  '.prettierrc',
  '.prettierignore',
  '.github/workflows/ci.yml',
  '.github/workflows/ci-work.yml',
] as const)

/** Directory prefixes whose modification requires the full 2-shard frontend Vitest run. */
export const FRONTEND_FULL_TRIGGER_DIR_PREFIXES = Object.freeze([
  'packages/frontend/',
  'packages/shared/',
] as const)

const BACKEND_SRC_LINT_TRIGGER_EXACT_PATHS = Object.freeze([
  'tsconfig.base.json',
  'eslint.promises.config.js',
  'oxlint.promises.json',
  'package.json',
  'packages/backend/package.json',
  'packages/shared/package.json',
  'bun.lock',
] as const)

const DEPCHECK_TRIGGER_EXACT_PATHS = Object.freeze([
  '.dependency-cruiser.cjs',
  'scripts/depcheck.ts',
  'package.json',
  'bun.lock',
  'tsconfig.base.json',
] as const)

const DOCS_ONLY_EXACT_SET: ReadonlySet<string> = new Set(DOCS_ONLY_EXACT_PATHS)
const DOCS_ONLY_EXCLUDED_SET: ReadonlySet<string> = new Set(DOCS_ONLY_EXCLUDED_PATHS)
const FULL_TRIGGER_EXACT_SET: ReadonlySet<string> = new Set(FULL_TRIGGER_EXACT_PATHS)
const STANDARD_ONLY_NON_FRONTEND_CI_SCRIPTS_SET: ReadonlySet<string> = new Set(
  STANDARD_ONLY_NON_FRONTEND_CI_SCRIPTS,
)
const STANDARD_ONLY_CI_SCRIPTS_SET: ReadonlySet<string> = new Set(STANDARD_ONLY_CI_SCRIPTS)
const IMPORTED_BACKEND_TEST_SET: ReadonlySet<string> = new Set(IMPORTED_BACKEND_TEST_FILES)
const IMPORTED_FRONTEND_TEST_SET: ReadonlySet<string> = new Set(IMPORTED_FRONTEND_TEST_FILES)
const FRONTEND_FULL_TRIGGER_EXACT_SET: ReadonlySet<string> = new Set(
  FRONTEND_FULL_TRIGGER_EXACT_PATHS,
)
const BACKEND_SRC_LINT_TRIGGER_EXACT_SET: ReadonlySet<string> = new Set(
  BACKEND_SRC_LINT_TRIGGER_EXACT_PATHS,
)
const DEPCHECK_TRIGGER_EXACT_SET: ReadonlySet<string> = new Set(DEPCHECK_TRIGGER_EXACT_PATHS)

function isValidRepoRelativePath(path: string): boolean {
  if (!path || path.includes('\\') || path.startsWith('/')) return false
  if ([...path].some((ch) => ch.charCodeAt(0) < 32)) return false
  return !path.split('/').some((part) => part === '' || part === '.' || part === '..')
}

function isCommitSha(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{40}$/i.test(value) && !/^0+$/.test(value)
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

export function isDocsOnlyPath(path: string): boolean {
  if (!isValidRepoRelativePath(path)) return false
  if (DOCS_ONLY_EXCLUDED_SET.has(path)) return false
  if (DOCS_ONLY_EXACT_SET.has(path)) return true
  if (path.endsWith('.md') && DOCS_ONLY_DIR_PREFIXES.some((prefix) => path.startsWith(prefix))) {
    return true
  }
  // RFC-635: design prototype mockups and RFC metrics JSON are verified by AST guard to have
  // zero production/test reads; `docs/*.svg` intentionally remains standard.
  if (/^design\/[^/]+\/prototype\/.+$/.test(path)) return true
  return /^design\/[^/]+\/metrics\.json$/.test(path)
}

export function isBackendTimingsOnlyPath(path: string): boolean {
  if (!isValidRepoRelativePath(path)) return false
  return /^\.github\/backend-(?:core-|migration-)?test-timings[^/]*\.json$/.test(path)
}

export function isE2eTimingsOnlyPath(path: string): boolean {
  return path === '.github/e2e-test-timings.json'
}

export function isFrontendTimingsOnlyPath(path: string): boolean {
  return path === '.github/frontend-test-timings.json'
}

export function isTimingsOnlyPath(path: string): boolean {
  return (
    isBackendTimingsOnlyPath(path) || isE2eTimingsOnlyPath(path) || isFrontendTimingsOnlyPath(path)
  )
}

export function isDepcheckTriggerPath(path: string): boolean {
  if (!isValidRepoRelativePath(path)) return true
  if (DEPCHECK_TRIGGER_EXACT_SET.has(path)) return true
  if (
    path.startsWith('packages/backend/src/') ||
    path.startsWith('packages/frontend/src/') ||
    path.startsWith('packages/shared/src/') ||
    path.startsWith('.github/workflows/')
  ) {
    return true
  }
  return /^packages\/[^/]+\/(?:package\.json|tsconfig[^/]*\.json)$/.test(path)
}

export function isFullTriggerPath(path: string): boolean {
  if (!isValidRepoRelativePath(path)) return true
  if (path.startsWith('scripts/ci/')) return !STANDARD_ONLY_CI_SCRIPTS_SET.has(path)
  if (isMigrationTierTest(path)) return true
  if (FULL_TRIGGER_EXACT_SET.has(path)) return true
  if (FULL_TRIGGER_DIR_PREFIXES.some((prefix) => path.startsWith(prefix))) return true
  if (FULL_TRIGGER_FILE_PREFIXES.some((prefix) => path.startsWith(prefix))) return true
  return FULL_TRIGGER_PATTERNS.some((pattern) => pattern.test(path))
}

export function isFrontendFullTriggerPath(path: string): boolean {
  if (!isValidRepoRelativePath(path)) return true
  if (path.startsWith('scripts/ci/')) return !STANDARD_ONLY_NON_FRONTEND_CI_SCRIPTS_SET.has(path)
  if (FRONTEND_FULL_TRIGGER_EXACT_SET.has(path)) return true
  return FRONTEND_FULL_TRIGGER_DIR_PREFIXES.some((prefix) => path.startsWith(prefix))
}

/**
 * RFC-634: paths that may affect `bun run lint:promises` (`packages/backend/tsconfig.promises.json`
 * covers `packages/backend/src/**` and `packages/backend/db/**`, importing `@agent-workflow/shared`).
 * Also always forced `true` whenever `mode === 'full'` or `failClosedFull()`.
 */
export function isBackendSrcLintTriggerPath(path: string): boolean {
  if (!isValidRepoRelativePath(path)) return true
  if (BACKEND_SRC_LINT_TRIGGER_EXACT_SET.has(path)) return true
  if (
    path.startsWith('packages/backend/src/') ||
    path.startsWith('packages/backend/db/') ||
    path.startsWith('packages/shared/src/') ||
    path.startsWith('scripts/ci/')
  ) {
    return true
  }
  if (/^packages\/(?:backend|shared)\/tsconfig[^/]*\.json$/.test(path)) return true
  return /^\.github\/workflows\/ci[^/]*\.yml$/.test(path)
}

/**
 * Pure frontend repository paths (`packages/frontend/**`). Changes confined to these
 * paths (and docs-only paths) cannot alter backend runtime logic and can run the
 * backend frontend+doc+e2e contract fast path (`runBackendFull = false`) alongside full
 * frontend Vitest + full E2E.
 */
export function isFrontendOnlyPath(path: string): boolean {
  return isValidRepoRelativePath(path) && path.startsWith('packages/frontend/')
}

/**
 * RFC-634 Track B1: Playwright visual regression baseline PNG snapshots only.
 * Verified by AST guard to have zero production reads and 100% contract-test coverage in the
 * fast-path contract suites, so snapshot-only updates skip full backend, PG, frontend full
 * shards, and Playwright E2E while keeping lint + contract fast paths.
 */
export function isVisualSnapshotOnlyPath(path: string): boolean {
  if (!isValidRepoRelativePath(path)) return false
  return /^e2e\/(?:visual-regression|rfc250-visual-states)\.spec\.ts-snapshots\/[^/]+\.png$/.test(
    path,
  )
}

/**
 * RFC-634 Track B2: Playwright E2E specs, helpers, and Playwright configs (strictly excluding
 * `isVisualSnapshotOnlyPath`). Changes confined to these paths (+ visual snapshots / docs)
 * skip full backend + PG + full frontend shards while running full E2E and backend+frontend
 * contract fast paths (which include all backend E2E contract tests).
 */
export function isE2eOnlyPath(path: string): boolean {
  if (!isValidRepoRelativePath(path)) return false
  if (isVisualSnapshotOnlyPath(path)) return false
  return path.startsWith('e2e/') || /^playwright(?:\.[^/]+)?\.config\.ts$/.test(path)
}

/**
 * Pure backend test files (`packages/backend/tests/**\/*.{test,spec}.ts`, excluding
 * `helpers/` and `fixtures/` which may be imported by `e2e/`). Changes confined to
 * these paths and docs-only paths do not affect the compiled binary or browser E2E.
 */
export function isBackendTestOnlyPath(path: string): boolean {
  if (!isValidBackendTestPath(path)) return false
  if (
    path.startsWith('packages/backend/tests/helpers/') ||
    path.startsWith('packages/backend/tests/fixtures/')
  )
    return false
  return true
}

/**
 * RFC-632 Track B1: pure frontend unit test files (`packages/frontend/tests/**\/*.{test,spec}.ts(x)`
 * or colocated `packages/frontend/src/**\/*.{test,spec}.ts(x)`, strictly excluding
 * `tests/helpers/` and `tests/fixtures/`). Verified by AST guard in
 * `rfc629-ci-optimization-invariants.test.ts` to have zero non-test imports/reads, so
 * changes confined to these paths (+ backend test / docs) cannot affect built binaries or E2E.
 */
export function isFrontendTestOnlyPath(path: string): boolean {
  if (!isValidRepoRelativePath(path)) return false
  if (
    path.startsWith('packages/frontend/tests/helpers/') ||
    path.startsWith('packages/frontend/tests/fixtures/')
  )
    return false
  return (
    /^packages\/frontend\/tests\/.*\.(?:test|spec)\.tsx?$/.test(path) ||
    /^packages\/frontend\/src\/.*\.(?:test|spec)\.tsx?$/.test(path)
  )
}

export function classifyChangedPaths(
  paths: readonly string[],
  options?: { readonly deletedPaths?: ReadonlySet<string> },
): {
  mode: CiMode
  runBackendFull: boolean
  runFrontendFull: boolean
  runE2e: boolean
  runCrossOsE2e: boolean
  runBackendSrcLint: boolean
  runDepcheck: boolean
  backendTestMode: BackendTestMode
  frontendTestMode: FrontendTestMode
  backendContractScope: BackendContractScope
  targetedBackendTests: readonly string[]
  targetedBackendNeedsPg: boolean
  targetedFrontendTests: readonly string[]
  reason: string
} {
  if (paths.length === 0)
    return {
      mode: 'full',
      runBackendFull: true,
      runFrontendFull: true,
      runE2e: true,
      runCrossOsE2e: true,
      runBackendSrcLint: true,
      runDepcheck: true,
      backendTestMode: 'full',
      frontendTestMode: 'full',
      backendContractScope: 'all',
      targetedBackendTests: [],
      targetedBackendNeedsPg: false,
      targetedFrontendTests: [],
      reason: 'empty diff; failing closed to full verification',
    }
  if (paths.some((path) => !isValidRepoRelativePath(path)))
    return {
      mode: 'full',
      runBackendFull: true,
      runFrontendFull: true,
      runE2e: true,
      runCrossOsE2e: true,
      runBackendSrcLint: true,
      runDepcheck: true,
      backendTestMode: 'full',
      frontendTestMode: 'full',
      backendContractScope: 'all',
      targetedBackendTests: [],
      targetedBackendNeedsPg: false,
      targetedFrontendTests: [],
      reason: 'invalid path in diff; failing closed to full verification',
    }
  if (paths.every(isDocsOnlyPath))
    return {
      mode: 'docs-only',
      runBackendFull: false,
      runFrontendFull: false,
      runE2e: false,
      runCrossOsE2e: false,
      runBackendSrcLint: false,
      runDepcheck: false,
      backendTestMode: 'none',
      frontendTestMode: 'none',
      backendContractScope: 'all',
      targetedBackendTests: [],
      targetedBackendNeedsPg: false,
      targetedFrontendTests: [],
      reason: `all ${paths.length} changed files match strict docs allowlist`,
    }

  const deletedPaths = options?.deletedPaths

  // RFC-635 Track D4: pure backend test fast path (1..10 non-imported test files + optional docs).
  const isTargetedBackendCandidate = (path: string) =>
    isBackendTestOnlyPath(path) && !IMPORTED_BACKEND_TEST_SET.has(path)
  if (paths.every((path) => isTargetedBackendCandidate(path) || isDocsOnlyPath(path))) {
    const changedBackendTests = paths.filter(isTargetedBackendCandidate)
    if (changedBackendTests.length >= 1 && changedBackendTests.length <= MAX_TARGETED_TEST_FILES) {
      const existingTargetedBackend = changedBackendTests.filter((path) => !deletedPaths?.has(path))
      const targetedBackendNeedsPg = existingTargetedBackend.some(
        (path) => !isKnownPureSqliteBackendTest(path),
      )
      return {
        mode: 'standard',
        runBackendFull: false,
        runFrontendFull: false,
        runE2e: false,
        runCrossOsE2e: false,
        runBackendSrcLint: paths.some(isBackendSrcLintTriggerPath),
        runDepcheck: paths.some(isDepcheckTriggerPath),
        backendTestMode: 'targeted',
        frontendTestMode: 'contract',
        backendContractScope: 'all',
        targetedBackendTests: existingTargetedBackend,
        targetedBackendNeedsPg,
        targetedFrontendTests: [],
        reason: `targeted backend test verification (${changedBackendTests.length} file(s), needsPg=${targetedBackendNeedsPg})`,
      }
    }
  }

  // RFC-635 Track D4: pure frontend test fast path (1..10 non-imported test files + optional docs).
  const isTargetedFrontendCandidate = (path: string) =>
    isFrontendTestOnlyPath(path) && !IMPORTED_FRONTEND_TEST_SET.has(path)
  if (paths.every((path) => isTargetedFrontendCandidate(path) || isDocsOnlyPath(path))) {
    const changedFrontendTests = paths.filter(isTargetedFrontendCandidate)
    if (
      changedFrontendTests.length >= 1 &&
      changedFrontendTests.length <= MAX_TARGETED_TEST_FILES
    ) {
      const existingTargetedFrontend = changedFrontendTests.filter(
        (path) => !deletedPaths?.has(path),
      )
      return {
        mode: 'standard',
        runBackendFull: false,
        runFrontendFull: false,
        runE2e: false,
        runCrossOsE2e: false,
        runBackendSrcLint: paths.some(isBackendSrcLintTriggerPath),
        runDepcheck: paths.some(isDepcheckTriggerPath),
        backendTestMode: 'contract',
        frontendTestMode: 'targeted',
        backendContractScope: 'frontend',
        targetedBackendTests: [],
        targetedBackendNeedsPg: false,
        targetedFrontendTests: existingTargetedFrontend,
        reason: `targeted frontend test verification (${changedFrontendTests.length} file(s))`,
      }
    }
  }

  // RFC-635 Track D4 / RFC-696 T1e: CI timings JSON refresh fast paths (backend, frontend, e2e, or mixed union).
  if (paths.every((path) => isTimingsOnlyPath(path) || isDocsOnlyPath(path))) {
    const hasBackendTimings = paths.some(isBackendTimingsOnlyPath)
    const hasE2eTimings = paths.some(isE2eTimingsOnlyPath)
    const hasFrontendTimings = paths.some(isFrontendTimingsOnlyPath)
    if (hasE2eTimings && (hasBackendTimings || hasFrontendTimings)) {
      return {
        mode: 'standard',
        runBackendFull: false,
        runFrontendFull: hasFrontendTimings,
        runE2e: true,
        runCrossOsE2e: true,
        runBackendSrcLint: false,
        runDepcheck: false,
        backendTestMode: 'contract',
        frontendTestMode: hasFrontendTimings ? 'full' : 'contract',
        backendContractScope: 'all',
        targetedBackendTests: [],
        targetedBackendNeedsPg: false,
        targetedFrontendTests: [],
        reason: `mixed timing baseline refresh (${paths.length} file(s))`,
      }
    }
    if (hasE2eTimings) {
      return {
        mode: 'standard',
        runBackendFull: false,
        runFrontendFull: false,
        runE2e: true,
        runCrossOsE2e: true,
        runBackendSrcLint: false,
        runDepcheck: false,
        backendTestMode: 'contract',
        frontendTestMode: 'contract',
        backendContractScope: 'e2e',
        targetedBackendTests: [],
        targetedBackendNeedsPg: false,
        targetedFrontendTests: [],
        reason: `E2E timing baseline refresh (${paths.length} file(s))`,
      }
    }
    if (hasBackendTimings && hasFrontendTimings) {
      return {
        mode: 'standard',
        runBackendFull: false,
        runFrontendFull: true,
        runE2e: false,
        runCrossOsE2e: false,
        runBackendSrcLint: false,
        runDepcheck: false,
        backendTestMode: 'contract',
        frontendTestMode: 'full',
        backendContractScope: 'all',
        targetedBackendTests: [],
        targetedBackendNeedsPg: false,
        targetedFrontendTests: [],
        reason: `backend + frontend timing baseline refresh (${paths.length} file(s))`,
      }
    }
    if (hasBackendTimings) {
      return {
        mode: 'standard',
        runBackendFull: false,
        runFrontendFull: false,
        runE2e: false,
        runCrossOsE2e: false,
        runBackendSrcLint: false,
        runDepcheck: false,
        backendTestMode: 'contract',
        frontendTestMode: 'contract',
        backendContractScope: 'timings',
        targetedBackendTests: [],
        targetedBackendNeedsPg: false,
        targetedFrontendTests: [],
        reason: `backend timing baseline refresh (${paths.length} file(s))`,
      }
    }
    return {
      mode: 'standard',
      runBackendFull: false,
      runFrontendFull: true,
      runE2e: false,
      runCrossOsE2e: false,
      runBackendSrcLint: false,
      runDepcheck: false,
      backendTestMode: 'contract',
      frontendTestMode: 'full',
      backendContractScope: 'timings',
      targetedBackendTests: [],
      targetedBackendNeedsPg: false,
      targetedFrontendTests: [],
      reason: `frontend timing baseline refresh (${paths.length} file(s))`,
    }
  }

  const runBackendFull = !paths.every(
    (path) =>
      isFrontendOnlyPath(path) ||
      isDocsOnlyPath(path) ||
      isE2eOnlyPath(path) ||
      isVisualSnapshotOnlyPath(path) ||
      isTimingsOnlyPath(path),
  )
  const runFrontendFull = paths.some(isFrontendFullTriggerPath)
  const runE2e = !paths.every(
    (path) =>
      isDocsOnlyPath(path) ||
      isBackendTestOnlyPath(path) ||
      isFrontendTestOnlyPath(path) ||
      isVisualSnapshotOnlyPath(path) ||
      isBackendTimingsOnlyPath(path) ||
      isFrontendTimingsOnlyPath(path),
  )
  // RFC-635 Track E2: pure frontend (+ docs/visual snapshots) runs Linux full 4-shard E2E
  // and defers macOS/Windows cross-OS E2E to nightly (all other E2E-triggering diffs run cross-OS).
  const isPureFrontendAndDocs = paths.every(
    (path) => isFrontendOnlyPath(path) || isDocsOnlyPath(path) || isVisualSnapshotOnlyPath(path),
  )
  const runCrossOsE2e = runE2e && !isPureFrontendAndDocs
  const backendTestMode: BackendTestMode = runBackendFull ? 'full' : 'contract'
  const frontendTestMode: FrontendTestMode = runFrontendFull ? 'full' : 'contract'
  const backendContractScope: BackendContractScope = runBackendFull
    ? 'all'
    : paths.every((path) => isVisualSnapshotOnlyPath(path) || isDocsOnlyPath(path))
      ? 'visual'
      : paths.every(
            (path) => isE2eOnlyPath(path) || isVisualSnapshotOnlyPath(path) || isDocsOnlyPath(path),
          )
        ? 'e2e'
        : isPureFrontendAndDocs
          ? 'frontend'
          : 'all'

  const fullHit = paths.find(isFullTriggerPath)
  if (fullHit !== undefined)
    return {
      mode: 'full',
      runBackendFull,
      runFrontendFull,
      runE2e,
      runCrossOsE2e,
      runBackendSrcLint: true,
      runDepcheck: true,
      backendTestMode,
      frontendTestMode,
      backendContractScope,
      targetedBackendTests: [],
      targetedBackendNeedsPg: false,
      targetedFrontendTests: [],
      reason: `full verification triggered by ${fullHit}`,
    }
  const runBackendSrcLint = paths.some(isBackendSrcLintTriggerPath)
  const runDepcheck = paths.some(isDepcheckTriggerPath)
  return {
    mode: 'standard',
    runBackendFull,
    runFrontendFull,
    runE2e,
    runCrossOsE2e,
    runBackendSrcLint,
    runDepcheck,
    backendTestMode,
    frontendTestMode,
    backendContractScope,
    targetedBackendTests: [],
    targetedBackendNeedsPg: false,
    targetedFrontendTests: [],
    reason: `${paths.length} non-migration code/test files changed`,
  }
}

export function parseNullSeparatedPaths(stdout: string): string[] {
  return [...new Set(stdout.split('\0').filter((entry) => entry.length > 0))].sort((a, b) =>
    a.localeCompare(b),
  )
}

/**
 * RFC-635: parse `git diff --name-status -z --no-renames` output into sorted changed paths plus
 * the exact set of deleted paths (`status === 'D'`), while remaining backward-compatible with
 * legacy `--name-only -z` test fixtures.
 */
export function parseNullSeparatedNameStatus(stdout: string): {
  changed: string[]
  deleted: ReadonlySet<string>
} {
  const tokens = stdout.split('\0').filter((entry) => entry.length > 0)
  if (tokens.length === 0) return { changed: [], deleted: new Set() }
  const isNameStatus =
    tokens.length % 2 === 0 &&
    tokens.every((token, index) => index % 2 !== 0 || /^[AMDTUX]$/.test(token))
  if (!isNameStatus) {
    return { changed: parseNullSeparatedPaths(stdout), deleted: new Set() }
  }
  const changed = new Set<string>()
  const deleted = new Set<string>()
  for (let index = 0; index < tokens.length; index += 2) {
    const status = tokens[index]!
    const filePath = tokens[index + 1]!
    changed.add(filePath)
    if (status === 'D') deleted.add(filePath)
    else deleted.delete(filePath)
  }
  return {
    changed: [...changed].sort((a, b) => a.localeCompare(b)),
    deleted,
  }
}

function ensureCommit(git: CiGitRunner, sha: string): boolean {
  if (git(['cat-file', '-e', `${sha}^{commit}`]).status === 0) return true
  if (git(['fetch', '--no-tags', '--filter=blob:none', '--depth=1', 'origin', sha]).status !== 0)
    return false
  return git(['cat-file', '-e', `${sha}^{commit}`]).status === 0
}

function failClosedFull(reason: string): ChangeClassificationResult {
  return {
    mode: 'full',
    baseSha: '',
    linksBaseSha: 'ALL',
    runBackendFull: true,
    runFrontendFull: true,
    runE2e: true,
    runCrossOsE2e: true,
    runBackendSrcLint: true,
    runDepcheck: true,
    backendTestMode: 'full',
    frontendTestMode: 'full',
    backendContractScope: 'all',
    targetedBackendTests: [],
    targetedBackendNeedsPg: false,
    targetedFrontendTests: [],
    gitleaksBaseSha: '',
    reason,
    changedCount: 0,
  }
}

function findVerifiedGreenAncestor(options: {
  runs: readonly CompletedWorkflowRun[]
  seenRunIds?: Set<number>
  compareHead: string
  repository: string
  currentRunId: number
  git: CiGitRunner
}): string | null {
  const { runs, seenRunIds, compareHead, repository, currentRunId, git } = options
  for (const run of runs) {
    if (seenRunIds) {
      if (seenRunIds.has(run.id)) continue
      seenRunIds.add(run.id)
    }
    if (
      run.conclusion !== 'success' ||
      run.id === currentRunId ||
      run.head_repository?.full_name !== repository ||
      !isCommitSha(run.head_sha)
    )
      continue
    if (git(['cat-file', '-e', `${run.head_sha}^{commit}`]).status !== 0) continue
    if (git(['merge-base', '--is-ancestor', run.head_sha, compareHead]).status !== 0) continue
    const distance = git(['rev-list', '--count', `${run.head_sha}..${compareHead}`])
    const count = Number(distance.stdout.trim())
    if (distance.status !== 0 || !Number.isSafeInteger(count) || count > MAX_ANCESTOR_DISTANCE)
      continue
    return run.head_sha
  }
  return null
}

function finalizeClassificationFromDiff(
  git: CiGitRunner,
  baseSha: string,
  compareHead: string,
): ChangeClassificationResult {
  const diff = git(['diff', '--name-status', '-z', '--no-renames', baseSha, compareHead])
  if (diff.status !== 0)
    return failClosedFull(`git diff failed between ${baseSha} and ${compareHead}`)

  const { changed, deleted } = parseNullSeparatedNameStatus(diff.stdout)
  if (changed.length === 0)
    return failClosedFull(
      `empty diff between ${baseSha} and ${compareHead}; failing closed to full`,
    )

  const classified = classifyChangedPaths(changed, { deletedPaths: deleted })
  return {
    mode: classified.mode,
    baseSha,
    linksBaseSha: baseSha,
    runBackendFull: classified.runBackendFull,
    runFrontendFull: classified.runFrontendFull,
    runE2e: classified.runE2e,
    runCrossOsE2e: classified.runCrossOsE2e,
    runBackendSrcLint: classified.runBackendSrcLint,
    runDepcheck: classified.runDepcheck,
    backendTestMode: classified.backendTestMode,
    frontendTestMode: classified.frontendTestMode,
    backendContractScope: classified.backendContractScope,
    targetedBackendTests: classified.targetedBackendTests,
    targetedBackendNeedsPg: classified.targetedBackendNeedsPg,
    targetedFrontendTests: classified.targetedFrontendTests,
    gitleaksBaseSha: baseSha,
    reason: `${classified.reason} (${baseSha.slice(0, 8)}..${compareHead.slice(0, 8)})`,
    changedCount: changed.length,
  }
}

export function resolveCiClassification(options: {
  eventName: string
  payload: unknown
  dispatchMode?: string
  headSha: string
  repository: string
  currentRunId: number
  git: CiGitRunner
  listCompletedMainPushRuns: () => readonly CompletedWorkflowRun[] | null
}): ChangeClassificationResult {
  const { eventName, payload, dispatchMode, headSha, repository, currentRunId, git } = options

  if (eventName === 'workflow_dispatch' && dispatchMode !== 'auto') {
    return failClosedFull(`manual workflow_dispatch requested mode=${dispatchMode || 'full'}`)
  }

  let baseSha: string | null = null
  let compareHead: string | null = null

  if (eventName === 'pull_request') {
    const pr = asRecord(asRecord(payload).pull_request)
    const prBase = asRecord(pr.base).sha
    const prHead = asRecord(pr.head).sha
    if (!isCommitSha(prBase) || !isCommitSha(prHead))
      return failClosedFull('pull_request payload missing immutable base/head SHAs')
    if (!ensureCommit(git, prBase) || !ensureCommit(git, prHead))
      return failClosedFull('pull_request base/head commit unavailable locally')
    baseSha = prBase
    compareHead = prHead
  } else if (
    eventName === 'push' ||
    (eventName === 'workflow_dispatch' && dispatchMode === 'auto')
  ) {
    if (!isCommitSha(headSha)) return failClosedFull('GITHUB_SHA is missing or invalid')
    compareHead = headSha
    const runs = options.listCompletedMainPushRuns()
    if (!runs) return failClosedFull('GitHub Actions API unavailable; failing closed to full')
    baseSha = findVerifiedGreenAncestor({
      runs,
      compareHead,
      repository,
      currentRunId,
      git,
    })
    if (!baseSha)
      return failClosedFull(
        `no verified green main push ancestor within ${MAX_ANCESTOR_DISTANCE} commits`,
      )
  } else {
    return failClosedFull(`unsupported event '${eventName}'; failing closed to full`)
  }

  return finalizeClassificationFromDiff(git, baseSha, compareHead)
}

/**
 * RFC-632: Gap-free lazy paginated async classifier used by the CLI entrypoint.
 * Fetches page 1 with `per_page=20` (#1-#20); if no green ancestor is found and
 * 20 runs were returned, fetches page 1 with `per_page=100` (#1-#100, skipping
 * already-inspected run IDs); if still none and 100 runs were returned, fetches
 * page 2 with `per_page=100` (#101-#200).
 */
export async function resolveCiClassificationAsync(options: {
  eventName: string
  payload: unknown
  dispatchMode?: string
  headSha: string
  repository: string
  currentRunId: number
  git: CiGitRunner
  listCompletedMainPushRunsPage: (
    page: number,
    perPage: number,
  ) => Promise<readonly CompletedWorkflowRun[] | null>
}): Promise<ChangeClassificationResult> {
  const { eventName, dispatchMode, headSha, repository, currentRunId, git } = options

  if (eventName === 'workflow_dispatch' && dispatchMode !== 'auto') {
    return failClosedFull(`manual workflow_dispatch requested mode=${dispatchMode || 'full'}`)
  }

  if (eventName === 'pull_request') {
    return resolveCiClassification({
      ...options,
      listCompletedMainPushRuns: () => [],
    })
  }

  if (eventName !== 'push' && !(eventName === 'workflow_dispatch' && dispatchMode === 'auto')) {
    return failClosedFull(`unsupported event '${eventName}'; failing closed to full`)
  }

  if (!isCommitSha(headSha)) return failClosedFull('GITHUB_SHA is missing or invalid')
  const compareHead = headSha
  const seenRunIds = new Set<number>()
  const pagePlan: ReadonlyArray<{ readonly page: number; readonly perPage: number }> = [
    { page: 1, perPage: INITIAL_RUNS_PER_PAGE },
    ...Array.from({ length: MAX_RUN_PAGES }, (_, index) => ({
      page: index + 1,
      perPage: RUNS_PER_PAGE,
    })),
  ]

  let baseSha: string | null = null
  for (const { page, perPage } of pagePlan) {
    const runs = await options.listCompletedMainPushRunsPage(page, perPage)
    if (!runs) return failClosedFull('GitHub Actions API unavailable; failing closed to full')
    baseSha = findVerifiedGreenAncestor({
      runs,
      seenRunIds,
      compareHead,
      repository,
      currentRunId,
      git,
    })
    if (baseSha) break
    if (runs.length < perPage) break
  }

  if (!baseSha) {
    return failClosedFull(
      `no verified green main push ancestor within ${MAX_ANCESTOR_DISTANCE} commits`,
    )
  }

  return finalizeClassificationFromDiff(git, baseSha, compareHead)
}

function runGit(args: readonly string[]): GitCommandResult {
  const result = spawnSync('git', [...args], {
    encoding: 'utf8',
    timeout: 60_000,
    maxBuffer: 16 * 1024 * 1024,
  })
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? '',
    stderr: result.error?.message ?? result.stderr ?? '',
  }
}

function parseWorkflowRunsPayload(rawText: string): CompletedWorkflowRun[] | null {
  let parsed: { workflow_runs?: unknown }
  try {
    parsed = JSON.parse(rawText) as { workflow_runs?: unknown }
  } catch {
    return null
  }
  if (!Array.isArray(parsed.workflow_runs)) return null
  const runs: CompletedWorkflowRun[] = []
  for (const raw of parsed.workflow_runs) {
    const entry = asRecord(raw)
    const headRepo = asRecord(entry.head_repository)
    if (typeof entry.id === 'number' && typeof entry.head_sha === 'string') {
      runs.push({
        id: entry.id,
        conclusion: typeof entry.conclusion === 'string' ? entry.conclusion : null,
        head_sha: entry.head_sha,
        head_repository: {
          full_name: typeof headRepo.full_name === 'string' ? headRepo.full_name : undefined,
        },
      })
    }
  }
  return runs
}

async function fetchCompletedMainPushRunsPage(
  repository: string,
  page: number,
  perPage: number,
): Promise<CompletedWorkflowRun[] | null> {
  const apiPath = `repos/${repository}/actions/workflows/ci.yml/runs?branch=main&event=push&status=completed&per_page=${perPage}&page=${page}`
  const token = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN
  if (token) {
    const apiBase = (process.env.GITHUB_API_URL ?? 'https://api.github.com').replace(/\/+$/, '')
    try {
      const response = await fetch(`${apiBase}/${apiPath}`, {
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token}`,
          'X-GitHub-Api-Version': '2022-11-28',
        },
        signal: AbortSignal.timeout(30_000),
      })
      if (!response.ok) return null
      return parseWorkflowRunsPayload(await response.text())
    } catch {
      return null
    }
  }
  const result = spawnSync('gh', ['api', apiPath], {
    encoding: 'utf8',
    timeout: 30_000,
    maxBuffer: 16 * 1024 * 1024,
  })
  if (result.status !== 0) return null
  return parseWorkflowRunsPayload(result.stdout)
}

if (import.meta.main) {
  const eventName = process.env.GITHUB_EVENT_NAME ?? ''
  const eventPath = process.env.GITHUB_EVENT_PATH
  const payload: unknown = eventPath ? JSON.parse(readFileSync(eventPath, 'utf8')) : {}
  const repository = process.env.GITHUB_REPOSITORY ?? ''
  const headSha = process.env.GITHUB_SHA ?? ''
  const currentRunId = Number(process.env.GITHUB_RUN_ID ?? '0')
  const dispatchMode = process.env.AW_DISPATCH_MODE

  const result = await resolveCiClassificationAsync({
    eventName,
    payload,
    dispatchMode,
    headSha,
    repository,
    currentRunId: Number.isSafeInteger(currentRunId) ? currentRunId : 0,
    git: runGit,
    listCompletedMainPushRunsPage: (page, perPage) =>
      repository
        ? fetchCompletedMainPushRunsPage(repository, page, perPage)
        : Promise.resolve(null),
  })

  const outputPath = process.env.GITHUB_OUTPUT
  if (outputPath) {
    const clean = (value: string) => value.replace(/[\r\n]+/g, ' ')
    appendFileSync(
      outputPath,
      [
        `mode=${clean(result.mode)}`,
        `base_sha=${clean(result.baseSha)}`,
        `links_base_sha=${clean(result.linksBaseSha)}`,
        `run_backend_full=${result.runBackendFull}`,
        `run_frontend_full=${result.runFrontendFull}`,
        `run_e2e=${result.runE2e}`,
        `run_cross_os_e2e=${result.runCrossOsE2e}`,
        `run_backend_src_lint=${result.runBackendSrcLint}`,
        `run_depcheck=${result.runDepcheck}`,
        `backend_test_mode=${clean(result.backendTestMode)}`,
        `frontend_test_mode=${clean(result.frontendTestMode)}`,
        `backend_contract_scope=${clean(result.backendContractScope)}`,
        `targeted_backend_tests=${clean(JSON.stringify(result.targetedBackendTests))}`,
        `targeted_backend_needs_pg=${result.targetedBackendNeedsPg}`,
        `targeted_frontend_tests=${clean(JSON.stringify(result.targetedFrontendTests))}`,
        `gitleaks_base_sha=${clean(result.gitleaksBaseSha)}`,
        `reason=${clean(result.reason)}`,
      ].join('\n') + '\n',
    )
  }
  console.log(JSON.stringify(result, null, 2))
}
