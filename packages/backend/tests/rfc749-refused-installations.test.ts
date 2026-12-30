// RFC-749 (design §2.1 to §2.3): an installation this release does not take, asked through every command that uses one
// (`helpers/installationCommands.ts`), over homes on a disk and on both engines. That the real program prints the same and ends
// with the right code is in the release matrix (`helpers/releaseUpgrade/refusal.ts`), the judgement itself, state by state, in
// `rfc749-installation-judgement.test.ts`. Older backups: `rfc749-older-backups.test.ts`; what another release left open:
// `rfc749-unfinished-switches.test.ts`; the file that names the database is gone: `rfc749-lost-pointer.test.ts`.
// A database with nothing in it, or without its schema history, is no older installation: both were sent to the release in
// between, which cannot help, and `restore` stopped at the copy it makes of the empty file first.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installedConfiguration } from '@/bootstrap/installedDatabase'
import { migrateCommand } from '@/bootstrap/migrate'
import { persistenceHead } from '@/bootstrap/persistenceHead'
import { getLogicalSchemaContract, persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import { selectDeployment } from '@/bootstrap/deployment'
import { prepareCrewStationDatabase } from '@/modules/system-operations/composition/crewstationDeployment'
import {
  backupBelowFloor,
  databaseFileEmpty,
  hostedDatabaseBelowFloor,
  installationBelowFloor,
  nothingToPlan,
  UPGRADE_FLOOR,
  upgradeLeftUnfinished,
} from '@/modules/system-operations/domain/epochSwitch/upgradeFloor'
import type { EpochSwitchStatusView } from '@/modules/system-operations/public/types'
import type { DatabaseProvider } from '@/platform/persistence/databaseProviders'
import { syntheticArchive } from './helpers/backups'
import { db, refusalOf, restore } from './helpers/commandLine'
import { backupOfThisRelease } from './helpers/earlierBackups'
import {
  databaseNow,
  forgetVersion,
  hostedDatabaseAtVersion,
  installAtVersion,
  installedNow,
  interruptedInstallation,
  previousFormatOnPostgresql,
  previousFormatOnSqlite,
  recordUpgrade,
  spoilRecord,
  type PostgresqlServer,
} from './helpers/earlierInstallations'
import { resolveTestProviders } from './helpers/eachProvider'
import {
  automaticUpgradeOf,
  converterMaterial,
  localEpochSwitch,
} from './helpers/epochSwitchProgram'
import {
  EVERY,
  expectRefused,
  expectTaken,
  goingOnWith,
  lines,
  RESTORING,
  start,
} from './helpers/installationCommands'
import {
  installationChanges,
  installationState,
  type ServerDatabase,
} from './helpers/installationState'
import { liveSqlitePath, pointerPathOf } from './helpers/restoreLiveHome'
import { openFrozenTestSqlite } from './helpers/rfc398FrozenSqliteFixture'
import { describeRfc398Postgresql, rfc398Postgresql } from './helpers/rfc398Postgresql'
import { useScopedEnv } from './helpers/scopedEnv'

setDefaultTimeout(180_000)

const BELOW = installationBelowFloor(UPGRADE_FLOOR, { restorePending: false })
const AFTER_ITS_RESTORE = installationBelowFloor(UPGRADE_FLOOR, { restorePending: true })
const HEAD = persistenceHead().contract.version
const FLOOR = UPGRADE_FLOOR.schemaVersion

const providers = resolveTestProviders(process.env)
const scopedEnv = useScopedEnv()
let root: string
/** v0.19.2 on SQLite. It is made once; every case works on a copy. */
let previousFormat: string
let server: PostgresqlServer | null = null

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'aw-rfc749-refused-'))
  previousFormat = join(root, 'previous-format')
  if (providers.includes('sqlite')) await previousFormatOnSqlite(previousFormat)
  if (providers.includes('postgresql')) server = await rfc398Postgresql()
})
afterAll(async () => {
  await server?.close()
  rmSync(root, { recursive: true, force: true })
})

