// RFC-749 (design §2.1, AC-6): an installation without `database-generation.json`, the one file that names the database it
// uses. Every command says so and teaches nothing that would take that database away or convert an older one that was kept
// beside it, and both ways out it names lead to an installation that serves. The words were right and led in a circle for every
// installation v0.20.1 had converted, because the switch nobody had completed stood in the way of the restore; on SQLite they
// were those for an older installation, or a bare code (second gate reader).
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
import { dirname, join } from 'node:path'
import { installedConfiguration } from '@/bootstrap/installedDatabase'
import { migrateCommand } from '@/bootstrap/migrate'
import { persistenceHead } from '@/bootstrap/persistenceHead'
import {
  databasePointerLost,
  installationBelowFloor,
  switchReplaced,
  UPGRADE_FLOOR,
  upgradeLeftUnfinished,
} from '@/modules/system-operations/domain/epochSwitch/upgradeFloor'
import type { EpochSwitchStatusView } from '@/modules/system-operations/public/types'
import type { DatabaseProvider } from '@/platform/persistence/databaseProviders'
import { db, refusalOf, restore } from './helpers/commandLine'
import { backupOfThisRelease } from './helpers/earlierBackups'
import {
  changeMeta,
  databaseFileAtVersion,
  GENERATION,
  installAtVersion,
  previousFormatOnPostgresql,
  previousFormatOnSqlite,
  writeSettings,
  type PostgresqlServer,
} from './helpers/earlierInstallations'
import { resolveTestProviders } from './helpers/eachProvider'
import { localEpochSwitch } from './helpers/epochSwitchProgram'
import {
  EVERY,
  expectInUse,
  expectRefused,
  expectTaken,
  lookingAt,
  start,
} from './helpers/installationCommands'
import type { ServerDatabase } from './helpers/installationState'
import { failAt, restoreOperationsForTest } from './helpers/restoreOperations'
import { pointerPathOf } from './helpers/restoreLiveHome'
import { describeRfc398Postgresql, rfc398Postgresql } from './helpers/rfc398Postgresql'
import { useScopedEnv } from './helpers/scopedEnv'
import { emptied, switchedByHand, upgradedByItself } from './helpers/switchedInstallations'

setDefaultTimeout(180_000)

const HEAD = persistenceHead().contract.version
const BELOW = installationBelowFloor(UPGRADE_FLOOR, { restorePending: false })
const NO_SWITCH = 'dbm_e2_never_made_here'

const providers = resolveTestProviders(process.env)
const scopedEnv = useScopedEnv()
let root: string
let server: PostgresqlServer | null = null
/** Backups of this release. */
let backup: string
let anotherBackup: string

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'aw-rfc749-lost-'))
  if (providers.includes('postgresql')) server = await rfc398Postgresql()
  backup = await backupOfThisRelease(newHome(), 'restored')
  anotherBackup = await backupOfThisRelease(newHome(), 'restored-again')
})
afterAll(async () => {
  await server?.close()
  rmSync(root, { recursive: true, force: true })
})

let homes = 0
function newHome(from?: string): string {
  const home = join(root, `home-${++homes}`)
  if (from === undefined) mkdirSync(home)
  else cpSync(from, home, { recursive: true })
  return home
}

/** From here on the commands work in this home, as if the program had been started there. */
function workIn(
  home: string,
  database: { readonly url: string } | null = null,
  target: { readonly url: string } | null = null,
): void {
  scopedEnv.set('AGENT_WORKFLOW_HOME', home)
  scopedEnv.set('AW_PG_URL', database?.url)
  scopedEnv.set('AW_TARGET_URL', target?.url)
}

async function guidanceOf(operationId: string): Promise<readonly string[]> {
  const { said, exitCode } = await db('migration', 'status', operationId, '--json')
  expect({ said, exitCode }).toMatchObject({ exitCode: 0 })
  return (JSON.parse(said) as EpochSwitchStatusView).guidance
}

/** An installation without that file. */
interface Lost {
  readonly home: string
  /** The database that was in use. */
  readonly database: ServerDatabase
  /** What the settings name. */
  readonly settings: { readonly url: string } | null
  /** The switch it came from. */
  readonly operationId: string | null
  /** The folder with what was copied away in time. */
  readonly kept: string
}

