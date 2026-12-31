// RFC-627 / RFC-631: deterministic backend test tiering and LPT shard planning.
// Zero third-party dependencies: runs directly under Bun in no-install CI jobs.
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  isKnownPureSqliteBackendTest,
  SHARED_CORPUS_CLUSTER_FILES,
  SQLITE_APP_CORPUS_CLUSTER_FILES,
  SQLITE_INMEMORY_CORPUS_CLUSTER_FILES,
} from './backend-shared-pool'

export type BackendTestTier = 'core' | 'migration' | 'all'

export const BACKEND_TEST_PATH_PATTERN =
  /^packages\/backend\/tests\/(?:[^/]+\/)*[^/]+\.(?:test|spec)\.ts$/

export const BACKEND_CORE_SHARDS = 4
export const HISTORICAL_BACKEND_CORE_SHARDS = Object.freeze([5, 10, 12, 16] as const)
export const BACKEND_MIGRATION_SHARDS = 8
export const HISTORICAL_BACKEND_MIGRATION_SHARDS = Object.freeze([12, 28] as const)
export const BACKEND_FULL_SHARDS = 16
export const HISTORICAL_BACKEND_FULL_SHARDS = Object.freeze([20, 44] as const)

/**
 * RFC-632 / RFC-635: Shard 1 installs `opencode-ai@latest` in parallel with `bun install`
 * (residual ~15s wall time beyond `bun install`). Under K=3 intra-runner workers, ~15s of
 * residual setup time corresponds to 45,000ms of serial test-file weight. Applied strictly
 * to internal LPT load tracking (never to `estimatedShardMs`).
 */
export const SHARD_1_SETUP_OFFSET_MS = 45_000

export const DEFAULT_CORE_FILE_MS = 10_000
export const DEFAULT_MIGRATION_FILE_MS = 30_000

const SHARED_CORPUS_COLD_PARSE_DISCOUNT_MS = 2_000
const SHARED_CORPUS_MIN_DISCOUNTED_MS = 100

/** Only backend tests that depend on or opportunistically probe a real `opencode` binary on PATH. */
export const SHARD_1_PINNED_FILES = Object.freeze([
  'packages/backend/tests/cli.test.ts',
  'packages/backend/tests/opencode-version.test.ts',
] as const)

/**
 * RFC-705 T1e: Hoisted from `run-backend-shard.ts` so `backend-shards.ts` can exclude
 * memory-heavy standalone units (>3 GiB RSS) from corpus-cluster Shard 2 pinning without
 * introducing a circular import.
 */
export const MEMORY_HEAVY_BACKEND_TEST_FILES: readonly string[] = Object.freeze([
  'packages/backend/tests/architecture/rfc629-shared-program-guards.test.ts',
  'packages/backend/tests/architecture/rfc629-ci-optimization-invariants.test.ts',
])

const MEMORY_HEAVY_BACKEND_TEST_SET: ReadonlySet<string> = new Set(MEMORY_HEAVY_BACKEND_TEST_FILES)

/**
 * Pure-SQLite / static migration smoke tests retained in the standard per-push `core` tier.
 * None of these files may use dual-provider or PostgreSQL test helpers, so `mode=full` never
 * loses any PostgreSQL migration coverage when `migration = all \ core`.
 */
export const CORE_MIGRATION_SMOKE = Object.freeze([
  'packages/backend/tests/rfc395-r1-target-contract.test.ts',
  'packages/backend/tests/rfc395-schema-equivalence.test.ts',
  'packages/backend/tests/rfc395-v3-plan-document.test.ts',
] as const)

const CORE_MIGRATION_SMOKE_SET: ReadonlySet<string> = new Set(CORE_MIGRATION_SMOKE)

/**
 * RFC-690 P0-1: Audited pure epoch-2 runtime / unit `rfc395-*` tests (73 files) with zero
 * migration/upgrade/epochSwitch/schema-history harness imports and zero PG-only early returns.
 * Excluding them from the blanket `/^packages\/backend\/tests\/rfc395-/` migration regex restores
 * standard per-push coverage for these runtime suites without falsely promoting pushes to `mode=full`.
 */
