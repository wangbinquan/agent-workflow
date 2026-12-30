// RFC-749: a release refuses a backup of the previous format (`rfc749-older-backups.test.ts`). Its conversion, which the
// cases here follow, takes one only with the floor taken away.
import { restoreArtifactRegistry } from './helpers/rfc395V3/successor'
import { expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  existsSync,
  renameSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { persistenceHead } from '@/bootstrap/persistenceHead'
import { getLogicalSchemaContract, persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import type { EpochSwitchJournal } from '@/modules/system-operations/domain/epochSwitch/model'
import { resolveConfigurationValue } from '@/platform/configuration/configurationValues'
import { openDb } from './helpers/sqliteDatabase'
import { createBackup } from './helpers/backups'
import { databasesClosedBy } from './helpers/closedDatabases'
import { converterMaterial, epochOfBackup, localEpochSwitch } from './helpers/epochSwitchProgram'
import { takeUpgradeFloorAway, withoutFloor } from './helpers/upgradeFloor'
import {
  type BackupManifestV2,
  writeManifest,
} from '@/platform/persistence/sqlite/systemBackupManifest'
import { tarGz } from '@/platform/persistence/archive'
import { openFrozenEpoch1Db, FROZEN_MIGRATIONS } from './migration-freeze'
import { materializeFrozenEpoch1Sqlite } from './helpers/rfc398FrozenSqliteFixture'
import {
  coldRestoreForTest,
  doorArchiveAdmission,
  doorPayloadCheck,
} from './helpers/restoreOperations'
import { liveSqlitePath, publishLiveSqlitePointer } from './helpers/restoreLiveHome'
import { ensureMinDefaultTimeout } from './helpers/minDefaultTimeout'
import { workflowFixture, readWorkflowFixtures } from './helpers/model'
import type { DecodedSourceRow } from '@/platform/persistence/migration/sourceTypes'
import { frozenValues } from './helpers/rfc395V2/frozenValues'
import { loadFrozenEpoch1History } from '@/platform/persistence/migration/epoch1/bundle'
import { LEGACY_MIGRATION_HASHES } from '@/platform/persistence/migration/epoch1/journalAliases'
import { readDbMigrationIdentity } from '@/platform/persistence/migration/legacy/backupManifest'
import {
  RestoreIntegrityError,
  validateBackupForStage,
} from '@/platform/persistence/sqlite/systemProviderRestore'
import { parseRestoreArguments } from '@/cli/restore'
import { resolveBackendCliCommand } from './helpers/releaseUpgrade/cliCommand'
import { readGenerationPointerV2 } from '@/platform/persistence/generationPointerV2'
import { removeTempDirSync } from './fixtures/tempDir'

// Unpacking, identifying and planning a frozen epoch-1 restore take about 9 s per CI-scaled case; allow 30 s.
// RFC-715: a native (epoch-2) restore is a restore operation — door validation, then a NEW generation directory
// (`databases/dbg_restore_<h>/`) and one pointer switch; the native cases below read the restored state through the
// pointer.
ensureMinDefaultTimeout(30000)

// T18 E2E: an ordinary tarball must never be routed into epoch-1 conversion.
test('non-backup archives retain the restore and stage refusal before epoch routing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rfc395-non-backup-'))
  try {
    const contents = join(root, 'contents')
    mkdirSync(contents)
    writeFileSync(join(contents, 'README.txt'), 'not a database backup')
    const tarball = join(root, 'junk.tar.gz')
    await tarGz(contents, tarball)
    for (const artifact of [contents, tarball]) {
      await expect(epochOfBackup(artifact, { operation: 'stage' })).rejects.toThrow(
        'stage refused: backup contains no db.sqlite (not a backup tarball?)',
      )
      await expect(epochOfBackup(artifact)).rejects.toThrow(
        'restore refused: backup contains no db.sqlite (not a backup tarball?)',
      )
    }
    await expect(
      validateBackupForStage(tarball, {
        schemaHistory: persistenceSchemaBinding.history,
        appHome: root,
        contract: getLogicalSchemaContract(),
        checkPayload: doorPayloadCheck(),
        admitArchive: doorArchiveAdmission(),
      }),
    ).rejects.toThrow('stage refused: backup contains no db.sqlite (not a backup tarball?)')
    expect(existsSync(join(root, '.restore-pending'))).toBeFalse()
    expect(existsSync(join(root, 'database-generation.json'))).toBeFalse()
  } finally {
    removeTempDirSync(root)
  }
})

