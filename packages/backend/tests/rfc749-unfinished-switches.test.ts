// RFC-749 (design §2.1): what another release left open in an installation this release takes. v0.20.1 was stopped before the
// check of its automatic upgrade, or somebody switched by hand and left it at that. As long as that release can open the
// database, every command sends there: a harmless one like `backup` used to bring the database to the schema of this release
// first, and from then on nobody could end the upgrade, `start` undid the switch or failed for good (second gate reader). Once
// the database is past the floor the installation is in use, whatever its records say. A switch that was checked is left open as
// well, until somebody completes it: the last part is about the way back after such a database was lost.
// What `status --json` says about a rollback is what `rollback` does, and `trace` of a replaced switch answers as long as its
// database lies there: on a server the restore has taken it away, and "v3-target-generation-mismatch" was all it said.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { installedConfiguration } from '@/bootstrap/installedDatabase'
import { persistenceHead } from '@/bootstrap/persistenceHead'
import { undoBeforeFirstWrite } from '@/modules/system-operations/application/epochSwitch/status'
import type { EpochSwitchFaultPoint } from '@/modules/system-operations/domain/epochSwitch/model'
import {
  backupLeftToConvert,
  installationBelowFloor,
  rollbackLeftUnfinished,
  switchOutgrown,
  switchReplaced,
  UPGRADE_FLOOR,
  upgradeLeftUnfinished,
} from '@/modules/system-operations/domain/epochSwitch/upgradeFloor'
import type { EpochSwitchStatusView } from '@/modules/system-operations/public/types'
import type { DatabaseProvider } from '@/platform/persistence/databaseProviders'
import { db, refusalOf, refusedDb, restore } from './helpers/commandLine'
import { backupOfThisRelease, copyByThePreviousFormat } from './helpers/earlierBackups'
import {
  installAtVersion,
  installedNow,
  markFirstWrite,
  recordUpgrade,
  type PostgresqlServer,
} from './helpers/earlierInstallations'
import { resolveTestProviders } from './helpers/eachProvider'
import { localEpochSwitch } from './helpers/epochSwitchProgram'
import {
  endingSwitch,
  EVERY,
  expectInUse,
  expectRefused,
  expectTaken,
  goingOnWith,
  lines,
  start,
} from './helpers/installationCommands'
import { liveSqlitePath } from './helpers/restoreLiveHome'
import { restoreOperationsForTest } from './helpers/restoreOperations'
import { rfc398Postgresql } from './helpers/rfc398Postgresql'
import { useScopedEnv } from './helpers/scopedEnv'
import {
  atVersionOfThatRelease,
  builtByThatRelease,
  copyOf,
  emptied,
  switchedByHand,
  upgradedByItself,
  type SwitchedDatabase,
} from './helpers/switchedInstallations'

setDefaultTimeout(180_000)

const OPERATION = 'dbm_e2_switched_by_v0201'
const UNFINISHED = upgradeLeftUnfinished(UPGRADE_FLOOR, OPERATION)
const NOT_EMPTY =
  'PostgreSQL restore requires the configured database profile to point at an empty target or the same resumable restore operation; stop writes, switch the profile to an empty target, and retry'
const { schemaVersion: FLOOR } = UPGRADE_FLOOR
const HEAD = persistenceHead().contract.version

const providers = resolveTestProviders(process.env)
const scopedEnv = useScopedEnv()
let root: string
let server: PostgresqlServer | null = null

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'aw-rfc749-unfinished-'))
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
function workIn(
  home: string,
  settings: { readonly url: string } | null | undefined,
  target: { readonly url: string } | null = null,
): void {
  scopedEnv.set('AGENT_WORKFLOW_HOME', home)
  scopedEnv.set('AW_PG_URL', settings?.url)
  scopedEnv.set('AW_TARGET_URL', target?.url)
}

function changeSettings(home: string, change: { readonly autoEpochMigration?: boolean }): void {
  const path = join(home, 'config.json')
  const settings = JSON.parse(readFileSync(path, 'utf8')) as object
  writeFileSync(path, JSON.stringify({ ...settings, ...change }))
}

/** A command that looks at a switch or changes one, and what it teaches next. */
async function answered(line: string): Promise<EpochSwitchStatusView> {
  const { said, exitCode } = await db('migration', ...line.split(' '), '--json')
  expect({ line, said, exitCode }).toMatchObject({ line, exitCode: 0 })
  return JSON.parse(said) as EpochSwitchStatusView
}

const given = (home: string) => ({
  appHome: home,
  config: installedConfiguration(),
  env: process.env,
})