/** The folder this installation used before still has the file and the records beside it. */
function lose(from: Omit<Lost, 'kept'>, also: { readonly records: boolean }): Lost {
  const kept = newHome(from.home)
  rmSync(pointerPathOf(from.home))
  if (also.records) rmSync(join(from.home, 'database-migrations'), { recursive: true, force: true })
  return { ...from, kept }
}

function copyBack({ home, kept }: Lost): void {
  cpSync(pointerPathOf(kept), pointerPathOf(home))
  const records = join(kept, 'database-migrations')
  if (existsSync(records)) cpSync(records, join(home, 'database-migrations'), { recursive: true })
}

const installed = async (provider: DatabaseProvider): Promise<Omit<Lost, 'kept'>> => {
  const home = newHome()
  const database = await installAtVersion(home, HEAD, provider === 'postgresql' ? server : null)
  return { home, database, settings: database, operationId: null }
}
const converted = async (provider: DatabaseProvider): Promise<Omit<Lost, 'kept'>> => {
  const home = newHome()
  const { operationId, database } = await upgradedByItself(
    home,
    provider === 'postgresql' ? server : null,
  )
  return { home, database, settings: database?.before ?? null, operationId }
}

interface Row {
  readonly make: () => Promise<Lost>
  readonly content: { readonly groups?: readonly string[]; readonly workflows?: readonly string[] }
}

const ROWS: Readonly<Record<DatabaseProvider, Readonly<Record<string, Row>>>> = {
  sqlite: {
    'v0.20.1 converted': {
      make: async () => lose(await converted('sqlite'), { records: false }),
      content: { workflows: ['kept'] },
    },
    // The database from before the conversion still lies in the home, and nothing says any more that it was converted.
    'v0.20.1 converted, without its records': {
      make: async () => lose(await converted('sqlite'), { records: true }),
      content: { workflows: ['kept'] },
    },
    'installed with this format': {
      make: async () => lose(await installed('sqlite'), { records: true }),
      content: { groups: ['kept'] },
    },
  },
  postgresql: {
    'v0.20.1 converted': {
      make: async () => lose(await converted('postgresql'), { records: false }),
      content: { workflows: ['kept'] },
    },
    'installed with this format': {
      make: async () => lose(await installed('postgresql'), { records: true }),
      content: { groups: ['kept'] },
    },
  },
}

for (const provider of providers)
  for (const [name, { make, content }] of Object.entries(ROWS[provider]))
    describe(`an installation ${name}, on ${provider}`, () => {
      let lost: Lost
      beforeAll(async () => {
        lost = await make()
      })
      /** The same home once more; the database on the server stays where it is. */
      const another = (): Lost => ({ ...lost, home: newHome(lost.home) })

      test('every command names the missing file, and nothing changes', async () => {
        const { home, database, settings, operationId } = lost
        workIn(home, settings)
        await expectRefused(home, database, databasePointerLost(home, provider), {
          ...EVERY,
          ...lookingAt(operationId ?? NO_SWITCH),
        })
      })

      test('with the file and the folder copied back it is in use again', async () => {
        const back = another()
        workIn(back.home, back.settings)
        copyBack(back)
        await expectInUse(back.home, back.database, content)
      })

      for (const flag of ['--yes', '--stage'])
        test(`when they are lost, \`restore ${flag}\` and a start lead to an installation that serves`, async () => {
          const { home, operationId } = another()
          // The settings name an empty database on a server; a file database needs no change.
          const target = server && provider === 'postgresql' ? await server.create() : null
          workIn(home, target)
          await restore(backup, flag)
          await start()
          await expectInUse(home, target, { workflows: ['restored'] })

          // What is left of the switch is about another database, and in nobody's way.
          if (operationId !== null && existsSync(join(home, 'database-migrations', operationId)))
            expect(await guidanceOf(operationId)).toEqual([switchReplaced(operationId)])
          if (target) await emptied(target)
          await restore(anotherBackup, '--yes')
          await expectInUse(home, target, { workflows: ['restored-again'] })
        })
    })

