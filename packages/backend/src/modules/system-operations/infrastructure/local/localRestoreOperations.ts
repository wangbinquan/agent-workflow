// RFC-715 — the restore operation of a standalone installation, put together: the file journal, the provider's
// generation mechanism (selected once: the open operation's provider, else the pointer's, else the configured one),
// the physical-operation view, the RFC-395 settle step and RFC-398's env-gated test checkpoint; the read-only plan;
// the offline administration verbs (resume / rollback hold the daemon lock). Composition only re-exports these.
import { existsSync, readFileSync, statSync } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'
import type { DatabaseConfig } from '@agent-workflow/shared'
import { createLogger } from '@/platform/logging/logger'
import {
  pointerConfiguration,
  requireDatabaseConfig,
} from '@/platform/persistence/databaseProviderRuntime'
import { readGenerationPointerV2 } from '@/platform/persistence/generationPointerV2'
import { buildPostgresqlSchemaPlan } from '@/platform/persistence/schema/postgresqlPlan'
import type { LogicalSchemaContract } from '@/platform/persistence/schemaContract'
import type { SchemaHistoryRuntime } from '@/platform/persistence/schema/history/runtime'
import type { RuntimeSchemaBinding } from '@/platform/persistence/schema/tables'
import { planRestore } from '@/platform/persistence/sqlite/systemProviderRestore'
import type { AdminRestorePlan } from '../../domain/recovery'
import {
  createRestoreOperationsApplication,
  type RestoreOperationsApplication,
} from '../../application/restoreOperations'
import type {
  RestoreGenerationAdapter,
  RestoreNormalizationParticipant,
} from '../../application/ports/restoreOperations'
import type { BackupArchiveMembers } from '../../application/ports/backupArchiveMembers'
import { readInstallationRefusal, type AskedInstallation } from '../epochSwitch/bootAdmission'
import { settleEpochSwitchBeforePointerReplacement } from '../epochSwitch/pointerReplacement'
import { autoUpgradeTestFailure } from './autoUpgradeTestFailure'
import { autoUpgradeTestCheckpoint } from './autoUpgradeTestHooks'
import {
  createFileRestoreOperationJournal,
  legacyRestorePending,
  restoreArtifactFacts,
} from './fileRestoreOperationJournal'
import { createFilePhysicalOperationsView } from './filePhysicalOperationsView'
import { admitUnpackedBackup } from './olderBackup'
import { readRestoreBinding } from './restoreBinding'
import { createSqliteRestoreGeneration } from './sqliteRestoreGeneration'
import { createLocalBackupOperations } from './localBackupOperations'
import {
  createRestoreArtifactVerifier,
  type RestoreArtifactVerifier,
} from './restoreArtifactVerification'
import {
  installationBelowFloor,
  sourceVersionUnsupported,
  upgradeFloorOf,
} from '../../domain/epochSwitch/upgradeFloor'
import { restoreOperationIdentity, type RestoreProvider } from '../../domain/restoreOperation'
import {
  createPostgresqlRestoreGeneration,
  restoreTargetNotEmpty,
} from '../postgresqlRestoreGeneration'
import { inspectPortableDatabaseBackup } from '../portableDatabaseRestore'
import {
  preflightPostgresqlTarget,
  PostgresqlPreflightError,
} from '@/platform/persistence/postgresqlPreflight'
import { createPostgresqlDatabaseRuntime } from '@/platform/persistence/postgresqlRuntime'
import { DomainError } from '@/platform/errors/domainErrors'
import {
  acquireLock,
  isProcessAlive,
  readLivePidFromLock,
} from '@/platform/execution/local/daemonLock'
import type { DatabaseProvider } from '@/platform/persistence/databaseProviders'

