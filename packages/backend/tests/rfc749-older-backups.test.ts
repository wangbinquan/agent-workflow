// RFC-749 (design §2.2, §2.4): a backup from before the floor, handed to every way a restore begins. The words name the way
// that is open to its kind, and nothing was restored, copied or noted down for later. A backup from the floor on is restored as
// before and ends at the schema of this release. The cases at the end came from the second gate reader, who had taken those
// lines out of the program and seen no test fail. Elsewhere: the answer of the route in `rfc213-restore-route.test.ts`, the
// words on the page in the frontend's `rfc213-restore-ui.test.tsx`, the hosted job in `rfc739-switch-hosted-job.test.ts`, the
// copy a conversion kept in `rfc749-refused-installations.test.ts`, and archives the released programs made in the release gate.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installedConfiguration } from '@/bootstrap/installedDatabase'
import { persistenceHead } from '@/bootstrap/persistenceHead'
import { persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import {
  backupBelowFloor,
  backupNotToConvert,
  UPGRADE_FLOOR,
  type OlderBackup,
} from '@/modules/system-operations/domain/epochSwitch/upgradeFloor'
import type { DatabaseProvider } from '@/platform/persistence/databaseProviders'
import { refusalOf, refusedDb, restore } from './helpers/commandLine'
import { resolveTestProviders } from './helpers/eachProvider'
import {
  backupAtVersion,
  backupByThePreviousFormatOnPostgresql,
  backupOfALaterRelease,
  backupOfTheFirstRelease,
  copyByThePreviousFormat,
  type EarlierBackup,
} from './helpers/earlierBackups'
import {
  installAtVersion,
  installedNow,
  writeSettings,
  type PostgresqlServer,
} from './helpers/earlierInstallations'
import {
  installationChanges,
  installationState,
  type ServerDatabase,
} from './helpers/installationState'
import {
  applyDueRestoreForTest,
  restoreOperationsForTest,
  stageRestoreForTest,
} from './helpers/restoreOperations'
import { rfc398Postgresql } from './helpers/rfc398Postgresql'
import { useScopedEnv } from './helpers/scopedEnv'
import { withoutFloor } from './helpers/upgradeFloor'

setDefaultTimeout(180_000)

const HEAD = persistenceHead().contract.version
const { schemaVersion: FLOOR } = UPGRADE_FLOOR

interface Kind {
  readonly kind: OlderBackup
  make(root: string): Promise<EarlierBackup>
}

const OLDER: Readonly<Record<string, Kind>> = {
  'the first release, without a manifest': { kind: 'old-sqlite', make: backupOfTheFirstRelease },
  'v0.19.2 on SQLite': { kind: 'old-sqlite', make: copyByThePreviousFormat },
  'v0.19.2 on PostgreSQL': { kind: 'old-postgresql', make: backupByThePreviousFormatOnPostgresql },
  ...Object.fromEntries(
    [0, FLOOR - 1].flatMap((version) =>
      (['sqlite', 'postgresql'] as const).map((provider) => [
        `version ${version} of the schema on ${provider}`,
        {
          kind: 'numbered' as const,
          make: (root: string) => backupAtVersion(root, version, provider),
        },
      ]),
    ),
  ),
}

const providers = resolveTestProviders(process.env)
const scopedEnv = useScopedEnv()
let root: string
let server: PostgresqlServer | null = null

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'aw-rfc749-backups-'))
  if (providers.includes('postgresql')) server = await rfc398Postgresql()
})
afterAll(async () => {
  await server?.close()
  rmSync(root, { recursive: true, force: true })
})

let folders = 0
function newFolder(): string {
  const folder = join(root, String(++folders))
  mkdirSync(folder)
  return folder
}

const made = new Map<string, Promise<EarlierBackup>>()
/** Every backup is made once, by the first case that asks for it. */
function backupOf(name: string, make: (root: string) => Promise<EarlierBackup>) {
  const backup = made.get(name) ?? make(newFolder())
  made.set(name, backup)
  return backup
}

/** From here on the commands work in this home, as if the program had been started there. */
function workIn(home: string, database: { readonly url: string } | null): void {
  scopedEnv.set('AGENT_WORKFLOW_HOME', home)
  scopedEnv.set('AW_PG_URL', database?.url)
}

