import type { LocalSystemOperationContext } from '@/modules/system-operations/public/types'
import { Database } from 'bun:sqlite'
import { expect, spyOn, test } from 'bun:test'
import { withScopedEnv } from './helpers/scopedEnv'
import { createHash } from 'node:crypto'
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  existsSync,
  readFileSync,
  readdirSync,
  mkdirSync,
  statSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { migrationReportCommand } from '@/cli/migrationReport'
// RFC-474 / RFC-734: the finished analysis is injected; take the function `main.ts` hands the command.
import { readLegacyAssetMigrationReport } from '@/bootstrap/commandBootstraps'
import { checkConfiguredDatabase } from '@/modules/system-operations/infrastructure/local/doctorDiagnostics'
import { listSealedRepositoryUrls } from '@/modules/source-control/composition/sealedRepositoryUrls'
import {
  currentSqlitePath,
  prepareEpoch2DatabaseProviderRuntime,
} from '@/platform/persistence/databaseProviderRuntime'
import { applyDueRestoreForTest, stageRestoreForTest } from './helpers/restoreOperations'
import { persistenceHead } from '@/bootstrap/persistenceHead'
import {
  getLogicalSchemaContract,
  persistenceSchemaBinding,
  substitutePersistenceSchemaHistory,
} from '@/bootstrap/persistenceSchema'
import { createRestoreSuccessor } from './helpers/rfc395V3/successor'
import { createSqliteBaseline } from './helpers/persistenceBaseline'
import { readGenerationPointerV2 } from '@/platform/persistence/generationPointerV2'
import { tarGz } from '@/platform/persistence/archive'
import {
  supportsDatabaseMigration,
  supportsProviderMove,
} from '@/platform/persistence/migrationSupport'

async function withHome(body: (root: string) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), 'af1-tools-'))
  try {
    await withScopedEnv({ AGENT_WORKFLOW_HOME: root }, () => body(root))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}
const tasks = {
  async countLifecycleStates() {
    return {
      interrupted: 0,
      failed: 0,
      awaitingReview: 0,
      awaitingHuman: 0,
      quarantined: 0,
      openAlerts: 0,
    }
  },
}
// RFC-664: source control's sealed repository URL read, as bootstrap binds it for the doctor.
const repositories = { listSealedUrls: listSealedRepositoryUrls }
test('AF-D10 report refuses and doctor accepts an uninstalled home without creating db.sqlite', () =>
  withHome(async (root) => {
    await expect(migrationReportCommand([], readLegacyAssetMigrationReport)).rejects.toThrow(
      'requires an installed database generation',
    )
    expect(
      (
        await checkConfiguredDatabase(
          getLogicalSchemaContract(),
          persistenceSchemaBinding,
          tasks,
          repositories,
        )
      )[0],
    ).toMatchObject({
      ok: true,
      message: 'SQLite (no database yet)',
    })
    expect(existsSync(join(root, 'db.sqlite'))).toBeFalse()
  }))
// RFC-734: the handler only chooses the form; the reading is finished (and its database closed) when it prints.
test('migration-report prints the table by default and the report itself with --json', async () => {
  const report = { summary: { total: 1 }, items: [{ legacyName: 'fixture' }] }
  let rendered = 0
  const read = async () => ({
    report,
    render: () => {
      rendered += 1
      return 'TABLE'
    },
  })
  expect(await migrationReportCommand([], read)).toEqual({ output: 'TABLE\n' })
  expect(await migrationReportCommand(['--json'], read)).toEqual({
    output: `${JSON.stringify(report, null, 2)}\n`,
  })
  expect(rendered).toBe(1)
})
test('AF-D10 report and doctor follow the SQLite pointer even when configuration selects PostgreSQL', () =>
  withHome(async (root) => {
    const prepared = await prepareEpoch2DatabaseProviderRuntime({
      liveSchema: persistenceSchemaBinding,
      config: { provider: 'sqlite' },
      contract: getLogicalSchemaContract(),
      sqlitePath: join(root, 'db.sqlite'),
      generationPointerPath: join(root, 'database-generation.json'),
      operationsRoot: join(root, 'database-migrations'),
      sqliteOptions: {},
    })
    await prepared.runtime.close()
    writeFileSync(
      join(root, 'config.json'),
      JSON.stringify({ database: { provider: 'postgresql', urlEnv: 'AF1_UNUSED_PG_PROFILE' } }),
    )
    expect(
      JSON.parse((await migrationReportCommand(['--json'], readLegacyAssetMigrationReport)).output),
    ).toBeObject()
    const report = await checkConfiguredDatabase(
      getLogicalSchemaContract(),
      persistenceSchemaBinding,
      tasks,
      repositories,
    )
    expect(report[0]!.message).toContain('sqlite generation')
    expect(existsSync(join(root, 'db.sqlite'))).toBeFalse()
  }))