export interface LocalRestoreOperationsInput {
  readonly appHome: string
  readonly contract: LogicalSchemaContract
  readonly schemaHistory: SchemaHistoryRuntime
  /** The configured database (the PostgreSQL restore target). */
  readonly databaseConfig: DatabaseConfig
  /** The live schema a verification opens its client with (null: this assembly never verifies). */
  readonly liveSchema: RuntimeSchemaBinding | null
  /** Owner participants (bootstrap binds them); every driven restore runs them. */
  readonly normalization: readonly RestoreNormalizationParticipant[]
  /**
   * RFC-717: the archive members (bootstrap binds the owners' participants). Every assembly binds them — a daemon too:
   * it runs the restore door of `POST /api/restore`, whose skills payload check is the skills member's.
   */
  readonly members: BackupArchiveMembers
  readonly env?: Readonly<Record<string, string | undefined>>
  /** Instance port for tests (the factory graph injects it); the default is RFC-398's env-gated hook. */
  readonly checkpoint?: (point: string) => Promise<void>
  /** PostgreSQL seams for the server-less administration tests (RFC-349); the defaults are the real ones. */
  readonly inspectBackup?: typeof inspectPortableDatabaseBackup
  readonly preflightTarget?: typeof preflightPostgresqlTarget
  /**
   * RFC-716: the restore door's verifier. One per assembly (the planner and the operations share it); the CLI passes
   * the one its classification used, so the archive is read once.
   */
  readonly artifactVerifier?: RestoreArtifactVerifier
}

/** RFC-716: the assembly's restore inputs with its one door verifier (composition calls this; it has no branches). */
export function withRestoreArtifactVerifier(
  input: LocalRestoreOperationsInput,
): LocalRestoreOperationsInput & { readonly artifactVerifier: RestoreArtifactVerifier } {
  return { ...input, artifactVerifier: input.artifactVerifier ?? createRestoreArtifactVerifier() }
}

/** Null without a pointer. */
function pointerVersion(appHome: string): number | null {
  const path = join(appHome, 'database-generation.json')
  if (!existsSync(path)) return null
  return (
    (JSON.parse(readFileSync(path, 'utf8')) as { payload?: { version?: number } }).payload
      ?.version ?? 1
  )
}

function pointerProvider(appHome: string): DatabaseProvider | null {
  return pointerVersion(appHome) === 2
    ? readGenerationPointerV2(join(appHome, 'database-generation.json')).payload.provider
    : null
}

/**
 * RFC-749: a restore replaces the database the pointer names, and a pointer of the previous format names none it could
 * replace. Asked before the provider is resolved: that reads the pointer as one of this format.
 */
export function admitRestoreTarget(appHome: string, schemaHistory: SchemaHistoryRuntime): void {
  const floor = upgradeFloorOf(schemaHistory)
  if (floor && pointerVersion(appHome) === 1)
    throw sourceVersionUnsupported(
      installationBelowFloor(floor, { restorePending: legacyRestorePending(appHome) }),
    )
}

/** The PostgreSQL target: the pointer's profile when a pointer exists (it is authoritative), else the configuration. */
function postgresqlTargetConfig(appHome: string, config: DatabaseConfig) {
  const path = join(appHome, 'database-generation.json')
  return requireDatabaseConfig(
    existsSync(path) ? pointerConfiguration(config, readGenerationPointerV2(path)) : config,
    'postgresql',
  )
}

/**
 * RFC-398's env-gated test hooks (`AGENT_WORKFLOW_TEST_EPOCH_UPGRADE`; no I/O without it): a barrier at every restore
 * checkpoint, and an injected failure where the test placed a file named after the point.
 */
async function restoreTestCheckpoint(point: string): Promise<void> {
  await autoUpgradeTestCheckpoint(point)
  if (autoUpgradeTestFailure(point)) throw new Error(`test failure injected at ${point}`)
}

/** An assembly without the live schema (a daemon) stages, lists and cancels restores; verifying one there is a fault. */
function verificationSchema(input: LocalRestoreOperationsInput): RuntimeSchemaBinding {
  return (
    input.liveSchema ??
    new Proxy({} as RuntimeSchemaBinding, {
      get() {
        throw new Error('restore-verification-unavailable: this assembly cannot verify a restore')
      },
    })
  )
}

