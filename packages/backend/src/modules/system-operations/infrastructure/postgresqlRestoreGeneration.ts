// RFC-715 — the standalone PostgreSQL restore mechanism. The target is the configured database, which must be empty
// or hold this operation's own half-finished copy (the existing preflight). The logical copy runs with the operation
// id as its run id and resumes by chunk; the restored generation is a NEW id (`dbg_restore_<h>`, never the live one —
// research M9), activated after the copy verified; config and skills are swapped in only AFTER activation (each step
// journaled); the pointer is always rewritten. Every target stage resumes: `prepared` replays, `verified` activates,
// `activated` / `finalized` skip ahead (research M12). `markFinalized` follows verification (cleanup).
// RFC-717: the skills tree (door check — new here, the same rule as SQLite's —, stage, swap) and the worktree
// reconstruction are their owners' archive members (`BackupArchiveMembers`, bound by bootstrap).
import type { DatabaseConfig } from '@agent-workflow/shared'
import { resolveConfigurationValue } from '@/platform/configuration/configurationValues'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { bumpRecoveryCounter } from '@/platform/health/recoveryCounters'
import { extractTarGz } from '@/platform/persistence/archive'
import { readLogicalArtifactManifest } from '@/platform/persistence/logicalArtifactFiles'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import {
  readGenerationPointerV2,
  retainGenerationPointer,
  writeGenerationPointerV2,
} from '@/platform/persistence/generationPointerV2'
import { migrationPostgresqlRuntime } from '@/platform/persistence/migration/freeze/postgresqlDatabases'
import { createPostgresqlDatabaseClient } from '@/platform/persistence/postgresqlDatabaseClient'
import { openPostgresqlLogicalTarget } from '@/platform/persistence/postgresqlLogicalTarget'
import {
  preflightPostgresqlTarget,
  PostgresqlPreflightError,
} from '@/platform/persistence/postgresqlPreflight'
import { environmentPostgresqlProfileRef } from '@/platform/persistence/postgresqlProfileRef'
import {
  createPostgresqlDatabaseRuntime,
  type InstrumentedPostgresqlDatabaseRuntime,
} from '@/platform/persistence/postgresqlRuntime'
import type { PostgresqlSchemaPlan } from '@/platform/persistence/schema/postgresqlPlan'
import type { LogicalSchemaContract } from '@/platform/persistence/schemaContract'
import type { SchemaHistoryRuntime } from '@/platform/persistence/schema/history/runtime'
import type { RuntimeSchemaBinding } from '@/platform/persistence/schema/tables'
import { DomainError } from '@/platform/errors/domainErrors'
import type {
  RestoreGenerationAdapter,
  RestoreNormalizationParticipant,
  RestoreStageInput,
  RestoreTestCheckpoint,
} from '../application/ports/restoreOperations'
import { sourceVersionUnsupported } from '../domain/epochSwitch/upgradeFloor'
import type { RestoreReplaceStep } from '../domain/restoreOperation'
import type { BackupArchiveMembers } from '../application/ports/backupArchiveMembers'
import { readDatabaseToKeep, type AskedInstallation } from './epochSwitch/bootAdmission'
import { flushEpochFile, syncEpochDirectory } from './epochSwitch/fileJournal'
import { admitUnpackedBackup } from './local/olderBackup'
import { readRestoreBinding, RestoreVerificationError } from './local/restoreBinding'
import {
  clearRestoreVerifyProgress,
  verifyRestoredCountsAndNormalize,
} from './local/restoreVerifyProgress'
import {
  inspectPortableDatabaseBackup,
  logicalTableRows,
  readExtractedPortableDatabaseBackup,
  replayExtractedPortableDatabaseBackup,
} from './portableDatabaseRestore'
import { createRecoveryEventRows } from './recoveryEventRows'

type PostgresqlDatabaseConfig = Extract<DatabaseConfig, { provider: 'postgresql' }>

/** What a restore, or its plan, says when the target holds something else than its own half-finished copy. */
export async function restoreTargetNotEmpty(input: AskedInstallation): Promise<DomainError> {
  const kept = await readDatabaseToKeep(input).catch(() => null)
  return kept === null
    ? new DomainError(
        'postgresql-restore-target-not-empty',
        'PostgreSQL restore requires the configured database profile to point at an empty target or the same resumable restore operation; stop writes, switch the profile to an empty target, and retry',
        'conflict',
        undefined,
      )
    : sourceVersionUnsupported(kept)
}

const POINTER = 'database-generation.json'