const stoppedAt = (stop: EpochSwitchFaultPoint) => (point: EpochSwitchFaultPoint) => {
  if (point === stop) throw new Error('stopped here')
}

const restoring = (backup: string) => ({
  'restore --yes': () => refusalOf(() => restore(backup, '--yes')),
  'restore --stage': () => refusalOf(() => restore(backup, '--stage')),
})

/** The same from the settings page, which asks for no plan before. */
const uploading = (home: string, backup: string) => ({
  'POST /api/restore': () =>
    refusalOf(() =>
      restoreOperationsForTest({
        appHome: home,
        databaseConfig: installedConfiguration().database,
        env: process.env,
      }).request({
        artifactPath: backup,
        mode: 'staged',
        options: { noSafetyBackup: false, noMigrate: false, skipIntegrityCheck: false },
      }),
    ),
})

/** What is written about the end of a switch. */
async function endOf(operationId: string): Promise<unknown> {
  const { said, exitCode } = await db('migration', 'receipt', operationId, 'switch', '--json')
  expect({ said, exitCode }).toMatchObject({ exitCode: 0 })
  const { json } = JSON.parse(said) as { readonly json: string }
  const { payload } = JSON.parse(json) as { readonly payload: { readonly kind: string } }
  expect(payload.kind).toBe('completed')
  return payload
}

const MADE = ['by itself', 'by hand'] as const