/** One restore mechanism per provider, selected by table (exhaustive over the providers). */
const RESTORE_GENERATIONS = {
  sqlite: (input: LocalRestoreOperationsInput, checkpoint: (point: string) => Promise<void>) =>
    createSqliteRestoreGeneration({
      appHome: input.appHome,
      contract: input.contract,
      schemaHistory: input.schemaHistory,
      liveSchema: verificationSchema(input),
      normalization: input.normalization,
      members: input.members,
      checkpoint,
      // RFC-716: the safety copies are backups (published, read back, with receipts naming this operation).
      safetyCopies: (request) =>
        createLocalBackupOperations({ appHome: input.appHome }).preRestoreCopies(request),
    }),
  postgresql: (input: LocalRestoreOperationsInput, checkpoint: (point: string) => Promise<void>) =>
    createPostgresqlRestoreGeneration({
      appHome: input.appHome,
      databaseConfig: postgresqlTargetConfig(input.appHome, input.databaseConfig),
      headContract: input.contract,
      contract: input.contract,
      plan: buildPostgresqlSchemaPlan(input.contract, { schemaHistory: input.schemaHistory }),
      schemaHistory: input.schemaHistory,
      liveSchema: verificationSchema(input),
      normalization: input.normalization,
      members: input.members,
      checkpoint,
      env: input.env,
      ...(input.inspectBackup === undefined ? {} : { inspectBackup: input.inspectBackup }),
      ...(input.preflightTarget === undefined ? {} : { preflightTarget: input.preflightTarget }),
    }),
} satisfies Record<
  RestoreProvider,
  (
    input: LocalRestoreOperationsInput,
    checkpoint: (point: string) => Promise<void>,
  ) => RestoreGenerationAdapter
>

export function createLocalRestoreOperations(
  input: LocalRestoreOperationsInput,
): RestoreOperationsApplication {
  const checkpoint = input.checkpoint ?? restoreTestCheckpoint
  const verifier = input.artifactVerifier ?? createRestoreArtifactVerifier()
  const journal = createFileRestoreOperationJournal({ appHome: input.appHome, checkpoint })
  const log = createLogger('restore')
  let adapter: RestoreGenerationAdapter | undefined
  const select = (): RestoreGenerationAdapter => {
    const open = journal
      .list()
      .find(
        (operation) =>
          operation.payload.status !== 'canceled' &&
          operation.payload.status !== 'rolled-back' &&
          (operation.payload.status === 'open' || operation.payload.result?.cleaned === false),
      )
    const provider =
      open?.payload.provider ?? pointerProvider(input.appHome) ?? input.databaseConfig.provider
    return RESTORE_GENERATIONS[provider](input, checkpoint)
  }
  return createRestoreOperationsApplication({
    journal,
    adapter: () => (adapter ??= select()),
    physical: createFilePhysicalOperationsView({ appHome: input.appHome, restores: false }),
    settleEpochSwitch: () =>
      settleEpochSwitchBeforePointerReplacement({
        appHome: input.appHome,
        env: input.env,
        schemaHistory: input.schemaHistory,
      }),
    // RFC-716: the door reads the archive once; its digest is the operation's `artifactDigest`.
    digestOf: (path) => verifier.digest(path, restoreArtifactFacts),
    async checkArtifact(path) {
      await verifier.verify(path)
    },
    owner: () => ({
      pid: process.pid,
      host: hostname().slice(0, 255),
      nonce: crypto.randomUUID().replaceAll('-', '').slice(0, 16),
      at: Date.now(),
    }),
    checkpoint,
    now: Date.now,
    log,
  })
}