async function targetStage(
  runtime: InstrumentedPostgresqlDatabaseRuntime,
  operationId: string,
): Promise<string | null> {
  const pool = runtime.providerPool('migration')
  const present = await pool.unsafe(
    "SELECT 1 FROM information_schema.tables WHERE table_schema = 'agent_workflow_meta' AND table_name = 'migration_records' AND table_type = 'BASE TABLE'",
  )
  if (present.length === 0) return null
  const rows = await pool.unsafe(
    `SELECT record_json FROM "agent_workflow_meta"."migration_records" WHERE run_id = $1 AND unit_id = 'epoch2-copy' AND ordinal = 0`,
    [operationId],
  )
  if (rows[0] === undefined) return null
  return String((JSON.parse(String(rows[0].record_json)) as { stage?: unknown }).stage)
}

export function createPostgresqlRestoreGeneration(input: {
  readonly appHome: string
  readonly databaseConfig: PostgresqlDatabaseConfig
  readonly headContract: LogicalSchemaContract
  readonly contract: LogicalSchemaContract
  readonly plan: PostgresqlSchemaPlan
  readonly schemaHistory: SchemaHistoryRuntime
  readonly liveSchema: RuntimeSchemaBinding
  readonly normalization: readonly RestoreNormalizationParticipant[]
  /** RFC-717: the archive members a restore puts back (the skills tree, the captured worktrees). */
  readonly members: Pick<BackupArchiveMembers, 'skills' | 'worktrees'>
  readonly checkpoint: RestoreTestCheckpoint
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly now?: () => number
  /** Seams for the server-less administration tests (RFC-349); the default is the real artifact inspection. */
  readonly inspectBackup?: typeof inspectPortableDatabaseBackup
  /** Seam for the server-less administration tests (RFC-349); the default is the real target preflight. */
  readonly preflightTarget?: typeof preflightPostgresqlTarget
}): RestoreGenerationAdapter {
  const appHome = input.appHome
  const pointerPath = join(appHome, POINTER)
  const now = input.now ?? Date.now
  const runtimeFor = (generationId: string) =>
    createPostgresqlDatabaseRuntime({
      // A restore holds one copy connection and one client connection at a time.
      config: { ...input.databaseConfig, poolMax: 2 },
      generationId,
      env: input.env,
    })
  const withRuntime = async <T>(
    generationId: string,
    body: (runtime: InstrumentedPostgresqlDatabaseRuntime) => Promise<T>,
  ): Promise<T> => {
    const runtime = runtimeFor(generationId)
    try {
      return await body(runtime)
    } finally {
      await runtime.close()
    }
  }
  const assertTarget = async (
    runtime: InstrumentedPostgresqlDatabaseRuntime,
    operationId: string,
  ) => {
    try {
      await (input.preflightTarget ?? preflightPostgresqlTarget)({ runtime, operationId })
    } catch (error) {
      if (error instanceof PostgresqlPreflightError && error.code === 'postgresql-target-not-empty')
        throw await restoreTargetNotEmpty({ ...input, database: input.databaseConfig })
      throw error
    }
  }
  const openTarget = (
    runtime: InstrumentedPostgresqlDatabaseRuntime,
    operationId: string,
    sourceGenerationId: string,
  ) =>
    openPostgresqlLogicalTarget({
      headContract: input.headContract,
      runtime: migrationPostgresqlRuntime(runtime),
      operationId,
      sourceGenerationId,
      contract: input.contract,
      plan: input.plan,
      schemaHistory: input.schemaHistory,
    })
  const paths = (work: string) => ({
    extract: join(work, 'extract'),
    staged: join(work, 'staged'),
    previous: join(work, 'previous'),
  })
  const countRows = async (runtime: InstrumentedPostgresqlDatabaseRuntime) => {
    const pool = runtime.providerPool('migration')
    const rows: Record<string, number> = {}
    for (const table of input.contract.tables) {
      const name = table.providerTables.postgresql
      if (name === undefined) continue
      const count = await pool.unsafe(
        `SELECT COUNT(*) AS count FROM "agent_workflow"."${name.replaceAll('"', '""')}"`,
      )
      rows[name] = Number(count[0]?.count)
    }
    return rows
  }
  const profileRef = (): string => {
    if (existsSync(pointerPath)) {
      const pointer = readGenerationPointerV2(pointerPath)
      if (pointer.payload.database.kind === 'postgresql-target')
        return pointer.payload.database.profileRef
    }
    return environmentPostgresqlProfileRef(
      input.databaseConfig.urlEnv,
      input.databaseConfig.databaseName,
    )
  }

  const adapter: RestoreGenerationAdapter = {
    provider: 'postgresql',
    replaceSteps: [
      'generation-activated',
      'config-swapped',
      'skills-swapped',
      'pointer-retained',
      'pointer-written',
    ],

    binding: () => readRestoreBinding(appHome),

    async validate({ artifactPath, operationId, options, mode }) {
      const inspection = await (input.inspectBackup ?? inspectPortableDatabaseBackup)({
        headContract: input.headContract,
        tarballPath: artifactPath,
        appHome,
        restoreOperationId: operationId,
        contract: input.contract,
        schemaHistory: input.schemaHistory,
        admitArchive: (extracted) => admitUnpackedBackup(extracted, input),
        // RFC-717: the skills payload check SQLite's door always made (an archive with skill rows and no `skills/` tree
        // used to be accepted here and restored an empty tree), over the logical manifest's row counts.
        inspectExtracted: (extracted, verified) =>
          input.members.skills.validate(
            extracted,
            { tableRows: logicalTableRows(verified), rawDatabase: null },
            {
              skipIntegrityCheck: options.skipIntegrityCheck,
              refusal: mode === 'cold' ? 'restore refused' : 'stage refused',
            },
          ),
      })
      await withRuntime(`dbg_restore_preflight`, (runtime) => assertTarget(runtime, operationId))
      return {
        direction:
          inspection.manifest.database.schemaDigest === input.contract.digest
            ? ('same' as const)
            : ('forward' as const),
      }
    },

    async stage({ operation, artifactPath, workDirectory }, writing) {
      const p = operation.payload
      const { extract, staged } = paths(workDirectory)
      rmSync(extract, { recursive: true, force: true })
      mkdirSync(extract, { recursive: true })
      await extractTarGz(artifactPath, extract)
      // Again: another release may have accepted this operation.
      await admitUnpackedBackup(extract, input)
      const read = await readExtractedPortableDatabaseBackup({
        stagingDirectory: extract,
        headContract: input.headContract,
        schemaHistory: input.schemaHistory,
        contract: input.contract,
      })
      const sourceGenerationId = read.envelope.payload.sourceGenerationId
      // RFC-717: the door's skills check again before anything is written (as SQLite's stage does; a staged restore an
      // older binary accepted never passed it at the door).
      await input.members.skills.validate(
        extract,
        {
          tableRows: logicalTableRows({
            manifest: readLogicalArtifactManifest(
              join(extract, read.manifest.database.logicalPath, 'logical-manifest.json'),
            ),
          }),
          rawDatabase: null,
        },
        { skipIntegrityCheck: p.options.skipIntegrityCheck, refusal: 'restore refused' },
      )
      // The backup's config keeps the admitted PostgreSQL profile: a portable archive may come from SQLite or another
      // server, and its own `database` section must not move this installation (RFC-349). Missing fields take the
      // defaults the daemon itself fills in when it reads a config (a sparse config used to fail the restore after the
      // copy). Checked before the copy writes anything.
      rmSync(staged, { recursive: true, force: true })
      mkdirSync(staged, { recursive: true })
      const restoredConfig = existsSync(join(extract, 'config.json'))
      if (restoredConfig) {
        const raw = JSON.parse(readFileSync(join(extract, 'config.json'), 'utf8')) as unknown
        if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
          throw new Error('portable restore config must be an object')
        const pinned = resolveConfigurationValue({ ...raw, database: input.databaseConfig })
        writeFileSync(join(staged, 'config.json'), `${JSON.stringify(pinned, null, 2)}\n`, 'utf8')
      }
      const tableRows = await withRuntime(p.generationId, async (runtime) => {
        const stage = await targetStage(runtime, p.operationId)
        if (stage === null || stage === 'prepared') {
          await assertTarget(runtime, p.operationId)
          writing()
          const target = await openTarget(runtime, p.operationId, sourceGenerationId)
          let chunks = 0
          try {
            await replayExtractedPortableDatabaseBackup({
              stagingDirectory: extract,
              headContract: input.headContract,
              schemaHistory: input.schemaHistory,
              contract: input.contract,
              restoreOperationId: p.operationId,
              // The test checkpoint after the first committed chunk is the "mid-copy" kill point.
              target: {
                ...target,
                async copyChunk(table, chunk, at) {
                  await target.copyChunk(table, chunk, at)
                  if (++chunks === 1) await input.checkpoint('restore-stage-copied')
                },
              },
              now,
            })
          } finally {
            await target.close()
          }
        }
        return await countRows(runtime)
      })
      await input.checkpoint('restore-stage-published')
      const { restored: restoredSkills } = await input.members.skills.stage(extract, staged)
      return {
        direction: read.sourceContract.digest === input.contract.digest ? 'same' : 'forward',
        migrated: false,
        safetyBackupPath: null,
        filesystemSafetyBackupPath: null,
        restoredConfig,
        restoredSkills,
        includesWorktrees: read.manifest.includesWorktrees === true,
        sourceGenerationId,
        tableRows,
      }
    },

    async replaceStep(step: RestoreReplaceStep, { operation, workDirectory }: RestoreStageInput) {
      const p = operation.payload
      const { staged, previous } = paths(workDirectory)
      mkdirSync(previous, { recursive: true })
      switch (step) {
        case 'generation-activated': {
          const sourceGenerationId = p.staged?.sourceGenerationId
          if (!sourceGenerationId) throw new Error('restore-staged-source-generation-missing')
          await withRuntime(p.generationId, async (runtime) => {
            const target = await openTarget(runtime, p.operationId, sourceGenerationId)
            try {
              const stage = await targetStage(runtime, p.operationId)
              if (stage === 'verified') {
                await target.prepareGeneration({ generationId: p.generationId, sourceGenerationId })
                await target.activateGeneration(p.generationId, now())
              } else if (stage !== 'activated' && stage !== 'finalized')
                throw new Error(`restore-target-stage-unexpected: ${stage ?? 'none'}`)
              await target.assertReady(p.generationId)
            } finally {
              await target.close()
            }
          })
          return
        }
        case 'config-swapped': {
          if (!existsSync(join(staged, 'config.json'))) return
          const live = join(appHome, 'config.json')
          if (existsSync(live) && !existsSync(join(previous, 'config.json'))) {
            renameSync(live, join(previous, 'config.json'))
            syncEpochDirectory(previous)
          }
          // RFC-716: the temporary carries its writer's pid (the backup sweep removes one a killed writer left).
          const temporary = `${live}.restore-${process.pid}-${crypto.randomUUID()}.tmp`
          copyFileSync(join(staged, 'config.json'), temporary)
          flushEpochFile(temporary)
          renameSync(temporary, live)
          syncEpochDirectory(appHome)
          return
        }
        case 'skills-swapped':
          await input.members.skills.swap(staged, previous, appHome)
          return
        case 'pointer-retained':
          retainGenerationPointer(pointerPath, p.operationId)
          return
        case 'pointer-written': {
          if (existsSync(pointerPath)) {
            const current = readGenerationPointerV2(pointerPath)
            if (current.payload.generationId === p.generationId) return
            if (current.digest !== p.boundPointerDigest)
              throw new Error(
                `restore-pointer-changed: the live pointer is ${current.payload.generationId}, not the bound ${p.boundGenerationId}`,
              )
          } else if (p.boundPointerDigest !== null)
            throw new Error('restore-pointer-changed: the bound pointer disappeared')
          const head = input.schemaHistory.head()
          writeGenerationPointerV2({
            pointerPath,
            payload: {
              version: 2,
              schemaEpoch: 2,
              generationId: p.generationId,
              provider: 'postgresql',
              role: 'installed',
              database: { kind: 'postgresql-target', profileRef: profileRef() },
              contractDigest: head.contract.contract.digest,
              planDigest: head.postgresql.digest,
              operationId: p.operationId,
              manifestDigest: p.artifactDigest,
              activatedAt: now(),
              previous:
                p.boundGenerationId === null || p.boundPointerDigest === null
                  ? null
                  : { generationId: p.boundGenerationId, pointerDigest: p.boundPointerDigest },
            },
          })
          return
        }
      }
    },

    async verify({ operation, workDirectory }) {
      const p = operation.payload
      const staged = p.staged
      if (staged === null)
        throw new RestoreVerificationError('restore verification has no staged receipt')
      const pointer = readGenerationPointerV2(pointerPath)
      if (pointer.payload.generationId !== p.generationId)
        throw new RestoreVerificationError('the pointer does not name the restored generation')
      return await withRuntime(p.generationId, async (runtime) => {
        const pool = runtime.providerPool('migration')
        const active = await pool.unsafe(
          `SELECT generation_id FROM "agent_workflow_meta"."generations" WHERE state = 'active'`,
        )
        if (active.length !== 1 || active[0]!.generation_id !== p.generationId)
          throw new RestoreVerificationError('the restored generation is not the single active one')
        const client = createPostgresqlDatabaseClient(runtime, { liveSchema: input.liveSchema })
        const at = now()
        // The count against the staged receipt, then each owner in its own transaction — resumable: a resume after a
        // committed normalization no longer recounts rows that normalization changed (RFC-717 research D1).
        const normalized = await verifyRestoredCountsAndNormalize({
          workDirectory,
          generationId: p.generationId,
          stagedRows: staged.tableRows,
          count: () => countRows(runtime),
          participants: input.normalization,
          normalize: (participant) =>
            databaseSessionFor(client).transaction((tx) =>
              participant.normalize(tx, { restoreOperationId: p.operationId, now: at }),
            ),
          checkpoint: input.checkpoint,
        })
        // RFC-717: the worktree member records what it creates in the work directory (a resume redoes a half-built one).
        const worktrees = staged.includesWorktrees
          ? await input.members.worktrees.reconstruct(
              client,
              paths(workDirectory).extract,
              workDirectory,
              { checkpoint: input.checkpoint },
            )
          : null
        const eventId = `rst_${p.operationId.slice('dbm_restore_'.length)}`
        const recorded = await pool.unsafe(
          `SELECT 1 FROM "agent_workflow"."recovery_events" WHERE id = $1`,
          [eventId],
        )
        if (recorded.length === 0) {
          bumpRecoveryCounter('restore')
          await createRecoveryEventRows(client).append({
            id: eventId,
            taskId: null,
            nodeRunId: null,
            actor: 'system',
            kind: 'restore',
            reason: `restore operation ${p.operationId} (${p.mode}, direction=${staged.direction})`,
            beforeJson: null,
            afterJson: JSON.stringify({
              operationId: p.operationId,
              previousGenerationId: p.boundGenerationId,
              generationId: p.generationId,
              artifactDigest: p.artifactDigest,
              safetyBackupPath: null,
              direction: staged.direction,
              normalized,
              worktreesReconstructed: worktrees?.reconstructed.length ?? 0,
            }),
            createdAt: at,
          })
        }
        await input.checkpoint('restore-verify-recorded')
        await pool.unsafe(
          `UPDATE "agent_workflow_meta"."first_write" SET first_live_write_at = NULL WHERE generation_id = $1`,
          [p.generationId],
        )
        return {
          normalized,
          worktreesReconstructed: worktrees?.reconstructed.length ?? 0,
          ...(worktrees !== null && worktrees.skipped.length > 0
            ? { worktreesSkipped: worktrees.skipped }
            : {}),
        }
      })
    },

    async cleanup({ operation, workDirectory }) {
      const p = operation.payload
      const sourceGenerationId = p.staged?.sourceGenerationId
      if (sourceGenerationId)
        await withRuntime(p.generationId, async (runtime) => {
          const stage = await targetStage(runtime, p.operationId)
          if (stage === 'finalized') return
          const target = await openTarget(runtime, p.operationId, sourceGenerationId)
          try {
            await target.markFinalized(now())
          } finally {
            await target.close()
          }
        })
      const { extract, staged } = paths(workDirectory)
      rmSync(extract, { recursive: true, force: true })
      rmSync(staged, { recursive: true, force: true })
      clearRestoreVerifyProgress(workDirectory)
      rmSync(join(appHome, 'restore-operations', p.operationId, 'artifact.tar.gz'), { force: true })
      const root = join(appHome, 'restore-operations')
      for (const name of existsSync(root) ? readdirSync(root) : []) {
        if (!name.startsWith('dbm_restore_') || name === p.operationId) continue
        rmSync(join(root, name, 'work', 'previous'), { recursive: true, force: true })
        rmSync(join(appHome, `.${name}-previous-pointer.json`), { force: true })
      }
    },

    async firstLiveWriteAt(operation) {
      return await withRuntime(operation.payload.generationId, async (runtime) => {
        const pool = runtime.providerPool('migration')
        const present = await pool.unsafe(
          "SELECT 1 FROM information_schema.tables WHERE table_schema = 'agent_workflow_meta' AND table_name = 'first_write' AND table_type = 'BASE TABLE'",
        )
        if (present.length === 0) return null
        const rows = await pool.unsafe(
          `SELECT first_live_write_at FROM "agent_workflow_meta"."first_write" WHERE generation_id = $1`,
          [operation.payload.generationId],
        )
        const value = rows[0]?.first_live_write_at
        return value === undefined || value === null ? null : Number(value)
      })
    },

    async rollback() {
      throw new DomainError(
        'restore-rollback-not-eligible',
        'PostgreSQL restores cannot be rolled back: the previous generation is not kept; restore another backup',
        'conflict',
        { reason: 'postgresql' },
      )
    },
  }
  return Object.freeze(adapter)
}