test('an aliased epoch-1 SQLite backup is frozen conversion input and cannot enter native restore', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rfc395-old-restore-routing-'))
  const artifact = join(root, 'artifact')
  const appHome = join(root, 'home')
  mkdirSync(artifact)
  mkdirSync(appHome)
  const sourcePath = join(artifact, 'db.sqlite')
  // RFC-705 T2a: Materialize frozen epoch-1 SQLite from verified template cache + skip PG replay.
  await materializeFrozenEpoch1Sqlite(sourcePath)
  const source = openFrozenEpoch1Db({ path: sourcePath, migrationsFolder: FROZEN_MIGRATIONS })
  const history = await loadFrozenEpoch1History({ includePostgresql: false })
  const [tag, aliases] = Object.entries(LEGACY_MIGRATION_HASHES).find(
    ([, aliases]) => aliases.length > 0,
  )!
  const entry = history.sqlite[history.sqliteTags.indexOf(tag)]!
  source.$client
    .query('UPDATE __drizzle_migrations SET hash=? WHERE created_at=?')
    .run(aliases[0]!, entry.folderMillis)
  source.$client.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  source.$client.close()
  writeManifest(artifact, {
    manifestVersion: 1,
    kind: 'manual',
    createdAt: 1,
    appVersion: 'frozen-epoch-1',
    includesWorktrees: false,
    migration: readDbMigrationIdentity(sourcePath)!,
  })
  const original = readFileSync(sourcePath)
  try {
    const material = converterMaterial()
    expect(await epochOfBackup(artifact, { material })).toBe('epoch1')
    const tarball = join(root, 'old.tar.gz')
    await tarGz(artifact, tarball)
    expect(await epochOfBackup(tarball, { material })).toBe('epoch1')
    // Even with the floor taken away a native restore does not take it.
    await expect(
      coldRestoreForTest(tarball, {
        schemaHistory: withoutFloor(persistenceSchemaBinding.history),
        appHome,
        noSafetyBackup: true,
      }),
    ).rejects.toMatchObject({ code: 'not-epoch-2-database' })
    // RFC-715: refused at the door — no restore operation, no generation.
    expect(existsSync(join(appHome, 'restore-operations'))).toBeFalse()
    expect(existsSync(join(appHome, 'databases'))).toBeFalse()
    const application = localEpochSwitch({
      appHome,
      config: resolveConfigurationValue({}),
      env: process.env,
    })
    const result = await application.restoreBackup({ artifact: tarball })
    expect(result.operationId).toBeTruthy()
    expect(result.plan.payload.role).toBe('restored')
    expect(result.plan.payload.blocks).toEqual([])
    expect(result.plan.approvalDigest).toMatch(/^sha256:/)
    // The space the plan asks for contains what the rehearsal had to keep aside at its peak.
    const { stagingBytes, requiredBytes } = result.plan.payload.estimates
    expect(stagingBytes).toBeGreaterThan(1)
    expect(requiredBytes).toBeGreaterThan(stagingBytes!)
    expect(readFileSync(sourcePath)).toEqual(original)
  } finally {
    removeTempDirSync(root)
  }
})