/** The read-only plan (`restore <tarball>` / `--dry-run`), unchanged by RFC-715. */
type RestorePlannerInput = {
  readonly appHome: string
  readonly provider: RestoreProvider
  readonly contract: LogicalSchemaContract
  readonly schemaHistory: SchemaHistoryRuntime
  readonly databaseConfig: DatabaseConfig
  readonly env?: Readonly<Record<string, string | undefined>>
  /** RFC-715: a request that would only return a recorded result does not need an empty target. */
  readonly duplicateOf?: (artifactPath: string) => Promise<unknown>
  /** RFC-715: the operation a request would drive (the target may hold its own half-finished copy). */
  readonly operationIdFor?: (artifactPath: string) => Promise<string>
  /** RFC-716: the assembly's door verifier (the plan names the receipt of the archive it verified). */
  readonly artifactVerifier?: RestoreArtifactVerifier
}
type RestorePlanner = (
  artifactPath: string,
  options: Readonly<{ skipIntegrityCheck: boolean }>,
) => Promise<AdminRestorePlan>
type ProviderRestorePlanner = (
  artifactPath: string,
  options: Readonly<{ skipIntegrityCheck: boolean }>,
) => Promise<Omit<AdminRestorePlan, 'receipt'>>

/** The read-only plan (`restore <tarball>` / `--dry-run`) per provider, unchanged by RFC-715. */
const RESTORE_PLANNERS = {
  sqlite:
    (input: RestorePlannerInput): ProviderRestorePlanner =>
    async (artifactPath, options) => {
      const plan = await planRestore(artifactPath, {
        appHome: input.appHome,
        migrationsFolder: '',
        skipIntegrityCheck: options.skipIntegrityCheck,
        schemaHistory: input.schemaHistory,
        admitArchive: (extracted) => admitUnpackedBackup(extracted, input),
      })
      return {
        backupKind: plan.manifest?.kind ?? null,
        backupMigrationCreatedAt: plan.backupLastCreatedAt,
        binaryMigrationCreatedAt: plan.currentMaxWhen,
        direction: plan.direction,
      }
    },
  postgresql:
    (input: RestorePlannerInput): ProviderRestorePlanner =>
    async (artifactPath) => {
      const inspection = await inspectPortableDatabaseBackup({
        headContract: input.contract,
        tarballPath: artifactPath,
        appHome: input.appHome,
        restoreOperationId: `dbm_restore_inspect_${crypto.randomUUID().replaceAll('-', '')}`,
        contract: input.contract,
        schemaHistory: input.schemaHistory,
        admitArchive: (extracted) => admitUnpackedBackup(extracted, input),
      })
      const target = postgresqlTargetConfig(input.appHome, input.databaseConfig)
      const runtime = createPostgresqlDatabaseRuntime({
        config: { ...target, poolMax: 1 },
        generationId: 'dbg_restore_plan',
        env: input.env,
      })
      // The operation the request would drive: the target may already hold its own half-finished copy.
      const operationId =
        (await input.operationIdFor?.(artifactPath)) ??
        restoreOperationIdentity({
          artifactDigest: (await restoreArtifactFacts(artifactPath)).digest,
          boundGenerationId: readRestoreBinding(input.appHome).generationId,
        }).operationId
      try {
        if ((await input.duplicateOf?.(artifactPath)) == null)
          await preflightPostgresqlTarget({ runtime, operationId })
      } catch (error) {
        // The plan of a PostgreSQL restore checks the target as before.
        if (
          error instanceof PostgresqlPreflightError &&
          error.code === 'postgresql-target-not-empty'
        )
          throw await restoreTargetNotEmpty({ ...input, database: target })
        throw error
      } finally {
        await runtime.close()
      }
      const migrationAt = inspection.manifest.migration.lastCreatedAt
      return {
        backupKind: inspection.manifest.kind,
        backupMigrationCreatedAt: migrationAt,
        binaryMigrationCreatedAt: migrationAt ?? 0,
        direction: 'same',
      }
    },
} satisfies Record<RestoreProvider, (input: RestorePlannerInput) => ProviderRestorePlanner>