const serverOf = (provider: DatabaseProvider) => (provider === 'postgresql' ? server : null)

let homes = 0
function newHome(from?: string): string {
  const home = join(root, `home-${++homes}`)
  if (from === undefined) mkdirSync(home)
  else cpSync(from, home, { recursive: true })
  return home
}

/** From here on the commands work in this home, as if the program had been started there. */
function workIn(home: string, database: { readonly url: string } | null = null): void {
  scopedEnv.set('AGENT_WORKFLOW_HOME', home)
  scopedEnv.set('AW_PG_URL', database?.url)
}

const UPGRADE = 'dbm_e2_begun_by_v0201'

/** A restore v0.19.2 accepted for its own next start, as it noted that down. */
function noteRestore(home: string, directory: string, marker: object = {}): void {
  const folder = join(home, directory)
  const stagedTarball = join(folder, 'staged.tar.gz')
  mkdirSync(folder)
  writeFileSync(stagedTarball, syntheticArchive('a backup'))
  writeFileSync(
    join(folder, 'restore-pending.json'),
    JSON.stringify({
      ...marker,
      stagedTarball,
      noSafetyBackup: false,
      noMigrate: false,
      skipIntegrityCheck: false,
      requestedAt: 1,
    }),
  )
}

for (const provider of providers)
  describe(`an installation of this format on ${provider}`, () => {
    for (const version of [0, FLOOR - 1])
      test(`version ${version} of the schema: every command names the release in between, and nothing changes`, async () => {
        const home = newHome()
        const database = await installAtVersion(home, version, serverOf(provider))
        workIn(home, database)
        await expectRefused(home, database, BELOW)
      })

    // An upgrade verifies the records first of all. What is wrong with them is no answer for somebody it does not upgrade.
    test('the answer does not wait for what is recorded about the version', async () => {
      const home = newHome()
      const database = await installAtVersion(home, FLOOR - 1, serverOf(provider))
      await spoilRecord(home, database)
      workIn(home, database)
      await expectRefused(home, database, BELOW)
    })

    for (const version of [FLOOR, HEAD])
      test(`version ${version} of the schema is taken, with its content`, async () => {
        const home = newHome()
        const database = await installAtVersion(home, version, serverOf(provider))
        workIn(home, database)
        await expectTaken(home, database, { groups: ['kept'] })
      })

    // Nothing is from before the floor here, so nothing is left to convert, and no operation is begun that somebody has to end.
    test('`db migration plan` has nothing to plan, here and before the first start', async () => {
      const used = newHome()
      const database = await installAtVersion(used, HEAD, serverOf(provider))
      const empty = newHome()
      cpSync(join(used, 'config.json'), join(empty, 'config.json'))
      const plan = lines(['migration plan', 'migration plan dbm_e2_of_nothing'])
      workIn(used, database)
      await expectRefused(used, database, nothingToPlan(UPGRADE_FLOOR), plan)
      workIn(empty, server && provider === 'postgresql' ? await server.create() : null)
      await expectRefused(empty, null, nothingToPlan(UPGRADE_FLOOR), plan)
      await start()
    })

    // No release leaves that behind, so none is named: what is wrong is said where the database is opened.
    test('without its schema history it is not taken for an older one', async () => {
      const home = newHome()
      const database = await installAtVersion(home, HEAD, serverOf(provider))
      await forgetVersion(home, database)
      workIn(home, database)
      const { migrate, 'user, auth': user, backup } = EVERY
      const absent = 'schema-history not-epoch-2-database: schema-history metadata is absent'
      await expectRefused(home, database, absent, {
        migrate: migrate!,
        'user, auth': user!,
        backup: backup!,
      })
    })

    test(`\`migrate\` brings version ${FLOOR} up to date`, async () => {
      const home = newHome()
      const database = await installAtVersion(home, FLOOR, serverOf(provider))
      workIn(home, database)
      await migrateCommand()
      expect(await installedNow(home, database)).toMatchObject({ version: HEAD, groups: ['kept'] })
    })

    // Nothing names its database yet, so it looks like an empty folder until a command opens what lies there.
    describe('interrupted before its first start was over', () => {
      const interrupted = async (version: number) => {
        const home = newHome()
        const database = await installAtVersion(home, version, serverOf(provider))
        await interruptedInstallation(home, database)
        workIn(home, database)
        return { home, database }
      }

      test(`version ${FLOOR - 1} of the schema is refused by the commands that open it, before they read its record`, async () => {
        const { home, database } = await interrupted(FLOOR - 1)
        await spoilRecord(home, database)
        const { migrate, 'user, auth': user } = EVERY
        await expectRefused(home, database, BELOW, { migrate: migrate!, 'user, auth': user! })
      })

      test(`version ${FLOOR} of the schema is taken over and brought up to date`, async () => {
        const { home, database } = await interrupted(FLOOR)
        await start()
        await migrateCommand()
        expect(await installedNow(home, database)).toMatchObject({
          version: HEAD,
          groups: ['kept'],
        })
      })
    })
  })