for (const provider of providers)
  describe(`a switch another release left open, on ${provider}`, () => {
    let made: { readonly home: string; readonly database: SwitchedDatabase | null }
    let backup: string
    beforeAll(async () => {
      const home = newHome()
      made = { home, database: await switchedByHand(home, serverOf(provider), OPERATION) }
      backup = await backupOfThisRelease(newHome(), 'restored')
    })

    /** The same installation once more, and the commands work in it. Its database has the schema of this release. */
    async function switched(how: (typeof MADE)[number]) {
      const home = newHome(made.home)
      const database = made.database && (await copyOf(server!, made.database))
      if (how === 'by itself') await recordUpgrade(home, provider, OPERATION, 'approved')
      workIn(home, database?.before, database)
      return { home, database }
    }

    /** As v0.20.1 left it. */
    async function leftBy(how: (typeof MADE)[number]) {
      const left = await switched(how)
      await atVersionOfThatRelease(left.home, serverOf(provider), left.database)
      return left
    }

    for (const how of MADE) {
      test(`made ${how}: every command names the release that can end it, and nothing changes`, async () => {
        const { home, database } = await leftBy(how)
        await expectRefused(home, database, UNFINISHED, {
          ...EVERY,
          ...goingOnWith(OPERATION),
          ...lines([`migration trace ${OPERATION} --task any`]),
          ...endingSwitch(OPERATION),
          ...restoring(backup),
        })
        // Its record can be read without the database.
        const { journal, guidance, rollback } = await answered(`status ${OPERATION}`)
        expect(journal.payload).toMatchObject({ phase: 'activated', status: 'running' })
        expect(guidance).toEqual([UNFINISHED])
        expect(rollback.allowed).toBe(false)
        await answered(`receipt ${OPERATION} activation`)
      })

      test(`made ${how}: with the automatic upgrade off it is used as it is, and it stays in use when that is on again`, async () => {
        const { home, database } = await leftBy(how)
        changeSettings(home, { autoEpochMigration: false })
        // A restore would take the database away that the other release still has to check.
        await expectRefused(home, database, UNFINISHED, {
          ...lines(['migration plan']),
          ...goingOnWith(OPERATION),
          ...endingSwitch(OPERATION),
          ...restoring(backup),
        })
        await expectTaken(home, database, { groups: ['kept'] })

        changeSettings(home, { autoEpochMigration: undefined })
        await expectInUse(home, database, { groups: ['kept'] })
        await markFirstWrite(home, database, 1)
        await expectInUse(home, database, { groups: ['kept'] })
      })

      test(`made ${how}, past the floor: whoever asks about it hears that nothing has to be done`, async () => {
        const { home, database } = await switched(how)
        const accepting = lines([
          `migration verify ${OPERATION}`,
          `migration complete ${OPERATION}`,
        ])
        const undo = switchOutgrown(OPERATION, { undo: true })
        await expectRefused(home, database, undo, accepting)
        expect((await answered(`status ${OPERATION}`)).guidance).toEqual([
          undo,
          undoBeforeFirstWrite(OPERATION),
        ])

        await markFirstWrite(home, database, 1)
        const over = switchOutgrown(OPERATION, { undo: false })
        await expectRefused(home, database, over, endingSwitch(OPERATION))
        expect((await answered(`status ${OPERATION}`)).guidance).toEqual([over])
        await answered(`trace ${OPERATION} --task no-such-task`)
        await expectInUse(home, database, { workflows: ['kept'] })
      })

      // The second time the database from before is in use again. A file database of that format needs nothing that names it, so
      // there is no pointer file then, and nobody has lost one.
      test.each(['after-retire', 'after-rollback-file'] as const)(
        `made ${how}, past the floor: before the first write it can be undone, also when that is stopped %s`,
        async (stop) => {
          const { home, database } = await switched(how)
          await expect(
            localEpochSwitch(given(home), stoppedAt(stop)).rollback({ operationId: OPERATION }),
          ).rejects.toThrow('stopped here')
          const half = rollbackLeftUnfinished(OPERATION)
          await expectRefused(home, database, half, {
            ...EVERY,
            ...goingOnWith(OPERATION),
            ...lines([`migration verify ${OPERATION}`, `migration complete ${OPERATION}`]),
            // With the database from before in use again, a restore meets an older installation.
            ...(stop === 'after-retire' && restoring(backup)),
          })
          expect((await answered(`status ${OPERATION}`)).guidance).toEqual([half])

          // The previous format is in use again. v0.20.1 still has its own upgrade to end there.
          const next =
            how === 'by itself'
              ? UNFINISHED
              : installationBelowFloor(UPGRADE_FLOOR, { restorePending: false })
          const { journal, guidance } = await answered(`rollback ${OPERATION}`)
          expect(journal.payload.status).toBe('rolled-back')
          expect(guidance.at(-1)).toBe(next)
          await expectRefused(home, database, next)
        },
      )
    }

    for (const [how, flag] of [
      ['by itself', '--stage'],
      ['by hand', '--yes'],
    ] as const)
      test(`made ${how}, past the floor: \`restore ${flag}\` puts a backup in its place, and the next start serves that`, async () => {
        const { home, database } = await switched(how)
        // A server wants an empty target. A file is put beside the one in use, whether or not anybody has written there.
        if (database) await emptied(database)
        else if (how === 'by hand') await markFirstWrite(home, null, 1)
        await restore(backup, flag)
        await start()
        await expectInUse(home, database, { workflows: ['restored'] })
        const { journal, guidance, rollback } = await answered(`status ${OPERATION}`)
        expect(journal.payload.status).toBe('completed')
        expect(guidance).toEqual([switchReplaced(OPERATION)])
        expect(rollback.allowed).toBe(false)

        const trace = `trace ${OPERATION} --task no-such-task`
        if (database)
          expect(await refusedDb('migration', ...trace.split(' '))).toBe(switchReplaced(OPERATION))
        // The file it made still lies beside the one in use.
        else await answered(trace)
      })

    test('checked and not completed, it has to be completed or undone before a restore, and then the backup takes its place', async () => {
      const { home, database } = await switched('by hand')
      await localEpochSwitch(given(home)).verify({ operationId: OPERATION })
      const open = `epoch-switch-rollback-window-open: complete or roll back db migration ${OPERATION} before restore or provider move`
      await expectRefused(home, database, open, uploading(home, backup))
      // The command makes a plan first, and on a server that one wants an empty database.
      await expectRefused(home, database, database ? NOT_EMPTY : open, restoring(backup))

      await answered(`complete ${OPERATION}`)
      const end = await endOf(OPERATION)
      if (database) await emptied(database)
      await restore(backup, '--yes')
      await expectInUse(home, database, { workflows: ['restored'] })
      expect(await endOf(OPERATION)).toEqual(end)
      expect(end).toMatchObject({ health: { passed: true } })
    })
  })