export const CORE_RFC395_RUNTIME_FILES = Object.freeze([
  'packages/backend/tests/rfc395-a2-checkpoint-ports.test.ts',
  'packages/backend/tests/rfc395-a2-repository-surface.test.ts',
  'packages/backend/tests/rfc395-a2-subject-call-closure.test.ts',
  'packages/backend/tests/rfc395-a2-task-creation.test.ts',
  'packages/backend/tests/rfc395-a2-task-definition.test.ts',
  'packages/backend/tests/rfc395-a2-task-subject.test.ts',
  'packages/backend/tests/rfc395-a3-consumed-inputs.test.ts',
  'packages/backend/tests/rfc395-a3-grouped-writes.test.ts',
  'packages/backend/tests/rfc395-a3-identity-mint.test.ts',
  'packages/backend/tests/rfc395-a3-operational-sweep.test.ts',
  'packages/backend/tests/rfc395-a3-site-regressions.test.ts',
  'packages/backend/tests/rfc395-a3-sites-a.test.ts',
  'packages/backend/tests/rfc395-a4-clarify-model.test.ts',
  'packages/backend/tests/rfc395-a4-content-adapters.test.ts',
  'packages/backend/tests/rfc395-a4-content-codecs.test.ts',
  'packages/backend/tests/rfc395-a4-skill-bytes.test.ts',
  'packages/backend/tests/rfc395-a5-reference-collectors.test.ts',
  'packages/backend/tests/rfc395-a5-reference-ports.test.ts',
  'packages/backend/tests/rfc395-a5-reference-writers.test.ts',
  'packages/backend/tests/rfc395-a6-atomic-apply-scenes.test.ts',
  'packages/backend/tests/rfc395-a6-atomic-apply.test.ts',
  'packages/backend/tests/rfc395-a6-maintenance-runner.test.ts',
  'packages/backend/tests/rfc395-a7-horizontal-participants.test.ts',
  'packages/backend/tests/rfc395-a7-horizontal-queries.test.ts',
  'packages/backend/tests/rfc395-a7-owner-queries.test.ts',
  'packages/backend/tests/rfc395-a7-participants.test.ts',
  'packages/backend/tests/rfc395-bfa2-storage-access.test.ts',
  'packages/backend/tests/rfc395-boot-drift-guidance.test.ts',
  'packages/backend/tests/rfc395-clarify-target-concurrency.test.ts',
  'packages/backend/tests/rfc395-d13-node-run-write-columns.test.ts',
  'packages/backend/tests/rfc395-d4-handler-lineage.test.ts',
  'packages/backend/tests/rfc395-database-defaults.test.ts',
  'packages/backend/tests/rfc395-demo-template-only.test.ts',
  'packages/backend/tests/rfc395-fin-owner-queries.test.ts',
  'packages/backend/tests/rfc395-instr-capability.test.ts',
  'packages/backend/tests/rfc395-maintenance-soak-dataset.test.ts',
  'packages/backend/tests/rfc395-n-legacy-identity.test.ts',
  'packages/backend/tests/rfc395-n-slot-key.test.ts',
  'packages/backend/tests/rfc395-neutral-tables.test.ts',
  'packages/backend/tests/rfc395-o1-source-control-task-ports.test.ts',
  'packages/backend/tests/rfc395-o2-cross-context-ports.test.ts',
  'packages/backend/tests/rfc395-o3-owner-facts.test.ts',
  'packages/backend/tests/rfc395-postgresql-harness-lifecycle.test.ts',
  'packages/backend/tests/rfc395-publication-target-recovery.test.ts',
  'packages/backend/tests/rfc395-q1-archive-wire.test.ts',
  'packages/backend/tests/rfc395-q1-surface-projection.test.ts',
  'packages/backend/tests/rfc395-q3-cost-retention.test.ts',
  'packages/backend/tests/rfc395-query-helpers.test.ts',
  'packages/backend/tests/rfc395-query-surface.test.ts',
  'packages/backend/tests/rfc395-r1-negative-compilation.test.ts',
  'packages/backend/tests/rfc395-run-mint-identities.test.ts',
  'packages/backend/tests/rfc395-run-restrictions.test.ts',
  'packages/backend/tests/rfc395-run-row-presence.test.ts',
  'packages/backend/tests/rfc395-run-write-atomicity.test.ts',
  'packages/backend/tests/rfc395-schema-dsl.test.ts',
  'packages/backend/tests/rfc395-schema-invalid-contributions.test.ts',
  'packages/backend/tests/rfc395-session-table-binding.test.ts',
  'packages/backend/tests/rfc395-target-model-builders.test.ts',
  'packages/backend/tests/rfc395-task-aggregate-races.test.ts',
  'packages/backend/tests/rfc395-task-aggregate-write.test.ts',
  'packages/backend/tests/rfc395-task-facet-target.test.ts',
  'packages/backend/tests/rfc395-task-row-parity.test.ts',
  'packages/backend/tests/rfc395-w0-archive-contracts.test.ts',
  'packages/backend/tests/rfc395-w0-content-contracts.test.ts',
  'packages/backend/tests/rfc395-w0-task-contracts.test.ts',
  'packages/backend/tests/rfc395-w0-test-database-types.test.ts',
  'packages/backend/tests/rfc395-w2fix-nb-regressions.test.ts',
  'packages/backend/tests/rfc395-wave2-followup-composition.test.ts',
  'packages/backend/tests/rfc395-wave2-followup-review-content.test.ts',
  'packages/backend/tests/rfc395-wave2-followup-skill-binding.test.ts',
  'packages/backend/tests/rfc395-wave2-plugin-retention.test.ts',
  'packages/backend/tests/rfc395-workgroup-clarify-continuation.test.ts',
] as const)

const CORE_RFC395_RUNTIME_FILES_SET: ReadonlySet<string> = new Set(CORE_RFC395_RUNTIME_FILES)