if (providers.includes('sqlite'))
  describe('a database file with nothing in it', () => {
    let backup: string
    beforeAll(async () => {
      backup = await backupOfThisRelease(newHome(), 'restored')
    })

    const EMPTIED: Readonly<Record<string, (file: string) => void>> = {
      // The log is content, too, and SQLite removes it as soon as it opens such a file, also to read only.
      'without a byte': (file) => {
        writeFileSync(file, '')
        writeFileSync(`${file}-wal`, 'what was written last')
      },
      'without a table': (file) => {
        rmSync(file)
        const database = openFrozenTestSqlite(file)
        try {
          database.exec('CREATE TABLE gone (id); DROP TABLE gone')
        } finally {
          database.close()
        }
      },
    }
    for (const [how, empty] of Object.entries(EMPTIED)) {
      const emptied = async () => {
        const kept = newHome()
        await installAtVersion(kept, HEAD, null)
        const home = newHome(kept)
        const file = liveSqlitePath(home)
        empty(file)
        workIn(home)
        return { kept, home, sentence: databaseFileEmpty(file) }
      }

      test(`${how}: every command says that, and nothing changes`, async () => {
        const { home, sentence } = await emptied()
        await expectRefused(home, null, sentence)
      })

      test(`${how}: copied again, the installation is in use`, async () => {
        const { kept, home } = await emptied()
        cpSync(kept, home, { recursive: true })
        await expectTaken(home, null, { groups: ['kept'] })
      })

      test(`${how}: the command in the sentence puts a backup in its place, and so does the settings page with the next start`, async () => {
        const typed = await emptied()
        const [, line] = /agent-workflow restore (.+)$/.exec(typed.sentence)!
        await restore(...line!.split(' ').map((word) => (word === '<backup>' ? backup : word)))
        await expectTaken(typed.home, null, { workflows: ['restored'] })

        const { home } = await emptied()
        await restore(backup, '--stage')
        await expectTaken(home, null, { workflows: ['restored'] })
      })
    }
  })