const installation = (home: string) => ({
  appHome: home,
  databaseConfig: installedConfiguration().database,
  env: process.env,
})
const requestIn = (home: string) => restoreOperationsForTest(installation(home))

const options = (skipIntegrityCheck: boolean) => ({
  noSafetyBackup: false,
  noMigrate: false,
  skipIntegrityCheck,
})

/** Every way a restore begins. The requests are what is behind the command and behind the page, once a backup got that far. */
const ways = (
  home: string,
  { archive, folder }: EarlierBackup,
): Readonly<Record<string, () => Promise<string>>> => ({
  'restore, the plan': () => refusalOf(() => restore(archive)),
  'restore --dry-run': () => refusalOf(() => restore(archive, '--dry-run')),
  'restore --yes': () => refusalOf(() => restore(archive, '--yes')),
  'restore --yes, unchecked': () =>
    refusalOf(() => restore(archive, '--yes', '--skip-integrity-check', '--no-migrate')),
  'restore --yes, unpacked': () => refusalOf(() => restore(folder, '--yes')),
  'restore --stage': () => refusalOf(() => restore(archive, '--stage')),
  'db migration restore-backup': () => refusedDb('migration', 'restore-backup', archive),
  'db migration restore-backup, unpacked': () => refusedDb('migration', 'restore-backup', folder),
  ...Object.fromEntries(
    (['cold', 'staged'] as const).flatMap((mode) =>
      [false, true].map((unchecked) => [
        `a ${mode} request${unchecked ? ', unchecked' : ''}`,
        () =>
          refusalOf(() =>
            requestIn(home).request({ artifactPath: archive, mode, options: options(unchecked) }),
          ),
      ]),
    ),
  ),
})

for (const provider of providers)
  describe(`into an installation on ${provider}`, () => {
    const home = () => join(root, `installation-on-${provider}`)
    let database: Awaited<ReturnType<typeof installAtVersion>>
    beforeAll(async () => {
      database = await installAtVersion(home(), HEAD, provider === 'postgresql' ? server : null)
    })

    for (const [name, { kind, make }] of Object.entries(OLDER))
      test(`a backup of ${name} is refused with the way that is open to it, and nothing changes`, async () => {
        const backup = await backupOf(name, make)
        workIn(home(), database)
        const before = await installationState(home(), database)
        const answers: Record<string, string> = {}
        for (const [way, ask] of Object.entries(ways(home(), backup))) answers[way] = await ask()
        const sentence = backupBelowFloor(UPGRADE_FLOOR, kind)
        expect(answers).toEqual(
          Object.fromEntries(Object.keys(answers).map((way) => [way, sentence])),
        )
        expect(installationChanges(before, await installationState(home(), database))).toEqual([])
      })
  })

/** An empty home whose settings name an empty database. */
async function emptyHome(provider: DatabaseProvider) {
  const home = newFolder()
  const database = provider === 'postgresql' ? await server!.create() : null
  writeSettings(home, database ? { database: { provider, urlEnv: 'AW_PG_URL' } } : {})
  workIn(home, database)
  return { home, database }
}

async function expectRestored(home: string, database: ServerDatabase): Promise<void> {
  expect(await installedNow(home, database)).toMatchObject({ version: HEAD, groups: ['kept'] })
}

/** SQLite restores the database file of a backup, PostgreSQL its rows, whichever engine they are from. */
const RESTORED_ON: Readonly<Record<DatabaseProvider, readonly DatabaseProvider[]>> = {
  sqlite: ['sqlite'],
  postgresql: ['sqlite', 'postgresql'],
}