// `db migration restore-backup` of v0.20.1, and nobody ran it. The installation beside it was never touched.
for (const provider of providers)
  describe(`the restore of an older backup that was only planned, beside an installation on ${provider}`, () => {
    let older: string
    beforeAll(async () => {
      older = (await copyByThePreviousFormat(newHome())).archive
    })

    async function planned(version: number) {
      const home = newHome()
      const database = await installAtVersion(home, version, serverOf(provider))
      const target = server && provider === 'postgresql' ? await server.create() : null
      workIn(home, database, target)
      const { operationId, plan } = await localEpochSwitch(given(home)).restoreBackup({
        artifact: older,
        ...(database && { target: { provider: 'postgresql', urlEnv: 'AW_TARGET_URL' } }),
      })
      return { home, database, target, operationId, plan }
    }

    test('it is said what to do with that backup and how to end the operation, and then the installation is taken', async () => {
      const { home, database, operationId } = await planned(FLOOR)
      const left = backupLeftToConvert(UPGRADE_FLOOR, operationId, 'old-sqlite')
      await expectRefused(home, database, left, { ...EVERY, ...goingOnWith(operationId) })
      expect((await answered(`status ${operationId}`)).guidance).toEqual([left])

      expect((await answered(`discard ${operationId} --confirm`)).guidance).toEqual([
        'Discarded: nothing was switched.',
      ])
      await expectTaken(home, database, { groups: ['kept'] })
    })

    // This release cannot open what v0.20.1 had built until then. Without that, `discard` said "v3-target-generation-mismatch",
    // and the installation beside it was refused for good.
    test('one that was stopped while it converted ends the same way', async () => {
      const { home, database, target, operationId, plan } = await planned(FLOOR)
      const stopping = localEpochSwitch(given(home), stoppedAt('after-validation'))
      await expect(stopping.run({ operationId, approve: plan.approvalDigest })).rejects.toThrow(
        'stopped here',
      )
      const { journal } = await answered(`status ${operationId}`)
      const built = journal.payload.target
      await builtByThatRelease(home, target, built)

      const left = backupLeftToConvert(UPGRADE_FLOOR, operationId, 'old-sqlite')
      await expectRefused(home, database, left, { ...EVERY, ...goingOnWith(operationId) })
      const discarded = await answered(`discard ${operationId} --confirm`)
      expect(discarded.journal.payload.status).toBe('abandoned')
      await expectTaken(home, database, { groups: ['kept'] })
      expect((await installedNow(home, database)).generationId).not.toBe(built.generationId)
    })

    // What is taken out of use then is the database the operation was building, not the one of the installation.
    test('giving it up can be stopped half way, and the installation stays in use', async () => {
      const { home, database, operationId, plan } = await planned(HEAD)
      const stopping = (stop: EpochSwitchFaultPoint) =>
        localEpochSwitch(given(home), stoppedAt(stop))
      await expect(
        stopping('after-validation').run({ operationId, approve: plan.approvalDigest }),
      ).rejects.toThrow('stopped here')
      await expect(
        stopping('after-retire').discard({ operationId, confirm: true }),
      ).rejects.toThrow('stopped here')
      await expectInUse(home, database, { groups: ['kept'] })

      const discarded = await answered(`discard ${operationId} --confirm`)
      expect(discarded.journal.payload.status).toBe('abandoned')
      await expectInUse(home, database, { groups: ['kept'] })
    })

    test('an installation past the floor is in use beside it; only who goes on with that operation is told', async () => {
      const { home, database, operationId } = await planned(HEAD)
      await expectInUse(home, database, { groups: ['kept'] })
      await expectRefused(
        home,
        database,
        backupLeftToConvert(UPGRADE_FLOOR, operationId, 'old-sqlite'),
        { ...lines(['migration plan']), ...goingOnWith(operationId) },
      )
    })
  })

// v0.20.1 checks every upgrade it makes by itself, and nobody has to complete it. When such a database was lost, no backup could
// be restored in its home any more: the restore looked into it for the end of the switch and stopped with "schema-history
// metadata is absent". On a server that hit everybody, for a restore wants an empty database under the name of the one in use.
for (const provider of providers)
  describe(`an upgrade that v0.20.1 made and checked, on ${provider}`, () => {
    let from: string
    let upgraded: Awaited<ReturnType<typeof upgradedByItself>>
    let backup: string
    beforeAll(async () => {
      from = newHome()
      upgraded = await upgradedByItself(from, serverOf(provider))
      backup = await backupOfThisRelease(newHome(), 'restored')
    })

    // A file can be gone altogether. On a server the restore wants a database there, and an empty one.
    for (const lost of provider === 'sqlite' ? ['gone', 'empty'] : ['empty'])
      for (const flag of ['--yes', '--stage'])
        test(`with its database ${lost}, \`restore ${flag}\` puts a backup in its place, and the next start serves that`, async () => {
          const { operationId, database } = upgraded
          const home = newHome(from)
          workIn(home, database?.before)
          if (database) await emptied(database)
          else if (lost === 'gone') rmSync(dirname(liveSqlitePath(home)), { recursive: true })
          else writeFileSync(liveSqlitePath(home), '')
          await restore(backup, flag)
          await start()
          await expectInUse(home, database, { workflows: ['restored'] })
          const { guidance } = await answered(`status ${operationId}`)
          expect(guidance).toEqual([switchReplaced(operationId)])
          expect(await endOf(operationId)).toMatchObject({ health: { passed: false } })
        })
  })