/**
 * Curated real-PostgreSQL + same-process dual-engine parity suite executed on every code push
 * by `ci-work.yml:test-backend-postgresql`.
 */
export const TEST_BACKEND_POSTGRESQL_FILES = Object.freeze([
  'packages/backend/tests/rfc357-postgresql-page.integration.test.ts',
  'packages/backend/tests/rfc357-page-parity.test.ts',
  'packages/backend/tests/rfc357-provider-portability.test.ts',
  'packages/backend/tests/rfc357-task-list-authorization.test.ts',
  'packages/backend/tests/rfc359-engine-capabilities.test.ts',
  'packages/backend/tests/rfc359-each-provider-harness.test.ts',
  'packages/backend/tests/rfc311-perf-guards.test.ts',
  'packages/backend/tests/architecture/rfc359-w5-composition-root-route-surface.test.ts',
  'packages/backend/tests/rfc359-w6-t26-postgresql-plan-audit.test.ts',
  'packages/backend/tests/rfc359-w8-migration-lock-scope.test.ts',
  'packages/backend/tests/rfc615-g1-plan-stability.test.ts',
  'packages/backend/tests/rfc397-owner-fenced-writes-read-committed.test.ts',
  'packages/backend/tests/tasks.test.ts',
  'packages/backend/tests/rfc359-t2c-review-decision.test.ts',
  'packages/backend/tests/rfc099-acl-endpoints-matrix.test.ts',
  'packages/backend/tests/release-upgrade-matrix-57-v0_20_0-postgresql.test.ts',
  // RFC-680: the development adapter definition rows' handle and serializable-transaction probes see the ACL identity's
  // handles only on PostgreSQL (on SQLite the root handle and the transaction share one connection).
  'packages/backend/tests/rfc680-development-adapter-definition-rows-boundary.test.ts',
  // RFC-707: core shards run SQLite. Exercise the same recovery paths on real PostgreSQL.
  'packages/backend/tests/rfc108-auto-resume.test.ts',
  'packages/backend/tests/rfc333-human-gate-continuation-recovery.test.ts',
  'packages/backend/tests/rfc386-task-drive-coordinator-factory.test.ts',
  // RFC-717: the archive members' byte oracle (producers on both engines, the PostgreSQL restore journal and the hosted
  // builder's YAML) and their PostgreSQL behaviour (D2 on a PostgreSQL target); core shards run their SQLite half.
  'packages/backend/tests/rfc717-archive-member-oracle.test.ts',
  'packages/backend/tests/rfc717-archive-members.test.ts',
  // RFC-718: the hosted backup read-back, verify, heartbeat and delete on both engines; core shards run the SQLite half.
  'packages/backend/tests/rfc718-hosted-backup-alignment.test.ts',
  // RFC-718 (d): the hosted restore receipt's facts (the owner normalizations that ran, the verify Job's receipt derived
  // from them, the restore Job's result line) need a real hosted restore; this suite also stays in the migration tier.
  'packages/backend/tests/rfc370-m3-hosted-database-restore.integration.test.ts',
  // RFC-720: the employee-case members transcript and the graph audience on real PostgreSQL (both engines match one
  // golden, member rows sorted: their order is each engine's row order); core shards run the SQLite half.
  'packages/backend/tests/rfc720-employee-case-members-behaviour.test.ts',
  // RFC-721: the error family's real paths on PostgreSQL (a transition refusal through both call sites of the shared state
  // machine, account errors over REST / MCP / CLI, the visibility middleware); core shards run the SQLite half.
  'packages/backend/tests/rfc721-single-error-family-behaviour.test.ts',
  // RFC-722: the remaining task commands' ids, logs and exact answers on PostgreSQL (retry / sync escalations, delete,
  // repair, the workgroup task room); core shards run the SQLite half.
  'packages/backend/tests/rfc722-task-command-context-remainders.test.ts',
  // RFC-724: the workspace-prune parity transcript and its in-flight case (P3 / P4) on PostgreSQL on every push; the core
  // shards run the SQLite half.
  'packages/backend/tests/rfc724-workspace-prune-parity.test.ts',
  // RFC-725: the source-control operations parity transcript (node rollback, canonical delta and the zero-delta warning,
  // review rollback, uploads, the stale-preparation reclaim, the storage root, hosted locations) on PostgreSQL on every
  // push; the core shards run the SQLite half.
  'packages/backend/tests/rfc725-source-control-operations-parity.test.ts',
  // RFC-725 implementation gate S2: the hosted archive sources' owner routing and file references (they read task rows).
  'packages/backend/tests/rfc725-hosted-archive-sources.test.ts',
  // RFC-727: the node run's isolation root decode and the drive's mount / task-root load (they read node-run and task
  // rows) on PostgreSQL on every push; the core shards run the SQLite half.
  'packages/backend/tests/rfc727-isolation-family-references.test.ts',
  // RFC-294 AC-15 - AC-17 (plan §7.1): a write conflict, a replay and a lost commit acknowledgement behave differently per
  // engine, and a restart has to be shown on both; the core shards run the SQLite halves.
  'packages/backend/tests/rfc294-write-conflict-exhaustion.test.ts',
  'packages/backend/tests/rfc294-review-decision-replay.test.ts',
  'packages/backend/tests/rfc294-review-decision-unknown-commit.test.ts',
  'packages/backend/tests/rfc294-delivery-across-restart.test.ts',
  'packages/backend/tests/rfc294-workspace-prune-takeover.test.ts',
  // RFC-731: the change narrative's record — claiming, ending, canceling and interrupting a generation are conditional
  // updates and an upsert, which race differently per engine; the core shards run the SQLite half.
  'packages/backend/tests/rfc731-change-narrative-record.test.ts',
  // RFC-751: a daemon killed after each write with which a wrapper goes on, or brings back what it has; what is stored by
  // then differs per engine. The core shards run the SQLite half.
  'packages/backend/tests/wrapper-goes-on-after-a-kill.test.ts',
] as const)