// RFC-734: one function of bootstrap opens, analyses and closes. An installation older than this program is the usual case for
// the report (it is read before the upgrade), so it neither upgrades nor refuses it, and it closes what it opened.
test('migration-report reads an installation one schema version behind, changes nothing and closes it', () =>
  withHome(async (root) => {
    const pointerPath = join(root, 'database-generation.json')
    const prepared = await prepareEpoch2DatabaseProviderRuntime({
      liveSchema: persistenceSchemaBinding,
      config: { provider: 'sqlite' },
      contract: getLogicalSchemaContract(),
      sqlitePath: join(root, 'db.sqlite'),
      generationPointerPath: pointerPath,
      operationsRoot: join(root, 'database-migrations'),
      sqliteOptions: {},
    })
    await prepared.runtime.close()
    const file = currentSqlitePath(pointerPath, join(root, 'db.sqlite'))
    // SQLite's -wal and -shm are no trace of a change: on macOS they stay beside a closed database, on Linux until its last
    // statement is collected. Changes that did not reach the file yet would be in the -wal.
    const state = () => ({
      files: readdirSync(dirname(file))
        .filter((name) => !/-(?:wal|shm)$/.test(name))
        .sort(),
      content: createHash('sha256').update(readFileSync(file)).digest('hex'),
      changesInWal: existsSync(`${file}-wal`) ? statSync(`${file}-wal`).size : 0,
    })
    const before = state()
    const head = persistenceHead()
    const successor = createRestoreSuccessor(head, 'rfc734_probe', 'rfc734-report')
    const restore = substitutePersistenceSchemaHistory(() => ({
      head: () => successor,
      history: () => [head, successor],
    }))
    const closed: string[] = []
    const close = Database.prototype.close
    const closing = spyOn(Database.prototype, 'close').mockImplementation(function (
      this: Database,
      ...args: Parameters<Database['close']>
    ) {
      closed.push(this.filename)
      close.apply(this, args)
    })
    try {
      const { output } = await migrationReportCommand(['--json'], readLegacyAssetMigrationReport)
      expect(JSON.parse(output)).toBeObject()
    } finally {
      closing.mockRestore()
      restore()
    }
    expect(state()).toEqual(before)
    expect(closed).toEqual([file])
  }))
// RFC-715: the staged restore is a restore operation that the boot's restore step drives; a legacy
// `.restore-pending/` marker left by an older binary is adopted by that step.
test('AF-D7 pending restore never attempts v2 parsing for a v1 pointer', () =>
  withHome(async (root) => {
    writeFileSync(
      join(root, 'database-generation.json'),
      JSON.stringify({ payload: { version: 1 } }),
    )
    // Nothing restore-related on disk: the step does not read the pointer at all.
    expect(await applyDueRestoreForTest({ appHome: root })).toBe('none')
    // An older binary's staged marker on an epoch-1 installation is refused with the epoch-1 guidance.
    const artifact = join(root, 'old.tar.gz')
    writeFileSync(artifact, 'staging fixture')
    mkdirSync(join(root, '.restore-pending'))
    writeFileSync(
      join(root, '.restore-pending', 'restore-pending.json'),
      JSON.stringify({ stagedTarball: artifact, requestedAt: 1 }),
    )
    await expect(applyDueRestoreForTest({ appHome: root })).rejects.toThrow('epoch-1 installation')
    // RFC-532 / RFC-715: the local installation path is the system-operations application
    // (`admitLocalEpochInstallation`, which the standalone database installation calls). A due restore operation is
    // driven BEFORE the installation facts are read: a half-restored PostgreSQL target without a pointer would
    // otherwise classify as an epoch-1 source and start the automatic upgrade (research M12).
    const source = readFileSync(
      join(import.meta.dir, '../src/modules/system-operations/application/epochBootAdmission.ts'),
      'utf8',
    )
    const facts = source.indexOf('await effects.readFacts(')
    const restore = source.indexOf('await effects.applyDueRestore()')
    expect(facts).toBeGreaterThan(-1)
    expect(restore).toBeGreaterThan(-1)
    expect(restore).toBeLessThan(facts)
    expect(source).not.toContain('applyPendingRestore')
  }))
test('AF-D11 migration eligibility is the source/target/epoch matrix', () => {
  for (const sourceProvider of ['sqlite', 'postgresql'] as const)
    for (const targetProvider of ['sqlite', 'postgresql'] as const) {
      expect(supportsProviderMove(sourceProvider, targetProvider)).toBe(
        sourceProvider === 'sqlite' && targetProvider === 'postgresql',
      )
      expect(
        supportsDatabaseMigration({
          sourceProvider,
          targetProvider,
          sourceEpoch: 1,
          targetEpoch: 2,
        }),
      ).toBe(!(sourceProvider === 'postgresql' && targetProvider === 'sqlite'))
      expect(
        supportsDatabaseMigration({
          sourceProvider,
          targetProvider,
          sourceEpoch: 2,
          targetEpoch: 1,
        }),
      ).toBeFalse()
    }
})

