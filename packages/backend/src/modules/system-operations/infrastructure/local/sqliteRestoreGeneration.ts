// RFC-715 — the SQLite restore mechanism: every restore installs a NEW generation directory and switches the
// pointer once.
//
//   stage    extract and check the archive (version gate, pre-migration binary gate, WAL consolidation, quick_check,
//            raw vs logical payload, skills payload), take the pre-restore safety backups, build
//            `databases/.<gen>.tmp/db.sqlite` (schema history forward, the backup's active generation retired, `<gen>`
//            active with an empty first-write marker), rename it to `databases/<gen>/`, stage config / skills;
//   replace  config and skills move to `work/previous/` and the staged ones in (each step journaled and idempotent),
//            the live pointer bytes are retained, the pointer v2 is written (`operationId`, `previous`, the new path);
//   verify   the new generation opens through `openDb` with its `generationId` (integrity, history, fence), its row counts
//            equal the staged receipt, the owners normalise their rows, the restore is recorded in `recovery_events`,
//            and the first-write marker those writes stamped is cleared (no business write yet — the rollback window);
//   rollback the retained pointer bytes, config and skills go back; the new generation directory is removed.
// The previous generation directory is left intact until the NEXT restore verifies.
//
// RFC-717: the skills tree (door check, stage, swap, rollback) and the worktrees (reconstruction at verification, parked
// at rollback) are their owners' archive members (`BackupArchiveMembers`, bound by bootstrap); this adapter keeps the
// order and the journal steps.
import { Database } from 'bun:sqlite'
import {
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
} from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { openDb, type DbClient } from '@/platform/persistence/sqlite/databaseClient'
import { quickCheckDbFile } from '@/platform/persistence/sqlite/integrity'
import { bumpRecoveryCounter } from '@/platform/health/recoveryCounters'
import { extractTarGz } from '@/platform/persistence/archive'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import {
  readGenerationPointerV2,
  replaceGenerationPointerBytes,
  retainGenerationPointer,
  writeGenerationPointerV2,
} from '@/platform/persistence/generationPointerV2'
import type { LogicalSchemaContract } from '@/platform/persistence/schemaContract'
import { applyHistoryVersions } from '@/platform/persistence/schema/history/apply'
import type { SchemaHistoryRuntime } from '@/platform/persistence/schema/history/runtime'
import type { RuntimeSchemaBinding } from '@/platform/persistence/schema/tables'
import { sqliteHistorySession } from '@/platform/persistence/sqlite/historySession'
import { atomicScratch } from '@/platform/persistence/sqlite/atomicScratch'
import { openSqliteForRead } from '@/platform/persistence/sqlite/openForRead'
import { currentAppVersion, readManifest } from '@/platform/persistence/sqlite/systemBackupManifest'
import {
  computeRestoreDirection,
  consolidateIncomingWal,
  recordedEpoch2Version,
  RestoreDowngradeError,
  RestoreIntegrityError,
  RestorePreMigrationBinaryError,
  RestoreSafetyBackupError,
  validateBackupForStage,
  verifyPortableDatabasePayload,
} from '@/platform/persistence/sqlite/systemProviderRestore'
import type {
  RestoreGenerationAdapter,
  RestoreNormalizationParticipant,
  RestoreStageInput,
  RestoreTestCheckpoint,
} from '../../application/ports/restoreOperations'
import type { RestoreOperation, RestoreReplaceStep } from '../../domain/restoreOperation'
import type { BackupArchiveMembers } from '../../application/ports/backupArchiveMembers'
import { createRecoveryEventRows } from '../recoveryEventRows'
import { flushEpochFile, syncEpochDirectory } from '../epochSwitch/fileJournal'
import { admitUnpackedBackup } from './olderBackup'
import { readRestoreBinding, RestoreVerificationError } from './restoreBinding'
import {
  clearRestoreVerifyProgress,
  verifyRestoredCountsAndNormalize,
} from './restoreVerifyProgress'

const POINTER = 'database-generation.json'