if (providers.includes('sqlite'))
  describe('the previous format on SQLite', () => {
    for (const settings of [{}, { autoEpochMigration: false }])
      test(`with the settings ${JSON.stringify(settings)}, every command names the release in between, and nothing changes`, async () => {
        const home = newHome(previousFormat)
        writeFileSync(join(home, 'config.json'), JSON.stringify(settings))
        workIn(home)
        await expectRefused(home, null, BELOW)
        expect(existsSync(join(home, 'database-migrations/auto-upgrade/sessions'))).toBe(false)
      })

    for (const then of [['approved'], ['verify-failed', 'rolled-back', 'failed']] as const)
      test(`an automatic upgrade that stopped at \`${then.at(-1)}\` is not continued, and the release that can is named`, async () => {
        const home = newHome(previousFormat)
        await recordUpgrade(home, 'sqlite', UPGRADE, ...then)
        workIn(home)
        await expectRefused(home, null, upgradeLeftUnfinished(UPGRADE_FLOOR, UPGRADE))
      })

    test('a restore that v0.19.2 was still to do is named first, and stays for v0.19.2 to do', async () => {
      const home = newHome(previousFormat)
      noteRestore(home, '.restore-pending')
      workIn(home)
      await expectRefused(home, null, AFTER_ITS_RESTORE, { ...EVERY, ...RESTORING })
    })

    test('an operation somebody planned by hand is not run; it can be looked at and discarded, and no refusing command is taught', async () => {
      const home = newHome(previousFormat)
      workIn(home)
      const { operationId } = await localEpochSwitch({
        appHome: home,
        config: installedConfiguration(),
        env: process.env,
      }).plan({})
      const unfinished = upgradeLeftUnfinished(UPGRADE_FLOOR, operationId)
      await expectRefused(home, null, unfinished, { ...EVERY, ...goingOnWith(operationId) })

      const answered = async (line: string) => {
        const { said, exitCode } = await db(...line.split(' '))
        expect({ line, exitCode }).toEqual({ line, exitCode: 0 })
        return (JSON.parse(said) as { readonly guidance: readonly string[] }).guidance
      }
      expect(await answered(`migration status ${operationId} --json`)).toEqual([unfinished])
      expect(await answered(`migration discard ${operationId} --confirm --json`)).toEqual([
        'Discarded: nothing was switched.',
        BELOW,
      ])
      await expectRefused(home, null, BELOW)
    })

    test('once converted and opened by this release, it still answers every question about its switch', async () => {
      const home = newHome(previousFormat)
      workIn(home)
      // The release in between does this with a converter that ends at its own schema; that home is in the release gate, too.
      const { outcome, operationId } = await automaticUpgradeOf({
        appHome: home,
        env: process.env,
        material: converterMaterial(),
      })
      expect(outcome).toBe('done')
      await expectTaken(home, null, { workflows: ['kept'] })
      for (const line of [
        'status',
        `status ${operationId}`,
        `trace ${operationId} workflows [{"type":"text","value":"kept-workflow"}]`,
        `trace ${operationId} --task no-such-task`,
        `receipt ${operationId} plan`,
        `receipt ${operationId} run`,
        `receipt ${operationId} activation`,
        `verify ${operationId}`,
        `receipt ${operationId} switch`,
        `complete ${operationId}`,
        `status ${operationId}`,
      ]) {
        const answer = await db('migration', ...line.split(' '))
        expect({ line, ...answer }).toMatchObject({ line, exitCode: 0 })
      }
      // What the switch left behind is no reason to refuse the installation afterwards.
      await start()

      // The copy it kept of the database before is an older backup like any other.
      const { said } = await db('migration', 'status', operationId!, '--json')
      const { journal } = JSON.parse(said) as EpochSwitchStatusView
      expect(await refusalOf(() => restore(journal.payload.backup!.path!, '--yes'))).toBe(
        backupBelowFloor(UPGRADE_FLOOR, 'old-sqlite'),
      )
    })
  })