// RFC-739: which command answers which line is `rfc739-command-dispatch`; here the program itself is given such a backup.
test('`restore` of an epoch-1 backup prints the plan, with the run files named beside it, and the command that runs it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rfc395-old-restore-line-'))
  try {
    const [artifact, appHome, runFiles, hooks] = ['artifact', 'home', 'run-files', 'hooks'].map(
      (name) => {
        mkdirSync(join(root, name))
        return join(root, name)
      },
    ) as [string, string, string, string]
    takeUpgradeFloorAway(hooks)
    writeFileSync(join(appHome, 'config.json'), '{}')
    const sourcePath = join(artifact, 'db.sqlite')
    await materializeFrozenEpoch1Sqlite(sourcePath)
    writeManifest(artifact, {
      manifestVersion: 1,
      kind: 'manual',
      createdAt: 1,
      appVersion: 'frozen-epoch-1',
      includesWorktrees: false,
      migration: readDbMigrationIdentity(sourcePath)!,
    })
    const tarball = join(root, 'old.tar.gz')
    await tarGz(artifact, tarball)
    const child = Bun.spawn(
      [...resolveBackendCliCommand(), 'restore', tarball, '--content-root', runFiles],
      {
        env: {
          ...process.env,
          AGENT_WORKFLOW_HOME: appHome,
          AGENT_WORKFLOW_TEST_EPOCH_UPGRADE: hooks,
        },
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )
    const [exit, printed, said] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    // While it plans it says how far it is, and nothing else.
    const progress = /^\[db migration\] .*\n/gm
    expect([exit, said.replaceAll(progress, '')]).toEqual([0, ''])
    expect(said).toMatch(progress)
    const end = printed.lastIndexOf('\nRun db migration run ')
    const { operationId, plan } = JSON.parse(printed.slice(0, end)) as {
      readonly operationId: string
      readonly plan: { readonly approvalDigest: string }
    }
    expect(printed.slice(end)).toBe(
      `\nRun db migration run ${operationId} --approve ${plan.approvalDigest} after reviewing this conversion plan.\n`,
    )
    const { payload } = JSON.parse(
      readFileSync(join(appHome, 'database-migrations', operationId, 'epoch-switch.json'), 'utf8'),
    ) as EpochSwitchJournal
    expect(payload.inputs.contentRoot).toMatchObject({ runContentRoot: runFiles })
  } finally {
    removeTempDirSync(root)
  }
})