/** Replace a file by an atomic rename of a flushed copy (RFC-716: the temporary carries its writer's pid for the sweep). */
function replaceFile(source: string, destination: string): void {
  const temporary = `${destination}.restore-${process.pid}-${crypto.randomUUID()}.tmp`
  copyFileSync(source, temporary)
  flushEpochFile(temporary)
  renameSync(temporary, destination)
  syncEpochDirectory(dirname(destination))
}

function countTables(path: string, contract: LogicalSchemaContract): Record<string, number> {
  const db = openSqliteForRead(path)
  try {
    const present = new Set(
      (
        db.query("SELECT name FROM sqlite_schema WHERE type = 'table'").all() as { name: string }[]
      ).map((row) => row.name),
    )
    const rows: Record<string, number> = {}
    for (const table of contract.tables) {
      const name = table.providerTables.sqlite
      if (!present.has(name)) continue
      rows[name] = (
        db.query(`SELECT COUNT(*) AS n FROM "${name.replaceAll('"', '""')}"`).get() as { n: number }
      ).n
    }
    return rows
  } finally {
    db.close()
  }
}

export function createSqliteRestoreGeneration(input: {
  readonly appHome: string
  readonly contract: LogicalSchemaContract
  readonly schemaHistory: SchemaHistoryRuntime
  /** The live schema the verification opens the restored generation with. */
  readonly liveSchema: RuntimeSchemaBinding
  readonly normalization: readonly RestoreNormalizationParticipant[]
  /** RFC-717: the archive members a restore puts back (the skills tree, the captured worktrees). */
  readonly members: Pick<BackupArchiveMembers, 'skills' | 'worktrees'>
  readonly checkpoint: RestoreTestCheckpoint
  /**
   * RFC-716: the pre-restore safety copies (the live database's raw copy and the configuration / skills), published
   * through the backup use case (staging, read-back, receipt naming this operation).
   */
  readonly safetyCopies: (input: {
    readonly restoreOperationId: string
    /** The operation's current acceptance (a resume reuses the copies taken since then, design gate N5). */
    readonly acceptedAt: number
    readonly livePath: string | null
  }) => Promise<{ readonly database: string | null; readonly filesystem: string | null }>
  readonly now?: () => number
}): RestoreGenerationAdapter {
  const appHome = input.appHome
  const pointerPath = join(appHome, POINTER)
  const now = input.now ?? Date.now
  const databases = join(appHome, 'databases')
  const generationDirectory = (generationId: string) => join(databases, generationId)
  const generationPath = (generationId: string) =>
    join(generationDirectory(generationId), 'db.sqlite')
  const retainedPointer = (operationId: string) =>
    join(appHome, `.${operationId}-previous-pointer.json`)
  const livePath = (): string | null => {
    if (!existsSync(pointerPath)) return null
    const pointer = readGenerationPointerV2(pointerPath)
    return pointer.payload.database.kind === 'sqlite-file'
      ? resolve(appHome, pointer.payload.database.relativePath)
      : null
  }
  const paths = (work: string) => ({
    extract: join(work, 'extract'),
    staged: join(work, 'staged'),
    previous: join(work, 'previous'),
    // RFC-717: outside `work/` — the rollback removes the work files, the parked worktrees stay with the operation.
    parkedWorktrees: join(dirname(work), 'rolled-back-worktrees'),
  })
  /** RFC-717: the skills archive member's door check over the extracted archive and its incoming database. */
  const checkSkillsPayload = (
    extracted: string,
    incomingDb: string,
    options: RestoreOperation['payload']['options'],
    refusal: 'stage refused' | 'restore refused',
  ) =>
    input.members.skills.validate(
      extracted,
      { tableRows: null, rawDatabase: incomingDb },
      { skipIntegrityCheck: options.skipIntegrityCheck, refusal },
    )

  /** The checks every restore path shares; returns the facts the stage records. */
  const inspect = async (extracted: string, options: RestoreOperation['payload']['options']) => {
    // Again: another release may have accepted this operation.
    await admitUnpackedBackup(extracted, input)
    const manifest = readManifest(extracted)
    const incomingDb = join(extracted, 'db.sqlite')
    if (!existsSync(incomingDb)) throw new Error('restore refused: backup contains no db.sqlite')
    const currentMaxWhen = input.schemaHistory.head().contract.version
    const backupVersion = recordedEpoch2Version(
      extracted,
      input.schemaHistory,
      options.skipIntegrityCheck,
    )
    const direction = computeRestoreDirection(backupVersion, currentMaxWhen)
    if (direction === 'downgrade') throw new RestoreDowngradeError(backupVersion, currentMaxWhen)
    if (options.noMigrate && direction === 'forward')
      throw new Error(
        'restore requires epoch-2 schema history upgrade; --no-migrate cannot admit an older contract',
      )
    if (
      manifest?.kind === 'pre-migration' &&
      direction === 'forward' &&
      manifest.appVersion !== currentAppVersion()
    )
      throw new RestorePreMigrationBinaryError(manifest.appVersion, currentAppVersion())
    consolidateIncomingWal(incomingDb)
    if (!options.skipIntegrityCheck) {
      const check = quickCheckDbFile(incomingDb)
      if (!check.ok) throw new RestoreIntegrityError(check.errors)
    }
    await verifyPortableDatabasePayload(
      extracted,
      manifest,
      'restore refused',
      input.contract,
      input.schemaHistory,
    )
    await checkSkillsPayload(extracted, incomingDb, options, 'restore refused')
    return { manifest, backupVersion, direction, incomingDb }
  }

  const adapter: RestoreGenerationAdapter = {
    provider: 'sqlite',
    replaceSteps: ['config-swapped', 'skills-swapped', 'pointer-retained', 'pointer-written'],

    binding: () => readRestoreBinding(appHome),

    async validate({ artifactPath, options, mode }) {
      const refusal = mode === 'cold' ? 'restore refused' : 'stage refused'
      const plan = await validateBackupForStage(artifactPath, {
        contract: input.contract,
        appHome,
        skipIntegrityCheck: options.skipIntegrityCheck,
        schemaHistory: input.schemaHistory,
        refusal,
        admitArchive: (extracted) => admitUnpackedBackup(extracted, input),
        checkPayload: (extracted, incomingDb) =>
          checkSkillsPayload(extracted, incomingDb, options, refusal),
      })
      if (options.noMigrate && plan.direction === 'forward')
        throw new Error(
          'restore requires epoch-2 schema history upgrade; --no-migrate cannot admit an older contract',
        )
      if (
        plan.manifest?.kind === 'pre-migration' &&
        plan.direction === 'forward' &&
        plan.manifest.appVersion !== currentAppVersion()
      )
        throw new RestorePreMigrationBinaryError(plan.manifest.appVersion, currentAppVersion())
      return { direction: plan.direction }
    },

    async stage({ operation, artifactPath, workDirectory }, writing) {
      const p = operation.payload
      const { extract, staged } = paths(workDirectory)
      rmSync(extract, { recursive: true, force: true })
      mkdirSync(extract, { recursive: true })
      await extractTarGz(artifactPath, extract)
      const facts = await inspect(extract, p.options)
      await input.checkpoint('restore-stage-checked')
      writing()

      // Pre-restore safety backups (unchanged policy): a raw copy of the live database and the config / skills.
      let safetyBackupPath: string | null = null
      let filesystemSafetyBackupPath: string | null = null
      if (!p.options.noSafetyBackup) {
        try {
          const live = livePath()
          const copies = await input.safetyCopies({
            restoreOperationId: p.operationId,
            acceptedAt: p.times.acceptedAt,
            livePath: live !== null && existsSync(live) ? live : null,
          })
          safetyBackupPath = copies.database
          filesystemSafetyBackupPath = copies.filesystem
        } catch (error) {
          throw new RestoreSafetyBackupError(error)
        }
      }

      // The new generation, built beside the live one and published by one directory rename.
      const temporary = join(databases, `.${p.generationId}.tmp`)
      rmSync(temporary, { recursive: true, force: true })
      mkdirSync(temporary, { recursive: true })
      const building = join(temporary, 'db.sqlite')
      copyFileSync(facts.incomingDb, building, constants.COPYFILE_FICLONE)
      await input.checkpoint('restore-stage-copied')
      const native = new Database(building)
      try {
        if (facts.direction === 'forward')
          await applyHistoryVersions(sqliteHistorySession(native), {
            versions: (input.schemaHistory.history?.() ?? []).filter(
              (version) => version.contract.version > facts.backupVersion,
            ),
            metaTables: input.schemaHistory.metaTables,
          })
        const head = input.schemaHistory.head()
        atomicScratch(native, () => {
          const active = native
            .query("SELECT generation_id FROM aw_meta_generations WHERE state = 'active'")
            .all() as { generation_id: string }[]
          if (active.length !== 1) throw new Error('restore-active-generation-missing')
          const at = now()
          native
            .query(
              "UPDATE aw_meta_generations SET state='retired',retired_at=? WHERE generation_id=?",
            )
            .run(at, active[0]!.generation_id)
          native
            .query(
              // `installed` with the operation id and the backup's generation as its source: the boot reads the history
              // of an `installed` generation through its lineage (`activeInstallation.ts`); a `restored` / `converted`
              // role there requires an epoch-switch run row. The operation id keeps it from being adopted as a fresh
              // unpublished installation (`unpublishedInstallation.ts`).
              "INSERT INTO aw_meta_generations (generation_id,schema_epoch,role,state,provider,operation_id,source_generation_id,contract_digest,plan_digest,created_at,activated_at) VALUES (?,2,'installed','active','sqlite',?,?,?,?,?,?)",
            )
            .run(
              p.generationId,
              p.operationId,
              active[0]!.generation_id,
              head.contract.contract.digest,
              head.sqlite.digest,
              at,
              at,
            )
          native
            .query(
              'INSERT INTO aw_meta_first_write (generation_id,first_live_write_at) VALUES (?,NULL) ON CONFLICT (generation_id) DO UPDATE SET first_live_write_at = NULL',
            )
            .run(p.generationId)
        })
        native.exec('PRAGMA wal_checkpoint(TRUNCATE);')
      } finally {
        native.close()
      }
      for (const sidecar of [`${building}-wal`, `${building}-shm`]) rmSync(sidecar, { force: true })
      const tableRows = countTables(building, input.contract)
      let sourceGenerationId: string | null = null
      {
        const reader = openSqliteForRead(building)
        try {
          sourceGenerationId =
            (
              reader
                .query(
                  'SELECT source_generation_id AS id FROM aw_meta_generations WHERE generation_id = ?',
                )
                .get(p.generationId) as { id: string | null } | null
            )?.id ?? null
        } finally {
          reader.close()
        }
      }
      flushEpochFile(building)
      syncEpochDirectory(temporary)
      rmSync(generationDirectory(p.generationId), { recursive: true, force: true })
      renameSync(temporary, generationDirectory(p.generationId))
      syncEpochDirectory(databases)
      await input.checkpoint('restore-stage-published')

      // Config and skills ride beside the database; they are swapped in by the replacement steps.
      rmSync(staged, { recursive: true, force: true })
      mkdirSync(staged, { recursive: true })
      const restoredConfig = existsSync(join(extract, 'config.json'))
      if (restoredConfig) copyFileSync(join(extract, 'config.json'), join(staged, 'config.json'))
      await input.members.skills.stage(extract, staged)
      // The extracted database copies are not needed again; captured worktrees are (verification reconstructs them).
      for (const name of ['db.sqlite', 'db.sqlite-wal', 'db.sqlite-shm'])
        rmSync(join(extract, name), { force: true })
      return {
        direction: facts.direction,
        migrated: facts.direction === 'forward',
        safetyBackupPath,
        filesystemSafetyBackupPath,
        restoredConfig,
        restoredSkills: true,
        includesWorktrees: facts.manifest?.includesWorktrees === true,
        sourceGenerationId,
        tableRows,
      }
    },

    async replaceStep(step: RestoreReplaceStep, { operation, workDirectory }: RestoreStageInput) {
      const p = operation.payload
      const { staged, previous } = paths(workDirectory)
      mkdirSync(previous, { recursive: true })
      switch (step) {
        case 'generation-activated':
          return
        case 'config-swapped': {
          if (!existsSync(join(staged, 'config.json'))) return
          const live = join(appHome, 'config.json')
          if (existsSync(live) && !existsSync(join(previous, 'config.json'))) {
            renameSync(live, join(previous, 'config.json'))
            syncEpochDirectory(previous)
          }
          replaceFile(join(staged, 'config.json'), live)
          return
        }
        case 'skills-swapped':
          // The live tree is parked under `previous/skills` (rollback), the staged one moves in.
          await input.members.skills.swap(staged, previous, appHome)
          return
        case 'pointer-retained':
          retainGenerationPointer(pointerPath, p.operationId)
          return
        case 'pointer-written': {
          if (existsSync(pointerPath)) {
            const current = readGenerationPointerV2(pointerPath)
            if (current.payload.generationId === p.generationId) return
            // The pointer must still be the one this operation was accepted against.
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
              provider: 'sqlite',
              // `installed`: an older binary's boot classification refuses `restored` / `converted` without an epoch
              // switch journal (`v3-pointer-operation-missing`); the operation id and `previous` carry the lineage.
              role: 'installed',
              database: {
                kind: 'sqlite-file',
                relativePath: relative(appHome, generationPath(p.generationId))
                  .split(sep)
                  .join('/'),
              },
              contractDigest: head.contract.contract.digest,
              planDigest: head.sqlite.digest,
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
      const path = generationPath(p.generationId)
      if (livePath() !== resolve(path))
        throw new RestoreVerificationError('the pointer does not name the restored generation')
      let db: DbClient
      try {
        db = openDb(input.liveSchema, {
          path,
          generationId: p.generationId,
          skipIntegrityCheck: p.options.skipIntegrityCheck,
        })
      } catch (error) {
        throw new RestoreVerificationError(
          `the restored generation does not open: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
      const sqlite = (db as unknown as { $client: Database }).$client
      try {
        const at = now()
        // The count against the staged receipt, then each owner in its own transaction — resumable: a resume after a
        // committed normalization no longer recounts rows that normalization changed (RFC-717 research D1).
        const normalized = await verifyRestoredCountsAndNormalize({
          workDirectory,
          generationId: p.generationId,
          stagedRows: staged.tableRows,
          count: () => countTables(path, input.contract),
          participants: input.normalization,
          normalize: (participant) =>
            databaseSessionFor(db).transaction((tx) =>
              participant.normalize(tx, { restoreOperationId: p.operationId, now: at }),
            ),
          checkpoint: input.checkpoint,
        })
        // RFC-717: the worktree member records what it creates in the work directory (a resume redoes a half-built one).
        const worktrees = staged.includesWorktrees
          ? await input.members.worktrees.reconstruct(
              db,
              paths(workDirectory).extract,
              workDirectory,
              { checkpoint: input.checkpoint },
            )
          : null
        const events = createRecoveryEventRows(db)
        const eventId = `rst_${p.operationId.slice('dbm_restore_'.length)}`
        const recorded = sqlite.query('SELECT 1 FROM recovery_events WHERE id = ?').get(eventId)
        if (recorded === null) {
          bumpRecoveryCounter('restore')
          await events.append({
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
              safetyBackupPath: staged.safetyBackupPath,
              direction: staged.direction,
              normalized,
              worktreesReconstructed: worktrees?.reconstructed.length ?? 0,
            }),
            createdAt: at,
          })
        }
        await input.checkpoint('restore-verify-recorded')
        return {
          normalized,
          worktreesReconstructed: worktrees?.reconstructed.length ?? 0,
          ...(worktrees !== null && worktrees.skipped.length > 0
            ? { worktreesSkipped: worktrees.skipped }
            : {}),
        }
      } finally {
        sqlite.close()
        // Verification's own writes stamped the first-write marker; no business write happened yet (the daemon has not
        // served this generation), so the rollback window starts here — the hosted restore's R7 does the same.
        const native = new Database(path)
        try {
          native
            .query(
              'UPDATE aw_meta_first_write SET first_live_write_at = NULL WHERE generation_id = ?',
            )
            .run(p.generationId)
        } finally {
          native.close()
        }
      }
    },

    async cleanup({ operation, workDirectory }) {
      const p = operation.payload
      const { extract, staged } = paths(workDirectory)
      rmSync(extract, { recursive: true, force: true })
      rmSync(staged, { recursive: true, force: true })
      clearRestoreVerifyProgress(workDirectory)
      rmSync(join(appHome, 'restore-operations', p.operationId, 'artifact.tar.gz'), { force: true })
      // Retention: the generation the PREVIOUS verified restore replaced goes now (at most one extra database stays).
      const root = join(appHome, 'restore-operations')
      const earlier = existsSync(root)
        ? readdirSync(root).filter(
            (name) => name.startsWith('dbm_restore_') && name !== p.operationId,
          )
        : []
      for (const name of earlier) {
        const retained = retainedPointer(name)
        if (!existsSync(retained)) continue
        let replaced: string | null = null
        try {
          const previous = readGenerationPointerV2(retained)
          if (previous.payload.database.kind === 'sqlite-file')
            replaced = resolve(appHome, previous.payload.database.relativePath)
          if (previous.payload.generationId === p.boundGenerationId) continue
        } catch {
          continue
        }
        // Only a generation directory under `databases/` is removed; a legacy root `db.sqlite` stays.
        if (
          replaced !== null &&
          dirname(dirname(replaced)) === resolve(databases) &&
          resolve(replaced) !== resolve(generationPath(p.generationId))
        )
          rmSync(dirname(replaced), { recursive: true, force: true })
        rmSync(join(root, name, 'work', 'previous'), { recursive: true, force: true })
        rmSync(retained, { force: true })
      }
    },

    async firstLiveWriteAt(operation) {
      const path = generationPath(operation.payload.generationId)
      if (!existsSync(path)) return null
      const db = openSqliteForRead(path)
      try {
        const row = db
          .query('SELECT first_live_write_at FROM aw_meta_first_write WHERE generation_id = ?')
          .get(operation.payload.generationId) as { first_live_write_at: number | null } | null
        return row?.first_live_write_at ?? null
      } finally {
        db.close()
      }
    },

    async rollback({ operation, workDirectory }) {
      const p = operation.payload
      const { previous, parkedWorktrees } = paths(workDirectory)
      // RFC-717 (D3): first the worktrees this operation reconstructed leave their place and their mirrors' worktree
      // lists (the reverse of the apply order: verification rebuilt them last); a worktree that existed before the
      // restore is never touched. Idempotent like every step below (a killed rollback is run again).
      const { parked } = await input.members.worktrees.rollback(workDirectory, parkedWorktrees)
      if (existsSync(pointerPath)) {
        const current = readGenerationPointerV2(pointerPath)
        if (current.payload.generationId === p.generationId) {
          const retained = retainedPointer(p.operationId)
          if (existsSync(retained))
            replaceGenerationPointerBytes({ pointerPath, bytes: readFileSync(retained) })
          else if (p.boundPointerDigest === null) {
            rmSync(pointerPath, { force: true })
            syncEpochDirectory(appHome)
          } else throw new Error('restore-rollback-pointer-missing: the retained pointer is gone')
        }
      }
      const parkedConfig = join(previous, 'config.json')
      if (existsSync(parkedConfig)) {
        renameSync(parkedConfig, join(appHome, 'config.json'))
        syncEpochDirectory(appHome)
      }
      await input.members.skills.rollback(previous, appHome)
      rmSync(generationDirectory(p.generationId), { recursive: true, force: true })
      rmSync(join(databases, `.${p.generationId}.tmp`), { recursive: true, force: true })
      rmSync(retainedPointer(p.operationId), { force: true })
      return { worktreesParked: parked }
    },
  }
  return Object.freeze(adapter)
}