/**
 * Heavy migration, cross-version upgrade, and hosted PostgreSQL recovery suites.
 * Any file matching these patterns (and not in `CORE_MIGRATION_SMOKE`) belongs to `migration`,
 * runs on every `mode=full` push (`test-backend-migration` in `ci-work.yml`, dual-engine PG) and
 * daily in `backend-full-nightly.yml` (dual-engine PG + coverage); how many shards each has is written there.
 */
export const MIGRATION_TIER_PATTERNS: readonly RegExp[] = Object.freeze([
  /^packages\/backend\/tests\/release-upgrade-matrix-/,
  /^packages\/backend\/tests\/rfc398-/,
  /^packages\/backend\/tests\/rfc395-/,
  /^packages\/backend\/tests\/rfc626-/,
  // RFC-637: the paged reads of the per-row receipt tables, on both engines (V3 harness).
  /^packages\/backend\/tests\/rfc637-meta-store-scan\.test\.ts$/,
  /^packages\/backend\/tests\/rfc625-source-manifest-native\.test\.ts$/,
  // RFC-739: a hosted job's journal, lock and shared pool in its own target (a pure-PostgreSQL gated suite).
  /^packages\/backend\/tests\/rfc739-switch-postgresql\.test\.ts$/,
  // RFC-744: an upgraded PostgreSQL database and the program it was upgraded from (a pure-PostgreSQL gated suite). Only this
  // file: `rfc744-history-with-major` needs no server and stays in the core tier, on every push.
  /^packages\/backend\/tests\/rfc744-postgresql-older-binary-reopen\.test\.ts$/,
  // RFC-745: several schema changes split into one history version each — beside the rfc395 history suites. Not
  // `rfc745-release-gate-direct-open`: it holds the release gate's SQLite step and stays in the core tier, on every push.
  /^packages\/backend\/tests\/rfc745-(?!release-gate-direct-open\.test\.ts$)/,
  // `db migration trace` asked after a real automatic upgrade, on both engines.
  /^packages\/backend\/tests\/migration-trace-grouped-rows\.test\.ts$/,
  // An upgrade verifies the recorded versions once, on both engines (the core shards run on SQLite only). The code it looks at
  // is in `platform/persistence` and `system-operations`: every push that changes these runs this tier.
  /^packages\/backend\/tests\/upgrade-verifies-history-once\.test\.ts$/,
  /^packages\/backend\/tests\/rfc349-postgresql-logical-target-finalization\.test\.ts$/,
  /^packages\/backend\/tests\/rfc349-database-migration-coordinator\.integration\.test\.ts$/,
  // RFC-712: the real provider switch built on the coordinator harness above (a pure-PostgreSQL gated suite).
  /^packages\/backend\/tests\/rfc712-real-provider-switch\.integration\.test\.ts$/,
  // RFC-746: a real move of a database that holds texts PostgreSQL cannot store (a pure-PostgreSQL suite).
  /^packages\/backend\/tests\/rfc746-source-text-move\.integration\.test\.ts$/,
  // RFC-714: the live-write horizon on a real PostgreSQL generation (a pure-PostgreSQL gated suite).
  /^packages\/backend\/tests\/rfc714-live-write-horizon\.integration\.test\.ts$/,
  // RFC-714: instant rollback after a real switch on a real daemon (a pure-PostgreSQL gated suite).
  /^packages\/backend\/tests\/rfc714-real-daemon-rollback\.integration\.test\.ts$/,
  // RFC-715: the standalone PostgreSQL restore killed at every phase boundary on real processes (a pure-PostgreSQL
  // gated suite).
  /^packages\/backend\/tests\/rfc715-restore-kill-matrix-postgresql\.integration\.test\.ts$/,
  // RFC-716: every backup writer killed at each phase boundary of the publication on real processes — SQLite (W1, W3, W4,
  // W5; several minutes of real CLI / daemon runs) and PostgreSQL (W2, W3; a pure-PostgreSQL gated suite).
  // The downgrade rollback runs an operator-provided older checkout (`AW_TEST_OLDER_BACKEND_MAIN`; skipped without one).
  /^packages\/backend\/tests\/rfc716-(?:backup-kill-matrix(?:-postgresql)?|downgrade-restore)\.integration\.test\.ts$/,
  /^packages\/backend\/tests\/rfc359-t19h-postgresql-migration-sequence\.test\.ts$/,
  /^packages\/backend\/tests\/rfc359-w8-migrator-conformance\.test\.ts$/,
  /^packages\/backend\/tests\/rfc359-w8-logical-source-conformance\.test\.ts$/,
  /^packages\/backend\/tests\/rfc359-t19h-logical-backup-restore\.test\.ts$/,
  /^packages\/backend\/tests\/rfc370-m0-hosted-postgresql\.integration\.test\.ts$/,
  /^packages\/backend\/tests\/rfc370-m3-hosted-database-restore\.integration\.test\.ts$/,
  // RFC-294 AC-17: the hosted restore Job killed at six points on real processes (a pure-PostgreSQL gated suite).
  /^packages\/backend\/tests\/rfc294-hosted-restore-kill-matrix\.integration\.test\.ts$/,
  /^packages\/backend\/tests\/rfc370-v3-hosted-standby-boot\.integration\.test\.ts$/,
  /^packages\/backend\/tests\/rfc370-v3-hosted-write-window\.integration\.test\.ts$/,
  /^packages\/backend\/tests\/rfc374-node-run-seq-migration\.test\.ts$/,
  /^packages\/backend\/tests\/rfc602-code-history-index-upgrade\.test\.ts$/,
  // RFC-746: the step that adds the memory reference, and the conversion of older databases, on both engines.
  /^packages\/backend\/tests\/rfc746-memory-reference-upgrade\.test\.ts$/,
  /^packages\/backend\/tests\/epoch1-permission-text-backup\.test\.ts$/,
  /^packages\/backend\/tests\/skill-identity-migration\.test\.ts$/,
  /^packages\/backend\/tests\/skill-legacy-op-upgrade\.test\.ts$/,
  /^packages\/backend\/tests\/upgrade-rolling\.test\.ts$/,
  /^packages\/backend\/tests\/fusion-provenance-repair\.test\.ts$/,
  /^packages\/backend\/tests\/rfc370-skill-identity-content\.test\.ts$/,
  // RFC-631 Track B1: pure migration/upgrade-history suites tiered to `migration`.
  /^packages\/backend\/tests\/rfc349-postgresql-migration-history(?:-load)?\.test\.ts$/,
  /^packages\/backend\/tests\/rfc625-source-manifest-cache\.test\.ts$/,
  /^packages\/backend\/tests\/epoch1-permission-text-contract\.test\.ts$/,
  /^packages\/backend\/tests\/rfc401-epoch2-history-bridge\.test\.ts$/,
  /^packages\/backend\/tests\/rfc374-postgresql-column-upgrade\.test\.ts$/,
  /^packages\/backend\/tests\/rfc366-postgresql-check-upgrade\.test\.ts$/,
  /^packages\/backend\/tests\/rfc359-t19h-postgresql-upgrade\.test\.ts$/,
  // RFC-749: every entrance on homes and backups from before the supported line, or left half way over it, built from the
  // frozen history on both engines. The judgement they share stays in the core tier.
  /^packages\/backend\/tests\/rfc749-(?:refused-installations|unfinished-switches|lost-pointer|older-backups)\.test\.ts$/,
])