describeRfc398Postgresql('the previous format on PostgreSQL', () => {
  for (const move of ['open', 'ended'] as const)
    test(`with its move from SQLite ${move}, every command names the release in between, and nothing changes`, async () => {
      const home = newHome()
      const database = await previousFormatOnPostgresql(server!, home, move)
      workIn(home, database)
      const [moved] = readdirSync(join(home, 'database-migrations'))
      await expectRefused(home, database, BELOW, {
        ...EVERY,
        ...RESTORING,
        ...lines([`migration status ${moved}`, `migration finalize ${moved}`]),
      })
      expect(existsSync(join(home, 'database-migrations/auto-upgrade/sessions'))).toBe(false)
    })

  test('a restore that v0.19.2 was still to do is named first, and stays for v0.19.2 to do', async () => {
    const home = newHome()
    const database = await previousFormatOnPostgresql(server!, home)
    const { payload } = JSON.parse(readFileSync(pointerPathOf(home), 'utf8')) as {
      readonly payload: { readonly generationId: string }
    }
    noteRestore(home, '.restore-pending-postgresql', {
      version: 1,
      provider: 'postgresql',
      operationId: `dbm_restore_${'a'.repeat(32)}`,
      generationId: payload.generationId,
    })
    const backup = await backupOfThisRelease(newHome(), 'of-another-installation')
    workIn(home, database)
    await expectRefused(home, database, AFTER_ITS_RESTORE, {
      ...EVERY,
      ...RESTORING,
      // Its rows would go into the database in use.
      'restore <a backup>': () => refusalOf(() => restore(backup, '--yes')),
    })
  })

  test('an automatic upgrade that never ended is not continued, and the release that can is named', async () => {
    const home = newHome()
    const database = await previousFormatOnPostgresql(server!, home)
    await recordUpgrade(home, 'postgresql', UPGRADE, 'approved')
    workIn(home, database)
    await expectRefused(home, database, upgradeLeftUnfinished(UPGRADE_FLOOR, UPGRADE))
  })
})

describeRfc398Postgresql('the database of a hosted service', () => {
  const service = { project: 'agent-workflow', service: 'agent-workflow' }
  const environmentOf = (database: { readonly url: string }) => ({
    AW_DEPLOYMENT_MODE: 'crewstation',
    CS_PROJECT: service.project,
    CS_SERVICE: service.service,
    CS_DATABASE_URL: database.url,
  })
  /** The job of a release: it brings the database to the schema of that release. */
  const publish = (database: { readonly url: string }) =>
    selectDeployment(environmentOf(database)).migrate()
  /** The instance of a release: it opens the database the job left, and checks its schema. */
  const serve = (database: { readonly url: string }) =>
    prepareCrewStationDatabase({
      contract: getLogicalSchemaContract(),
      liveSchema: persistenceSchemaBinding,
      environment: service,
      schema: 'verify',
      env: environmentOf(database),
    })

  const refused: Readonly<
    Record<string, () => Promise<NonNullable<ServerDatabase> & { readonly url: string }>>
  > = {
    'the previous format': () => previousFormatOnPostgresql(server!, newHome()),
    ...Object.fromEntries(
      [0, FLOOR - 1].map((version) => [
        `version ${version} of the schema`,
        () => hostedDatabaseAtVersion(server!, version, service),
      ]),
    ),
  }
  for (const [name, make] of Object.entries(refused))
    test(`${name}: the job and the instance name the release in between, and nothing changes`, async () => {
      const database = await make()
      const home = newHome()
      workIn(home)
      const before = await installationState(home, database)
      const sentence = hostedDatabaseBelowFloor(UPGRADE_FLOOR)
      expect({
        publish: await refusalOf(() => publish(database)),
        serve: await refusalOf(() => serve(database)),
      }).toEqual({ publish: sentence, serve: sentence })
      expect(installationChanges(before, await installationState(home, database))).toEqual([])
    })

  test('neither the job nor the instance waits for what is recorded about the version', async () => {
    const database = await hostedDatabaseAtVersion(server!, FLOOR - 1, service)
    const home = newHome()
    await spoilRecord(home, database)
    workIn(home)
    for (const ask of [publish, serve])
      expect(await refusalOf(() => ask(database))).toBe(hostedDatabaseBelowFloor(UPGRADE_FLOOR))
  })

  for (const version of [FLOOR, HEAD])
    test(`version ${version} of the schema: the job brings it up to date, and the instance serves its content`, async () => {
      const database = await hostedDatabaseAtVersion(server!, version, service)
      workIn(newHome())
      await publish(database)
      const serving = await serve(database)
      await serving.runtime.close()
      expect(await databaseNow(database)).toMatchObject({ version: HEAD, groups: ['kept'] })
    })
})