// RFC-395 implementation gate (AC-7): the cases above stop at the restore plan, and the switch
// matrix replaces the unpacked backup with a fixture. This one runs the production composition
// from a real epoch-1 tarball through approval, conversion, activation and completion, then reads
// the restored generation: it must hold the backup's rows, not the installation it replaced.
test('AC-7 an epoch-1 SQLite backup restores through the production entry over an installed generation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rfc395-old-restore-complete-'))
  const appHome = join(root, 'home')
  const pointerPath = join(appHome, 'database-generation.json')
  const definition = '{"$schema_version":3,"inputs":[],"nodes":[],"edges":[]}'
  try {
    // The installation being restored over: a native epoch-2 generation with its own workflow.
    const installedHome = join(root, 'installed-source')
    const installedSource = openDb({ path: join(installedHome, 'db.sqlite') })
    await workflowFixture(installedSource, { id: 'current-workflow', name: 'current', definition })
    const installedBackup = await createBackup({
      contract: getLogicalSchemaContract(),
      db: installedSource,
      appHome: installedHome,
    })
    installedSource.$client.close()
    // RFC-715: the installed generation is a verified native restore into the empty home.
    await coldRestoreForTest(installedBackup.path, {
      schemaHistory: persistenceSchemaBinding.history,
      appHome,
      noSafetyBackup: true,
    })
    const installedPointer = readGenerationPointerV2(pointerPath)

    // The old-epoch backup: a frozen epoch-1 database holding a different workflow.
    const artifact = join(root, 'artifact')
    mkdirSync(artifact)
    const sourcePath = join(artifact, 'db.sqlite')
    const source = openFrozenEpoch1Db({ path: sourcePath, migrationsFolder: FROZEN_MIGRATIONS })
    source.$client
      .query('INSERT INTO workflows (id, name, definition) VALUES (?, ?, ?)')
      .run('backup-workflow', 'backup', definition)
    // One more folder than is read of a table at a time, so that the last one lies in a second part.
    const folders = Array.from({ length: 501 }, (_, n) => `folder-${1000 + n}`)
    const insert = (table: string, rows: readonly DecodedSourceRow[]) => {
      const columns = Object.keys(rows[0]!)
      const statement = source.$client.query(
        `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
      )
      source.$client.transaction(() => {
        for (const row of rows)
          statement.run(
            ...(Object.values(row).map((v) => (v === true ? 1 : v === false ? 0 : v)) as never[]),
          )
      })()
    }
    insert(
      'tasks',
      ['backup-task', 'other-task'].map((id) =>
        frozenValues('tasks', {
          id,
          workflow_id: 'backup-workflow',
          workflow_snapshot: definition,
          status: 'done',
          inputs: '{}',
        }),
      ),
    )
    const asked = [
      ['backup-task', folders[0]!],
      ['backup-task', folders.at(-1)!],
      ['other-task', 'folder-1'],
    ] as const
    insert(
      'task_space_nodes',
      [...folders.map((path) => ['backup-task', path] as const), asked[2]].map(
        ([task_id, node_path]) => frozenValues('task_space_nodes', { task_id, node_path }),
      ),
    )
    source.$client.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    source.$client.close()
    writeManifest(artifact, {
      manifestVersion: 1,
      kind: 'manual',
      createdAt: 1,
      appVersion: 'frozen-epoch-1',
      includesWorktrees: false,
      migration: readDbMigrationIdentity(sourcePath)!,
    })
    const tarball = join(root, 'old.tar.gz')
    await tarGz(artifact, tarball)

    const application = localEpochSwitch({
      appHome,
      config: resolveConfigurationValue({}),
      env: process.env,
    })
    const planned = await application.restoreBackup({ artifact: tarball })
    expect(planned.plan.payload.blocks).toEqual([])
    await application.run({
      operationId: planned.operationId,
      approve: planned.plan.approvalDigest,
    })
    // The receipts of a switch on this machine lie with the operation, one folder for each run.
    const runs = join(appHome, 'database-migrations', planned.operationId, 'runs')
    const kept = (run: string) => existsSync(join(runs, run, 'receipt-export-v2/receipt.json'))
    expect(readdirSync(runs).map(kept)).toEqual([true])
    await application.verify({ operationId: planned.operationId })
    await application.complete({ operationId: planned.operationId })

    // RFC-739: what became of a row of the backup can still be asked. A folder of a task is converted with its task and has no
    // receipt of its own, so the backup is opened again; so it is for a replay, here of a row that never was.
    const questions = [
      ...asked.map(([task, folder]) => ['task_space_nodes', [task, folder], false] as const),
      ['tasks', ['never-existed'], true] as const,
    ]
    const answers = async (home: string) => {
      const installation = localEpochSwitch({
        appHome: home,
        config: resolveConfigurationValue({}),
        env: process.env,
      })
      const answered = []
      for (const [table, key, replay] of questions)
        answered.push(
          await installation.trace({
            operationId: planned.operationId,
            table,
            key: key.map((value) => ({ type: 'text' as const, value })),
            replay,
          }),
        )
      return answered
    }
    const became = await answers(appHome)
    expect(became).toMatchObject([
      ...asked.map(([task]) => ({
        proof: 'group-unit',
        class: 'converted',
        unit: { groups: { first: task, last: task } },
      })),
      { proof: 'not-found', targets: [] },
    ])
    // The folder of the installation may get another name later; the backup lies in it and is found there.
    const moved = join(root, 'moved-home')
    renameSync(appHome, moved)
    expect(await answers(moved)).toEqual(became)
    renameSync(moved, appHome)

    const pointer = readGenerationPointerV2(pointerPath)
    expect(pointer.payload.role).toBe('restored')
    expect(pointer.payload.generationId).not.toBe(installedPointer.payload.generationId)
    expect(pointer.payload.previous?.generationId).toBe(installedPointer.payload.generationId)
    if (pointer.payload.database.kind !== 'sqlite-file') throw new Error('fixture')
    const restored = openDb({ path: join(appHome, pointer.payload.database.relativePath) })
    try {
      expect((await readWorkflowFixtures(restored)).map((row) => row.id)).toEqual([
        'backup-workflow',
      ])
    } finally {
      restored.$client.close()
    }
  } finally {
    removeTempDirSync(root)
  }
  // Conversion, activation, verification and completion of a frozen epoch-1 backup: 14.5 s locally.
}, 90_000)

test('an epoch-2 native backup is selected for native restore and retains business rows', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rfc395-native-restore-routing-'))
  const dbPath = join(root, 'db.sqlite')
  let db = openDb({ path: dbPath })
  try {
    await workflowFixture(db, {
      id: 'native-workflow',
      name: 'native',
      definition: '{"$schema_version":3,"inputs":[],"nodes":[],"edges":[]}',
    })
    const backup = await createBackup({
      contract: getLogicalSchemaContract(),
      db,
      appHome: root,
      now: 1,
    })
    expect(await epochOfBackup(backup.path)).toBe('epoch2')
    await workflowFixture(db, {
      id: 'after-backup',
      name: 'later',
      definition: '{"$schema_version":3,"inputs":[],"nodes":[],"edges":[]}',
    })
    db.$client.close()
    publishLiveSqlitePointer(root, dbPath)
    await coldRestoreForTest(backup.path, {
      schemaHistory: persistenceSchemaBinding.history,
      appHome: root,
    })
    db = openDb({ path: liveSqlitePath(root) })
    expect((await readWorkflowFixtures(db)).map((row) => row.id)).toEqual(['native-workflow'])
    expect(db.$client.query('SELECT contract_digest FROM aw_meta_schema_history').all()).toEqual([
      { contract_digest: persistenceHead().contract.contract.digest },
    ])
  } finally {
    db.$client.close()
    removeTempDirSync(root)
  }
})

test('AF-D8 value flags are consumed before the artifact, and missing files retain the CLI message', async () => {
  expect(
    parseRestoreArguments(['--content-root', '/content', '--yes', '/backup.tar.gz']),
  ).toMatchObject({ artifact: '/backup.tar.gz', contentRoot: '/content' })
  expect(parseRestoreArguments(['/backup.tar.gz', '--content-root', '/content'])).toMatchObject({
    artifact: '/backup.tar.gz',
    contentRoot: '/content',
  })
  expect(() => parseRestoreArguments(['--content-root'])).toThrow('requires a value')
  await expect(epochOfBackup('/missing-af1-backup.tar.gz')).rejects.toThrow(
    'restore failed: no such file:',
  )
})
for (const skipIntegrityCheck of [false, true])
  test(`BF-D20 stage and cold restore diagnose unreadable SQLite, skipIntegrityCheck=${skipIntegrityCheck}`, async () => {
    const root = mkdtempSync(join(tmpdir(), 'af1-corrupt-backup-'))
    try {
      const artifact = join(root, 'artifact')
      mkdirSync(artifact)
      writeFileSync(join(artifact, 'db.sqlite'), 'not a SQLite database')
      const tarball = join(root, 'corrupt.tar.gz')
      await tarGz(artifact, tarball)
      await expect(
        validateBackupForStage(tarball, {
          schemaHistory: persistenceSchemaBinding.history,
          appHome: join(root, 'stage'),
          contract: getLogicalSchemaContract(),
          skipIntegrityCheck,
          checkPayload: doorPayloadCheck({ skipIntegrityCheck }),
          admitArchive: doorArchiveAdmission(),
        }),
      ).rejects.toBeInstanceOf(RestoreIntegrityError)
      await expect(
        coldRestoreForTest(tarball, {
          schemaHistory: persistenceSchemaBinding.history,
          appHome: join(root, 'cold'),
          skipIntegrityCheck,
          noSafetyBackup: true,
        }),
      ).rejects.toBeInstanceOf(RestoreIntegrityError)
      // RFC-715: refused at the door — no restore operation, no generation.
      expect(existsSync(join(root, 'cold/databases'))).toBeFalse()
      expect(existsSync(join(root, 'cold/restore-operations'))).toBeFalse()
    } finally {
      removeTempDirSync(root)
    }
  })
test('AF-D8 native restore into a new home publishes a generation only after restoring its data', async () => {
  const root = mkdtempSync(join(tmpdir(), 'af1-empty-home-restore-'))
  const sourceHome = join(root, 'source'),
    appHome = join(root, 'empty')
  const source = openDb({ path: join(sourceHome, 'db.sqlite') })
  try {
    await workflowFixture(source, {
      id: 'restored-workflow',
      name: 'Restored',
      definition: '{"$schema_version":3,"inputs":[],"nodes":[],"edges":[]}',
    })
    const backup = await createBackup({
      contract: getLogicalSchemaContract(),
      db: source,
      appHome: sourceHome,
    })
    const pointerPath = join(appHome, 'database-generation.json')
    expect(existsSync(pointerPath)).toBeFalse()
    const restored = await coldRestoreForTest(backup.path, {
      schemaHistory: persistenceSchemaBinding.history,
      appHome,
      noSafetyBackup: true,
    })
    // RFC-715: the generation a new home gets is the operation's own (`dbg_restore_<h>`, bound to "no pointer"); the
    // pointer is written once, after the data was restored, and names the operation; there is no previous pointer.
    const pointer = readGenerationPointerV2(pointerPath)
    expect(pointer.payload.role).toBe('installed')
    expect(pointer.payload.generationId).toBe(restored.operation.payload.generationId)
    expect(pointer.payload.generationId).toMatch(/^dbg_restore_[a-f0-9]{32}$/)
    expect(pointer.payload.operationId).toBe(restored.operation.payload.operationId)
    expect(pointer.payload.previous).toBeNull()
    expect(pointer.payload.database).toEqual({
      kind: 'sqlite-file',
      relativePath: `databases/${pointer.payload.generationId}/db.sqlite`,
    })
    if (pointer.payload.database.kind !== 'sqlite-file') throw new Error('fixture')
    const database = openDb({ path: join(appHome, pointer.payload.database.relativePath) })
    try {
      expect((await readWorkflowFixtures(database)).map((row) => row.id)).toEqual([
        'restored-workflow',
      ])
    } finally {
      database.$client.close()
    }
  } finally {
    source.$client.close()
    removeTempDirSync(root)
  }
})

/** The manifest of a portable backup: it names the contract of the data. */
const portableManifest = (schemaDigest: string): BackupManifestV2 => ({
  manifestVersion: 2,
  kind: 'manual',
  createdAt: 1,
  appVersion: 'future-binary',
  includesWorktrees: false,
  migration: { lastHash: null, lastCreatedAt: null },
  database: {
    format: 'agent-workflow-logical-database-v1',
    provider: 'sqlite',
    sourceGenerationId: 'dbg_future',
    schemaDigest,
    logicalPath: 'database/logical',
    envelopeFileDigest: `sha256:${'a'.repeat(64)}`,
    rawSqlitePath: 'db.sqlite',
  },
})

test('a backup is recognised by the contract it records, in whichever of the three places', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rfc739-recorded-contract-'))
  const { digest } = getLogicalSchemaContract()
  const envelope = JSON.stringify({ payload: { schemaDigest: digest } })
  // No database file lies beside it here: what is recorded decides alone.
  const places: readonly ((artifact: string) => void)[] = [
    (artifact) => writeManifest(artifact, portableManifest(digest)),
    (artifact) => writeFileSync(join(artifact, 'logical-backup.json'), envelope),
    (artifact) => {
      mkdirSync(join(artifact, 'database/logical'), { recursive: true })
      writeFileSync(join(artifact, 'database/logical/logical-backup.json'), envelope)
    },
  ]
  try {
    for (const [index, record] of places.entries()) {
      const artifact = join(root, `place-${index}`)
      mkdirSync(artifact)
      record(artifact)
      expect(await epochOfBackup(artifact), `place ${index}`).toBe('epoch2')
    }
  } finally {
    removeTempDirSync(root)
  }
})

// The last word when no contract this release knows is recorded beside the file (RFC-739 moved the question here).
test('a database file without a known contract is judged by its own history', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rfc739-database-file-epoch-'))
  const { version } = persistenceHead().contract
  const backupOf = (name: string, schemaEpoch: number, schemaDigest?: string) => {
    const artifact = join(root, name)
    mkdirSync(artifact)
    const { $client: file } = openDb({ path: join(artifact, 'db.sqlite') })
    try {
      file.exec('DROP TABLE aw_meta_schema_history')
      file.exec('CREATE TABLE aw_meta_schema_history (version INTEGER, artifact_json TEXT)')
      file
        .query('INSERT INTO aw_meta_schema_history VALUES (?, ?)')
        .run(version, JSON.stringify({ contract: { contract: { schemaEpoch } } }))
    } finally {
      file.close()
    }
    if (schemaDigest !== undefined)
      writeFileSync(
        join(artifact, 'logical-backup.json'),
        JSON.stringify({ payload: { schemaDigest } }),
      )
    return artifact
  }
  try {
    const current = backupOf('current', 2)
    const closed = await databasesClosedBy(async () => {
      expect(await epochOfBackup(current)).toBe('epoch2')
    })
    // Opened twice: whether this release takes it at all (RFC-749), then which epoch it is from.
    const file = join(current, 'db.sqlite')
    expect(closed).toEqual([file, file])
    await expect(epochOfBackup(backupOf('another-epoch', 3))).rejects.toThrow(
      'restore-artifact-contract-unsupported',
    )
    // A contract is recorded, and it is none of ours: the file's own history does not outvote it.
    await expect(
      epochOfBackup(backupOf('unknown-contract', 2, `sha256:${'f'.repeat(64)}`)),
    ).rejects.toThrow(
      'restore refused: backup is NEWER than this binary or has an unsupported recorded epoch-2 contract; you cannot downgrade',
    )
  } finally {
    removeTempDirSync(root)
  }
})

for (const envelope of ['raw', 'portable', 'logical'] as const)
  test(`BF-D14 a newer epoch-2 ${envelope} backup is refused before converter selection`, async () => {
    const { appendSqliteSuccessor } = await import('./helpers/epoch2SqliteSuccessor')
    const { projectLogicalSchemaContract } =
      await import('@/platform/persistence/schema/logicalContract')
    const root = mkdtempSync(join(tmpdir(), 'bf-future-backup-'))
    const artifact = join(root, 'artifact')
    mkdirSync(artifact)
    const path = join(artifact, 'db.sqlite')
    const db = openDb({ path })
    try {
      const future = await appendSqliteSuccessor(db.$client)
      const digest = projectLogicalSchemaContract(restoreArtifactRegistry(future)).digest
      db.$client.close()
      if (envelope === 'portable') writeManifest(artifact, portableManifest(digest))
      if (envelope === 'logical') {
        const { unlinkSync } = await import('node:fs')
        unlinkSync(path)
        writeFileSync(
          join(artifact, 'logical-backup.json'),
          JSON.stringify({ payload: { schemaDigest: digest } }),
        )
      }
      const tarball = join(root, 'future.tar.gz')
      await tarGz(artifact, tarball)
      for (const input of [artifact, tarball]) {
        await expect(epochOfBackup(input)).rejects.toThrow('cannot downgrade')
        await expect(epochOfBackup(input)).rejects.toThrow(
          'upgrade the binary or pick an older backup',
        )
      }
      expect(existsSync(join(root, 'database-migrations'))).toBeFalse()
    } finally {
      db.$client.close()
      removeTempDirSync(root)
    }
  })