export interface BackendShardPlan {
  version: 1
  tier: BackendTestTier
  shard: { current: number; total: number }
  assignments: string[][]
  estimatedShardMs: number[]
  unknownFiles: string[]
}

export function isValidBackendTestPath(path: string): boolean {
  return (
    BACKEND_TEST_PATH_PATTERN.test(path) &&
    !path.split('/').some((part) => part === '' || part === '.' || part === '..') &&
    !path.includes('\\') &&
    ![...path].some((character) => character.charCodeAt(0) < 32)
  )
}

export function isMigrationTierTest(path: string): boolean {
  if (!isValidBackendTestPath(path)) return false
  if (CORE_MIGRATION_SMOKE_SET.has(path)) return false
  if (CORE_RFC395_RUNTIME_FILES_SET.has(path)) return false
  return MIGRATION_TIER_PATTERNS.some((pattern) => pattern.test(path))
}

export function parseBackendTestTier(value: string): BackendTestTier {
  if (value === 'core' || value === 'migration' || value === 'all') return value
  throw new Error(`Invalid backend test tier: ${value}`)
}

export function parseShardSpec(spec: string): { current: number; total: number } {
  const match = /^(\d+)\/(\d+)$/.exec(spec)
  if (!match) throw new Error(`Invalid shard specification: ${spec}`)
  const current = Number(match[1])
  const total = Number(match[2])
  if (
    !Number.isSafeInteger(current) ||
    !Number.isSafeInteger(total) ||
    total < 1 ||
    current < 1 ||
    current > total
  )
    throw new Error(`Invalid shard bounds: ${spec}`)
  return { current, total }
}