describeRfc398Postgresql('on a server', () => {
  test('a restore does not take the database that was in use for its target, and does not ask for an empty one', async () => {
    const { home, database, settings } = lose(await installed('postgresql'), { records: true })
    workIn(home, settings)
    const sentence = databasePointerLost(home, 'postgresql')
    const restores = restoreOperationsForTest({
      appHome: home,
      databaseConfig: installedConfiguration().database,
      env: process.env,
    })
    await expectRefused(home, database, sentence, {
      'restore --yes': () => refusalOf(() => restore(backup, '--yes')),
      'a staged request': () =>
        refusalOf(() =>
          restores.request({
            artifactPath: backup,
            mode: 'staged',
            options: { noSafetyBackup: true, noMigrate: false, skipIntegrityCheck: false },
          }),
        ),
    })
  })

  // It was accepted with an empty database in the settings, and the service is started with the ones of before.
  test('a restore that finds that database in its way when it is due says the same, and can be called off', async () => {
    const { home, database, settings } = lose(await installed('postgresql'), { records: true })
    workIn(home, await server!.create())
    await restore(backup, '--stage')
    workIn(home, settings)
    const sentence = databasePointerLost(home, 'postgresql')
    expect(await refusalOf(start)).toStartWith(`${sentence}\n`)
    expect(await restore('status')).toContain(sentence)

    await restore('cancel')
    await expectRefused(home, database, sentence)
  })

  test('the previous format says the same, and is recognised again with the file copied back', async () => {
    const home = newHome()
    const database = await previousFormatOnPostgresql(server!, home)
    const lost = lose({ home, database, settings: database, operationId: null }, { records: false })
    workIn(home, database)
    await expectRefused(home, database, databasePointerLost(home, 'postgresql'), {
      ...EVERY,
      ...lookingAt(NO_SWITCH),
    })
    copyBack(lost)
    await expectRefused(home, database, BELOW)
  })

  test('a restore that stopped in the middle is named before the missing file, and `start` finishes it', async () => {
    const home = newHome()
    const database = await server!.create()
    writeSettings(home, { database: { provider: 'postgresql', urlEnv: 'AW_PG_URL' } })
    workIn(home, database)
    const stopped = restoreOperationsForTest({
      appHome: home,
      databaseConfig: installedConfiguration().database,
      env: process.env,
      checkpoint: failAt(new Set(['restore-after-generation-activated'])),
    })
    await expect(
      stopped.request({
        artifactPath: backup,
        mode: 'cold',
        options: { noSafetyBackup: true, noMigrate: false, skipIntegrityCheck: false },
      }),
    ).rejects.toThrow()
    expect(existsSync(pointerPathOf(home))).toBe(false)

    const { start: _finishesIt, ...others } = EVERY
    const said = await refusalOf(migrateCommand)
    expect(said).toMatch(/^restore operation \S+ \(cold, postgresql\) is open at phase staged/)
    expect(said).toMatch(/agent-workflow restore resume \S+/)
    expect(said).not.toContain('database-generation.json')
    await expectRefused(home, database, said, { ...others, ...lookingAt(NO_SWITCH) })

    // The first command it teaches answers.
    expect(await restore('status')).toContain('phase:      staged')

    await expectTaken(home, database, { workflows: ['restored'] })
  })

  // Its settings never named the server: only the record of the switch still knows of it.
  test('a move from a file to a server that was completed is no older installation', async () => {
    const operationId = 'dbm_e2_from_file_to_server'
    const home = newHome()
    await previousFormatOnSqlite(home)
    const target = await server!.create()
    workIn(home, null, target)
    const application = localEpochSwitch({
      appHome: home,
      config: installedConfiguration(),
      env: process.env,
    })
    const { plan } = await application.plan({
      requestedOperationId: operationId,
      target: { provider: 'postgresql', urlEnv: 'AW_TARGET_URL' },
    })
    await application.run({ operationId, approve: plan.approvalDigest })
    await application.verify({ operationId })
    await application.complete({ operationId })
    await expectTaken(home, target, { workflows: ['kept'] })

    rmSync(pointerPathOf(home))
    await expectRefused(home, target, databasePointerLost(home, 'postgresql'), {
      ...EVERY,
      ...lookingAt(operationId),
    })
  })
})