export function createLocalRestorePlanner(input: RestorePlannerInput): RestorePlanner {
  const plan = RESTORE_PLANNERS[input.provider](input)
  const verifier = input.artifactVerifier ?? createRestoreArtifactVerifier()
  // RFC-716: the plan passes the door too, and names the backup the archive is (its receipt, matched by the digest
  // the door verified; free when the classification or the operations already read it with this verifier).
  return async (artifactPath, options) => {
    if (!options.skipIntegrityCheck && !statSync(artifactPath).isDirectory())
      await verifier.verify(artifactPath)
    const planned = await plan(artifactPath, options)
    const receipt = verifier.receiptFor(input.appHome, artifactPath)
    return {
      ...planned,
      receipt:
        receipt === null
          ? null
          : {
              backupId: receipt.backupId,
              kind: receipt.kind,
              verifiedAt: receipt.times.verifiedAt,
            },
    }
  }
}

/** One restore operations application per assembly, built on first use (a dry run never opens the provider). */
export function lazyLocalRestoreOperations(
  input: LocalRestoreOperationsInput,
): () => RestoreOperationsApplication {
  let operations: RestoreOperationsApplication | undefined
  return () => (operations ??= createLocalRestoreOperations(input))
}

export interface LocalRestoreOperationCommands {
  status(): ReturnType<RestoreOperationsApplication['status']>
  resume(operationId: string): ReturnType<RestoreOperationsApplication['resume']>
  rollback(operationId: string): ReturnType<RestoreOperationsApplication['rollback']>
  cancel(): ReturnType<RestoreOperationsApplication['cancel']>
}

/** Resume and rollback replace live state: the daemon must be stopped and its lock held for the duration. */
function withDaemonStopped(lockPath: string) {
  return async <T>(body: () => Promise<T>): Promise<T> => {
    const pid = readLivePidFromLock(lockPath)
    if (pid !== null && isProcessAlive(pid))
      throw new DomainError(
        'daemon-running',
        `a daemon is running (pid ${pid}); stop it first: agent-workflow stop`,
        'conflict',
        { pid },
      )
    const lock = acquireLock(lockPath)
    try {
      return await body()
    } finally {
      lock.release()
    }
  }
}

/** `restore status | resume | rollback | cancel` of the CLI. */
export function createLocalRestoreOperationCommands(
  resolve: () => RestoreOperationsApplication,
  lockPath: string,
): LocalRestoreOperationCommands {
  const stopped = withDaemonStopped(lockPath)
  return Object.freeze({
    status: () => resolve().status(),
    resume: (operationId: string) => stopped(() => resolve().resume(operationId)),
    rollback: (operationId: string) => stopped(() => resolve().rollback(operationId)),
    // Under the daemon lock like resume / rollback: a running cold restore (or a booting daemon applying a staged one)
    // holds it, so the CLI never removes an operation's files from under its driver (implementation gate S3). A running
    // daemon cancels in process through `DELETE /api/restore/pending`.
    cancel: () => stopped(() => resolve().cancel()),
  })
}

/**
 * RFC-749: a restore that a release of the previous format staged is no operation here. Where that installation is too old,
 * `status` and `cancel` say what every other command says to it, which begins with that restore.
 */
export function withOlderRestoreNamed(
  commands: LocalRestoreOperationCommands,
  installation: AskedInstallation,
): LocalRestoreOperationCommands {
  const orOlder = async <Result extends { readonly operation: unknown }>(
    asked: Promise<Result>,
  ): Promise<Result> => {
    const result = await asked
    if (result.operation === null && legacyRestorePending(installation.appHome)) {
      const refusal = await readInstallationRefusal({ ...installation, endsUpgrades: true })
      if (refusal !== null) throw sourceVersionUnsupported(refusal)
    }
    return result
  }
  return Object.freeze({
    ...commands,
    status: () => orOlder(commands.status()),
    cancel: () => orOlder(commands.cancel()),
  })
}