export function discoverBackendTests(repoRoot: string): string[] {
  const root = resolve(repoRoot, 'packages/backend/tests')
  const discovered: string[] = []
  const visit = (dir: string, relPrefix: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = `${relPrefix}/${entry.name}`
      if (entry.isDirectory()) {
        visit(join(dir, entry.name), rel)
      } else if (entry.isFile() && isValidBackendTestPath(rel)) {
        discovered.push(rel)
      }
    }
  }
  visit(root, 'packages/backend/tests')
  return discovered.sort((a, b) => a.localeCompare(b))
}

export function filterBackendTestsByTier(
  allFiles: readonly string[],
  tier: BackendTestTier,
): string[] {
  const unique = new Set<string>()
  for (const path of allFiles) {
    if (!isValidBackendTestPath(path)) throw new Error(`Invalid backend test path: ${path}`)
    if (unique.has(path)) throw new Error(`Duplicate backend test path: ${path}`)
    unique.add(path)
  }
  const sorted = [...unique].sort((a, b) => a.localeCompare(b))
  if (tier === 'all') return sorted
  if (tier === 'migration') return sorted.filter((path) => isMigrationTierTest(path))
  return sorted.filter((path) => !isMigrationTierTest(path))
}

function readTimingMap(path: string): Record<string, number> {
  if (!existsSync(path)) return {}
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as {
    version?: unknown
    files?: unknown
  } | null
  if (
    !parsed ||
    parsed.version !== 1 ||
    parsed.files === null ||
    typeof parsed.files !== 'object' ||
    Array.isArray(parsed.files)
  )
    throw new Error(`Invalid backend timings file: ${path}`)
  const out: Record<string, number> = {}
  for (const [file, ms] of Object.entries(parsed.files as Record<string, unknown>)) {
    if (typeof ms === 'number' && Number.isFinite(ms) && ms >= 0) out[file] = ms
  }
  return out
}

export function loadBackendTimingWeights(
  repoRoot: string,
  tier: BackendTestTier,
): Readonly<Record<string, number>> {
  const fullPath = resolve(repoRoot, '.github/backend-test-timings.json')
  const fallback = readTimingMap(fullPath)
  if (tier === 'core') {
    const corePath = resolve(repoRoot, '.github/backend-core-test-timings.json')
    const core = readTimingMap(corePath)
    return { ...fallback, ...core }
  }
  if (tier === 'migration') {
    const migrationPath = resolve(repoRoot, '.github/backend-migration-test-timings.json')
    const migration = readTimingMap(migrationPath)
    return { ...fallback, ...migration }
  }
  return fallback
}