if (providers.includes('sqlite'))
  describe('which files of a home without a pointer are a database that was in use', () => {
    /** Every program that has been here has written its settings. */
    const homeWithSettings = () => {
      const home = newHome()
      writeSettings(home, {})
      return home
    }
    const sentenceIn = (home: string) => databasePointerLost(home, 'sqlite')
    const everyCommandSays = async (home: string, sentence: string) => {
      workIn(home)
      await expectRefused(home, null, sentence)
    }
    /** A database of this format that nobody has written to yet. */
    const firstInstallation = (home: string, generationId: string) =>
      databaseFileAtVersion(join(home, 'databases', generationId, 'db.sqlite'), HEAD, generationId)
    /** One that a restore or a rollback took out of use. */
    const outOfUse = async (home: string) => {
      await firstInstallation(home, GENERATION)
      await changeMeta(home, null, 'generations', "state = 'retired', retired_at = 1")
    }

    test('two first installations that were interrupted: nobody can say which one somebody has seen', async () => {
      const home = homeWithSettings()
      await firstInstallation(home, 'dbg_first_installation')
      await firstInstallation(home, 'dbg_second_installation')
      await everyCommandSays(home, sentenceIn(home))
    })

    test('one that is out of use, or cannot be read, with nothing else in the home', async () => {
      const retired = homeWithSettings()
      await outOfUse(retired)
      await everyCommandSays(retired, sentenceIn(retired))

      const damaged = homeWithSettings()
      mkdirSync(join(damaged, 'databases/dbg_damaged_file'), { recursive: true })
      writeFileSync(join(damaged, 'databases/dbg_damaged_file/db.sqlite'), 'no database at all')
      await everyCommandSays(damaged, sentenceIn(damaged))
    })

    test('beside an older database that one is history: the older one is in use', async () => {
      const home = newHome()
      await previousFormatOnSqlite(home)
      await outOfUse(home)
      await everyCommandSays(home, BELOW)
    })

    test('a switch that was made says so by itself, whatever became of its database file', async () => {
      const operationId = 'dbm_e2_made_and_unchecked'
      const home = newHome()
      await switchedByHand(home, null, operationId)
      const { payload } = JSON.parse(readFileSync(pointerPathOf(home), 'utf8')) as {
        readonly payload: { readonly database: { readonly relativePath: string } }
      }
      rmSync(pointerPathOf(home))
      rmSync(dirname(join(home, payload.database.relativePath)), { recursive: true })
      await everyCommandSays(home, sentenceIn(home))
    })

    // Its folder has another name as long as the copy is not whole, and no pointer ever named it.
    test('what a restore had copied when it was stopped and called off was in nobody’s use', async () => {
      const home = homeWithSettings()
      workIn(home)
      const stopped = restoreOperationsForTest({
        appHome: home,
        databaseConfig: installedConfiguration().database,
        env: process.env,
        checkpoint: failAt(new Set(['restore-stage-copied'])),
      })
      await expect(
        stopped.request({
          artifactPath: backup,
          mode: 'cold',
          options: { noSafetyBackup: true, noMigrate: false, skipIntegrityCheck: false },
        }),
      ).rejects.toThrow()
      await restore('cancel')
      expect(readdirSync(join(home, 'databases'))).toEqual([
        expect.stringMatching(/^\.dbg_restore_.+\.tmp$/),
      ])
      await expectTaken(home, null, { workflows: [] })
    })

    test('the target of a switch that never happened was in nobody’s use', async () => {
      const operationId = 'dbm_e2_stopped_before_it'
      const home = newHome()
      await previousFormatOnSqlite(home)
      workIn(home)
      const application = localEpochSwitch(
        { appHome: home, config: installedConfiguration(), env: process.env },
        (point) => {
          if (point === 'after-meta-receipt') throw new Error('stopped here')
        },
      )
      const { plan } = await application.plan({ requestedOperationId: operationId })
      await expect(application.run({ operationId, approve: plan.approvalDigest })).rejects.toThrow(
        'stopped here',
      )
      expect(existsSync(pointerPathOf(home))).toBe(false)
      await everyCommandSays(home, upgradeLeftUnfinished(UPGRADE_FLOOR, operationId))
    })
  })