test('AF-D8 a staged native restore into an empty home publishes the generation directory', () =>
  withHome(async (root) => {
    const incoming = join(root, 'incoming')
    mkdirSync(incoming)
    const source = createSqliteBaseline()
    try {
      writeFileSync(join(incoming, 'db.sqlite'), source.serialize())
    } finally {
      source.close()
    }
    const archive = join(root, 'restore.tar.gz')
    await tarGz(incoming, archive)
    await stageRestoreForTest(archive, { appHome: root, noSafetyBackup: true })
    expect(await applyDueRestoreForTest({ appHome: root })).toBe('applied')
    const pointer = readGenerationPointerV2(join(root, 'database-generation.json'))
    expect(pointer.payload.database).toEqual({
      kind: 'sqlite-file',
      relativePath: `databases/${pointer.payload.generationId}/db.sqlite`,
    })
    expect(existsSync(join(root, 'db.sqlite'))).toBeFalse()
    expect(existsSync(join(root, `databases/${pointer.payload.generationId}/db.sqlite`))).toBeTrue()
  }))

// BF-D15: target validation must not mask the coordinator's idempotency/refusal.
for (const action of ['preflight', 'migrate'] as const)
  test(`BF-D15 ${action} reaches the coordinator with PostgreSQL already live`, async () => {
    const { databaseCommand } = await import('@/cli/database')
    const { createDatabaseMigrationApplication } =
      await import('@/modules/system-operations/application/databaseMigrationApplication')
    const calls: string[] = []
    const unused = async (): Promise<never> => {
      throw new Error('unexpected coordinator call')
    }
    const application = createDatabaseMigrationApplication({
      async overview() {
        return {
          provider: 'postgresql',
          generationId: 'dbg_pg_cli_completed',
          schemaDigest: `sha256:${'a'.repeat(64)}`,
          databaseFingerprint: null,
          serverVersion: null,
          operationId: 'dbm_cli_completed',
          target: null,
          source: null,
          tableCounts: { source: 0, active: 0, archiveOnly: 0 },
        }
      },
      async preflight(input) {
        calls.push(`preflight:${input.target.provider}`)
        throw new Error('database-migration-source-not-sqlite')
      },
      async start(input) {
        calls.push(`start:${input.target.provider}`)
        expect(input.idempotencyKey.length).toBeGreaterThan(8)
        return {
          operationId: 'dbm_cli_completed',
          revision: 1,
          phase: 'finalized',
          sourceGenerationId: 'dbg_source_fixture',
          targetProvider: 'postgresql',
          targetUrlEnv: input.target.urlEnv,
          target: input.target,
          targetDatabaseFingerprint: 'pg:fixture',
          tableCounts: { source: 0, active: 0, archiveOnly: 0 },
          progress: {
            table: null,
            chunk: 0,
            tablesCompleted: 0,
            tablesTotal: 0,
            rowsCopied: 0,
            bytesCopied: 0,
            lastMigrationKey: [],
          },
          failure: null,
          cancelEligible: false,
          resumeEligible: false,
          rollback: { eligible: false, reason: 'operation-finalized' },
          firstLiveWriteAt: 1,
          rolledBackAt: null,
          rollbackReceiptDigest: null,
          createdAt: 1,
          updatedAt: 2,
        }
      },
      resume: unused,
      cancel: unused,
      rollback: unused,
      finalize: unused,
      get: unused,
      list: unused,
      readArtifact: unused,
      inspectLegacyTable: unused,
      readLegacyChunk: unused,
      resumeInterrupted: unused,
    })
    let released = false
    const result = await databaseCommand(
      [action, '--to', 'postgresql', '--auto', '--json'],
      {
        codeHistoryRebuild: unused,
        context: {} as LocalSystemOperationContext,
        application,
      },
      (path) => ({
        pid: 1,
        path,
        release() {
          released = true
        },
      }),
    )
    expect(calls).toEqual([`${action === 'migrate' ? 'start' : 'preflight'}:postgresql`])
    if (action === 'migrate') {
      expect(result.status).toBe('ok')
      expect(JSON.parse(result.output)).toMatchObject({
        phase: 'finalized',
        operationId: 'dbm_cli_completed',
      })
      expect(released).toBeTrue()
    } else {
      expect(result.status).toBe('error')
      expect(result.output).toContain('database-migration-source-not-sqlite')
    }
  })