export function planBackendShards(
  files: readonly string[],
  weights: Readonly<Record<string, number>>,
  tier: BackendTestTier,
  current: number,
  total: number,
  options?: { readonly shard1SetupOffsetMs?: number },
): BackendShardPlan {
  if (
    !Number.isSafeInteger(total) ||
    total < 1 ||
    !Number.isSafeInteger(current) ||
    current < 1 ||
    current > total
  )
    throw new Error(`Invalid backend shard N/M: ${current}/${total}`)
  const unique = new Set<string>()
  for (const file of files) {
    if (!isValidBackendTestPath(file)) throw new Error(`Invalid backend test path: ${file}`)
    if (unique.has(file)) throw new Error(`Duplicate backend test path: ${file}`)
    unique.add(file)
  }
  if (unique.size < total)
    throw new Error(`More backend shards (${total}) than files (${unique.size})`)

  const defaultMs = tier === 'core' ? DEFAULT_CORE_FILE_MS : DEFAULT_MIGRATION_FILE_MS
  const assignments: string[][] = Array.from({ length: total }, () => [])
  const estimatedShardMs = Array.from({ length: total }, () => 0)
  const unknownFiles: string[] = []
  const pinnedSet = new Set<string>()

  const lookupWeight = (file: string): number => {
    const known = weights[file]
    return typeof known === 'number' && Number.isFinite(known) && known >= 0 ? known : defaultMs
  }

  const weightOf = (file: string): number => {
    const known = weights[file]
    if (typeof known === 'number' && Number.isFinite(known) && known >= 0) return known
    unknownFiles.push(file)
    return defaultMs
  }

  if (tier === 'core' || tier === 'all') {
    for (const pinned of SHARD_1_PINNED_FILES) {
      if (!unique.has(pinned)) continue
      pinnedSet.add(pinned)
      assignments[0]!.push(pinned)
      estimatedShardMs[0]! += weightOf(pinned)
    }
  }

  const pinCorpusClusterToShard = (
    clusterFiles: readonly string[],
    targetShardIndex: number,
  ): void => {
    // RFC-705 T1e: Exclude MEMORY_HEAVY_BACKEND_TEST_FILES from shard pinning — they always run
    // in standalone units via `splitMemoryHeavyUnits`, so pinning them to Shard 2 stacked 3
    // `[HIGH-MEM]` processes on Shard 2 while Shards 3/4 had 0.
    const clusterHits = clusterFiles
      .filter(
        (file) =>
          unique.has(file) && !pinnedSet.has(file) && !MEMORY_HEAVY_BACKEND_TEST_SET.has(file),
      )
      .sort((a, b) => a.localeCompare(b))
    if (clusterHits.length === 0) return
    const emptyOtherShards = assignments.filter(
      (bucket, idx) => idx !== targetShardIndex && bucket.length === 0,
    ).length
    const remainingAfterCluster = unique.size - pinnedSet.size - clusterHits.length
    if (remainingAfterCluster < emptyOtherShards) return
    const rawWeights = clusterHits.map((file) => weightOf(file))
    const sortedWeights = [...rawWeights].sort((a, b) => a - b)
    const mid = Math.floor(sortedWeights.length / 2)
    const medianMs =
      sortedWeights.length % 2 === 1
        ? sortedWeights[mid]!
        : (sortedWeights[mid - 1]! + sortedWeights[mid]!) / 2
    const discountColdParse = medianMs > SHARED_CORPUS_COLD_PARSE_DISCOUNT_MS
    for (let idx = 0; idx < clusterHits.length; idx++) {
      const file = clusterHits[idx]!
      const rawMs = rawWeights[idx]!
      const effectiveMs =
        discountColdParse && idx > 0
          ? Math.max(SHARED_CORPUS_MIN_DISCOUNTED_MS, rawMs - SHARED_CORPUS_COLD_PARSE_DISCOUNT_MS)
          : rawMs
      pinnedSet.add(file)
      assignments[targetShardIndex]!.push(file)
      estimatedShardMs[targetShardIndex]! += effectiveMs
    }
  }

  // RFC-631 / RFC-704 T1a / RFC-705 T1e: cluster pure corpus-scanning guards onto shard 2 (index 1),
  // app corpus guards onto shard 3 (index 2), and in-memory corpus guards onto shard 4
  // (index 3 — avoiding Shard 1 which already carries the 45s `SHARD_1_SETUP_OFFSET_MS`),
  // so each shared non-isolated process parses `backendUnits(ROOT)` once via `census.ts`.
  // Also enabled on `tier === 'all'` (`backend-full-nightly`).
  if ((tier === 'core' || tier === 'all') && total >= 2) {
    pinCorpusClusterToShard(SHARED_CORPUS_CLUSTER_FILES, 1)
  }
  if ((tier === 'core' || tier === 'all') && total >= 4) {
    pinCorpusClusterToShard(SQLITE_APP_CORPUS_CLUSTER_FILES, 2)
    pinCorpusClusterToShard(SQLITE_INMEMORY_CORPUS_CLUSTER_FILES, 3)
  }

  const remaining = [...unique]
    .filter((file) => !pinnedSet.has(file))
    .map((file) => ({ file, ms: weightOf(file) }))
    .sort((a, b) => b.ms - a.ms || a.file.localeCompare(b.file))

  const emptyShardCount = assignments.filter((bucket) => bucket.length === 0).length
  if (remaining.length < emptyShardCount) {
    throw new Error(
      `Cannot fill ${total} non-empty backend shards after pinning ${pinnedSet.size} file(s)`,
    )
  }

  // RFC-632: internal LPT load array incorporates Shard 1's pre-test `opencode` install cost
  // without perturbing the reported file-weight sum in `estimatedShardMs`.
  const lptLoads = [...estimatedShardMs]
  const applyShard1Offset =
    (tier === 'core' || tier === 'all') && total > 1 && assignments[0]!.length > 0
  const setupOffset = options?.shard1SetupOffsetMs ?? SHARD_1_SETUP_OFFSET_MS
  if (applyShard1Offset && Number.isFinite(setupOffset) && setupOffset > 0) {
    lptLoads[0]! += setupOffset
  }

  let currentEmptyShards = emptyShardCount

  if (tier === 'migration' || tier === 'all') {
    // RFC-700 T1b: 2-stage PG-first LPT for tiers with a separate `--pg-workers` bottleneck.
    // Stage 1 balances PG-using files across shards (eliminating ~200-270s PG skew);
    // Stage 2 fills pure-SQLite files into the least total-loaded shards.
    const pgLoads = assignments.map((bucket) =>
      bucket.reduce(
        (sum, file) => sum + (isKnownPureSqliteBackendTest(file) ? 0 : lookupWeight(file)),
        0,
      ),
    )
    if (tier === 'all' && applyShard1Offset && Number.isFinite(setupOffset) && setupOffset > 0) {
      // Scale Shard 1's setup offset proportionally to `pgWorkers / workers` (3/4) so Shard 1's
      // PG workload also finishes in lockstep with Shards 2..N.
      pgLoads[0]! += Math.round(setupOffset * 0.75)
    }

    const pgRemaining = remaining.filter((entry) => !isKnownPureSqliteBackendTest(entry.file))
    const nonPgRemaining = remaining.filter((entry) => isKnownPureSqliteBackendTest(entry.file))
    let remainingTotal = remaining.length

    for (const { file, ms } of pgRemaining) {
      const mustFillEmpty = currentEmptyShards > 0 && remainingTotal <= currentEmptyShards
      let best = -1
      for (let candidate = 0; candidate < total; candidate++) {
        if (mustFillEmpty && assignments[candidate]!.length > 0) continue
        if (best === -1) {
          best = candidate
          continue
        }
        const candPg = pgLoads[candidate]!
        const bestPg = pgLoads[best]!
        const candLpt = lptLoads[candidate]!
        const bestLpt = lptLoads[best]!
        if (
          candPg < bestPg ||
          (candPg === bestPg && candLpt < bestLpt) ||
          (candPg === bestPg &&
            candLpt === bestLpt &&
            assignments[candidate]!.length === 0 &&
            assignments[best]!.length > 0)
        ) {
          best = candidate
        }
      }
      if (assignments[best]!.length === 0) currentEmptyShards--
      assignments[best]!.push(file)
      pgLoads[best]! += ms
      lptLoads[best]! += ms
      estimatedShardMs[best]! += ms
      remainingTotal--
    }

    for (const { file, ms } of nonPgRemaining) {
      const mustFillEmpty = currentEmptyShards > 0 && remainingTotal <= currentEmptyShards
      let best = -1
      for (let candidate = 0; candidate < total; candidate++) {
        if (mustFillEmpty && assignments[candidate]!.length > 0) continue
        if (best === -1) {
          best = candidate
          continue
        }
        const candMs = lptLoads[candidate]!
        const bestMs = lptLoads[best]!
        if (
          candMs < bestMs ||
          (candMs === bestMs &&
            assignments[candidate]!.length === 0 &&
            assignments[best]!.length > 0)
        ) {
          best = candidate
        }
      }
      if (assignments[best]!.length === 0) currentEmptyShards--
      assignments[best]!.push(file)
      lptLoads[best]! += ms
      estimatedShardMs[best]! += ms
      remainingTotal--
    }
  } else {
    for (let idx = 0; idx < remaining.length; idx++) {
      const { file, ms } = remaining[idx]!
      const remainingCount = remaining.length - idx
      const mustFillEmpty = currentEmptyShards > 0 && remainingCount <= currentEmptyShards
      let best = -1
      for (let candidate = 0; candidate < total; candidate++) {
        if (mustFillEmpty && assignments[candidate]!.length > 0) continue
        if (best === -1) {
          best = candidate
          continue
        }
        const candMs = lptLoads[candidate]!
        const bestMs = lptLoads[best]!
        if (
          candMs < bestMs ||
          (candMs === bestMs &&
            assignments[candidate]!.length === 0 &&
            assignments[best]!.length > 0)
        ) {
          best = candidate
        }
      }
      if (assignments[best]!.length === 0) currentEmptyShards--
      assignments[best]!.push(file)
      lptLoads[best]! += ms
      estimatedShardMs[best]! += ms
    }
  }

  if (assignments.some((bucket) => bucket.length === 0)) {
    throw new Error(`Backend shard plan produced an empty shard for ${tier} (${total} shards)`)
  }

  for (const bucket of assignments) bucket.sort((a, b) => a.localeCompare(b))
  unknownFiles.sort((a, b) => a.localeCompare(b))

  return {
    version: 1,
    tier,
    shard: { current, total },
    assignments,
    estimatedShardMs,
    unknownFiles,
  }
}