for (const provider of providers)
  for (const source of RESTORED_ON[provider])
    describe(`a backup made on ${source}, into an empty home on ${provider}`, () => {
      for (const version of [FLOOR, HEAD])
        test(`version ${version} of the schema is restored and ends at the schema of this release`, async () => {
          const { archive } = await backupOf(`${version} on ${source}`, (folder) =>
            backupAtVersion(folder, version, source),
          )
          const { home, database } = await emptyHome(provider)
          expect(await restore(archive, '--yes')).toStartWith('restore complete:')
          await expectRestored(home, database)
        })

      test(`version ${FLOOR} of the schema is restored at the next start, too`, async () => {
        const { archive } = await backupOf(`${FLOOR} on ${source}`, (folder) =>
          backupAtVersion(folder, FLOOR, source),
        )
        const { home, database } = await emptyHome(provider)
        expect(await restore(archive, '--stage')).toContain('STAGED as restore operation')
        expect(await applyDueRestoreForTest(installation(home))).toBe('applied')
        await expectRestored(home, database)
      })
    })

for (const provider of providers) {
  // An earlier release said yes to it. Everything it unpacked is checked once more, and nothing of the backup gets in.
  test(`on ${provider}, an older backup that waits for the next start is refused then, and can be called off`, async () => {
    const { archive } = await backupOf(
      `version ${FLOOR - 1} of the schema on ${provider}`,
      (folder) => backupAtVersion(folder, FLOOR - 1, provider),
    )
    const { home, database } = await emptyHome(provider)
    await stageRestoreForTest(archive, {
      ...installation(home),
      schemaHistory: withoutFloor(persistenceSchemaBinding.history),
    })
    const before = await installationState(home, database)
    const sentence = backupBelowFloor(UPGRADE_FLOOR, 'numbered')
    // A file database is still as it was, so the daemon starts with it; a server says it at once.
    if (provider === 'sqlite')
      expect(await applyDueRestoreForTest(installation(home))).toBe('deferred')
    else
      expect(await refusalOf(() => applyDueRestoreForTest(installation(home)))).toStartWith(
        `${sentence}\n`,
      )
    expect(await restore('status')).toContain(sentence)
    const changed = installationChanges(before, await installationState(home, database))
    expect(changed.filter((name) => !name.startsWith('restore-operations/'))).toEqual([])

    await restore('cancel')
    expect(await applyDueRestoreForTest(installation(home))).toBe('none')
  })

  // "Unknown" and "older" are two things: nobody may be sent to v0.20.1 with it.
  test(`on ${provider}, a backup of a later release is not called an older one`, async () => {
    const backup = await backupOf('a later release', backupOfALaterRelease)
    const { home, database } = await emptyHome(provider)
    const before = await installationState(home, database)
    for (const [way, ask] of Object.entries(ways(home, backup))) {
      const said = await ask()
      expect(said, way).toMatch(/refused: |does not match this binary/)
      expect(said, way).not.toContain(UPGRADE_FLOOR.through)
    }
    expect(await refusalOf(() => restore(backup.archive, '--yes'))).toStartWith(
      'restore refused: backup is NEWER than this binary',
    )
    expect(installationChanges(before, await installationState(home, database))).toEqual([])
  })

  // The converter is for older ones. It used to plan an operation for this one, which only `discard` got rid of.
  test(`on ${provider}, \`db migration restore-backup\` names the command for a backup that needs no conversion`, async () => {
    const backup = await backupOf(`${FLOOR} on ${provider}`, (folder) =>
      backupAtVersion(folder, FLOOR, provider),
    )
    const { home, database } = await emptyHome(provider)
    const before = await installationState(home, database)
    for (const path of [backup.archive, backup.folder])
      expect(await refusedDb('migration', 'restore-backup', path)).toBe(
        backupNotToConvert(UPGRADE_FLOOR),
      )
    expect(installationChanges(before, await installationState(home, database))).toEqual([])
  })

  // What a backup needs is made when one is made. Looking at a restore or planning one used to leave a new key, and on
  // SQLite a new database, in a folder that had none.
  test(`on ${provider}, neither the plan of a restore nor a look at the last one writes anything into the home`, async () => {
    const { archive } = await backupOf(`${FLOOR} on ${provider}`, (folder) =>
      backupAtVersion(folder, FLOOR, provider),
    )
    const { home, database } = await emptyHome(provider)
    const before = await installationState(home, database)
    for (const argv of [[archive], [archive, '--dry-run'], ['status'], ['cancel']])
      await restore(...argv)
    expect(installationChanges(before, await installationState(home, database))).toEqual([])
  })
}
