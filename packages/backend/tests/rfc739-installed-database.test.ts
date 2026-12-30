// RFC-739 (design §2.7): the commands that read what is installed. `migration-report` opens the installed database as it
// is and refuses without one (both refusals used to be written in the assembly root); the code history index is rebuilt
// from what is installed, which is read before anything is rebuilt. The commands that open it for themselves let it go.
// RFC-749: whether this release takes the installation at all is asked first, so the configuration is read before the folder is
// known to hold an installation; reading it still writes nothing.
import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SYSTEM_USER_ID } from '@agent-workflow/shared'
import { eq } from 'drizzle-orm'
import {
  composePackageCommandBootstrap,
  composeUserCommandBootstrap,
  readLegacyAssetMigrationReport,
} from '@/bootstrap/commandBootstraps'
import { getLogicalSchemaContract, persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import { rebuildCodeHistoryIndex } from '@/modules/development-automation/composition/codeHistoryQueries'
import { openInstalledDatabase } from '@/modules/system-operations/composition/installedDatabase'
import { Paths } from '@/platform/configuration/installationPaths'
import {
  currentSqlitePath,
  prepareEpoch2DatabaseProviderRuntime,
} from '@/platform/persistence/databaseProviderRuntime'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { databasesClosedBy } from './helpers/closedDatabases'
import { useScopedEnv } from './helpers/scopedEnv'
import { openDb } from './helpers/sqliteDatabase'

const scopedEnv = useScopedEnv()

async function installation(
  body: (options: Parameters<typeof openInstalledDatabase>[0]) => Promise<void>,
) {
  const root = mkdtempSync(join(tmpdir(), 'rfc739-installed-'))
  try {
    await body({
      config: { provider: 'sqlite' },
      sqlitePath: join(root, 'db.sqlite'),
      generationPointerPath: join(root, 'database-generation.json'),
      operationsRoot: join(root, 'database-migrations'),
      contract: getLogicalSchemaContract(),
      liveSchema: persistenceSchemaBinding,
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

test('without an installed generation the command that asked says what it needs', () =>
  installation(async (options) => {
    await expect(openInstalledDatabase(options, 'some-report')).rejects.toThrow(
      'some-report requires an installed database generation',
    )
    expect(existsSync(options.sqlitePath)).toBeFalse()
  }))

test('the report refuses in an empty folder and leaves it empty: the defaults of a configuration are not written', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rfc739-no-installation-'))
  scopedEnv.set('AGENT_WORKFLOW_HOME', home)
  try {
    await expect(readLegacyAssetMigrationReport()).rejects.toThrow(
      'migration-report requires an installed database generation',
    )
    expect(readdirSync(home)).toEqual([])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('the user and the package commands let go of the database they opened, also when nobody may act on this machine', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rfc739-commands-'))
  scopedEnv.set('AGENT_WORKFLOW_HOME', home)
  try {
    for (const compose of [composeUserCommandBootstrap, composePackageCommandBootstrap]) {
      const command = await compose()
      const file = currentSqlitePath(Paths.databaseGenerationPointer, Paths.db)
      expect(await databasesClosedBy(command.shutdown)).toEqual([file])
    }
    const db = openDb({ path: currentSqlitePath(Paths.databaseGenerationPointer, Paths.db) })
    const { users } = tablesOf(db)
    await db.update(users).set({ status: 'disabled' }).where(eq(users.id, SYSTEM_USER_ID))
    db.$client.close()
    const closed = await databasesClosedBy(async () =>
      expect(composeUserCommandBootstrap()).rejects.toThrow('local-system-operator-not-active'),
    )
    expect(closed).toContain(currentSqlitePath(Paths.databaseGenerationPointer, Paths.db))
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a generation whose file is gone is no installed database either, and none is made', () =>
  installation(async (options) => {
    const prepared = await prepareEpoch2DatabaseProviderRuntime({ ...options, sqliteOptions: {} })
    await prepared.runtime.close()
    const file = currentSqlitePath(options.generationPointerPath, options.sqlitePath)
    for (const ending of ['', '-wal', '-shm']) rmSync(`${file}${ending}`, { force: true })
    await expect(openInstalledDatabase(options, 'migration-report')).rejects.toThrow(
      'migration-report requires an installed database generation',
    )
    expect(existsSync(file)).toBeFalse()
  }))

test('what is installed is read from the opened database before the index is rebuilt', async () => {
  const db = {} as PersistenceDb
  const asked: unknown[] = []
  const receipt = await rebuildCodeHistoryIndex({
    db,
    content: { read: () => Promise.reject(new Error('nothing to read')) },
    readInstallation: async (from) => {
      asked.push(from)
      return { history: { kind: 'fresh-install' } }
    },
  })
  expect(asked).toEqual([db])
  expect(receipt).toEqual({
    kind: 'fresh-install',
    buildId: null,
    previousBuildId: null,
    reused: false,
    records: 0,
  })
})