export function assertTimingsMatchPlannedFiles(
  timingsData: unknown,
  plannedFiles: readonly string[],
): void {
  if (timingsData === null || typeof timingsData !== 'object' || Array.isArray(timingsData))
    throw new Error('Backend timings output must be a JSON object')
  const doc = timingsData as { version?: unknown; files?: unknown }
  if (
    doc.version !== 1 ||
    doc.files === null ||
    typeof doc.files !== 'object' ||
    Array.isArray(doc.files)
  )
    throw new Error('Backend timings output has unsupported format')
  const recorded = doc.files as Record<string, unknown>
  const expected = [...plannedFiles].sort((a, b) => a.localeCompare(b))
  const actual = Object.keys(recorded).sort((a, b) => a.localeCompare(b))
  const missing = expected.filter((file) => !Object.hasOwn(recorded, file))
  const unexpected = actual.filter((file) => !expected.includes(file))
  if (missing.length || unexpected.length) {
    throw new Error(
      `Backend shard timings mismatch (missing=${missing.length}, unexpected=${unexpected.length}): ` +
        `missing=[${missing.slice(0, 5).join(', ')}] unexpected=[${unexpected.slice(0, 5).join(', ')}]`,
    )
  }
  for (const [file, ms] of Object.entries(recorded)) {
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0)
      throw new Error(`Invalid recorded duration for ${file}`)
  }
}
