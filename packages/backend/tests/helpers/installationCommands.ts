// RFC-749: every command that uses an installation, asked in the process of the test with the functions `main.ts` calls. They
// work in the home that `AGENT_WORKFLOW_HOME` names when they are asked. `rfc749-refused-installations`,
// `rfc749-unfinished-switches` and `rfc749-lost-pointer` put one home after the other in front of them.
import { expect } from 'bun:test'
import {
  composeBackupCommandOperations,
  composePackageCommandBootstrap,
  composeUserCommandBootstrap,
  readLegacyAssetMigrationReport,
} from '@/bootstrap/commandBootstraps'
import { compactDatabase } from '@/bootstrap/databaseCompaction'
import { createLocalDoctorDiagnosticsFactory } from '@/bootstrap/doctorDiagnostics'
import { installedConfiguration } from '@/bootstrap/installedDatabase'
import { migrateCommand } from '@/bootstrap/migrate'
import { persistenceHead } from '@/bootstrap/persistenceHead'
import { getLogicalSchemaContract, persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import { composeRestoreDrivers } from '@/bootstrap/restoreDrivers'
import { dbCompactCommand } from '@/cli/dbCompact'
import { composeLocalDaemonDatabaseInstallation } from '@/modules/system-operations/composition/daemonDatabaseInstallation'
import type { AutoUpgradeConclusion } from '@/modules/system-operations/public/types'
import { Paths } from '@/platform/configuration/installationPaths'
import { db, refusalOf, refusedDb, restore } from './commandLine'
import { installedNow } from './earlierInstallations'
import { installationChanges, installationState, type ServerDatabase } from './installationState'

/** `start`, up to the point where the daemon opens its database. */
export const start = (): Promise<void> =>
  composeLocalDaemonDatabaseInstallation({
    appHome: Paths.root,
    async runAutoUpgrade() {
      throw new Error('an upgrade was started')
    },
    restore: composeRestoreDrivers(),
  }).admit({
    config: installedConfiguration(),
    configuration: { read: installedConfiguration },
    contract: getLogicalSchemaContract(),
    schemaHistory: persistenceSchemaBinding.history,
  })

/** What `doctor` refuses the installation with: one line in red and no other check. Null when it does not. */
export async function refusedByDoctor(): Promise<string | null> {
  // The part that looks at the installation. The rest looks at this computer.
  const checks = await createLocalDoctorDiagnosticsFactory(getLogicalSchemaContract())
    .create({})
    .database()
  const [only] = checks
  return checks.length === 1 && only?.name === 'database provider' && !only.ok ? only.message : null
}

/** `db migration auto` prints its conclusion: a script reads the code in it, a person the guidance. */
async function concluded(line: string) {
  const { said, exitCode } = await db(...line.split(' '))
  return { line, exitCode, conclusion: JSON.parse(said) as AutoUpgradeConclusion }
}

async function refusedUpgrade(line: string): Promise<string> {
  const { conclusion, ...answer } = await concluded(line)
  const { guidance, ...rest } = conclusion
  expect({ ...answer, conclusion: rest }).toEqual({
    line,
    exitCode: 3,
    conclusion: {
      mode: 'auto',
      outcome: 'refused',
      exitCode: 3,
      operationId: null,
      code: 'source-version-unsupported',
    },
  })
  return guidance.join('\n')
}

export type Commands = Readonly<Record<string, () => Promise<string>>>

export const lines = (
  these: readonly string[],
  ask: (line: string) => Promise<string> = (line) => refusedDb(...line.split(' ')),
): Commands => Object.fromEntries(these.map((line) => [`db ${line}`, () => ask(line)]))

const UPGRADES = ['migration auto', 'migration auto --retry'] as const
const SWITCH = 'dbm_e2_of_another_version'
const OLDER_MOVE = 'dbm_of_another_version'

/** What goes on with an operation that has not switched yet. */
export const goingOnWith = (operationId: string): Commands =>
  lines([
    `migration acknowledge ${operationId} --item any --reason known`,
    `migration withdraw-acknowledgement ${operationId} --all`,
    `migration run ${operationId}`,
    `migration run ${operationId} --new-run`,
  ])

/** What would convert the database, or go on with an upgrade that never ended. */
export const CONVERTING: Commands = {
  start: () => refusalOf(start),
  migrate: () => refusalOf(migrateCommand),
  // It judges as `start` would: what it calls good has to start.
  doctor: async () => (await refusedByDoctor()) ?? 'not refused',
  ...lines(UPGRADES, refusedUpgrade),
  ...lines(['migration plan']),
  ...goingOnWith(SWITCH),
}

/** What uses the installation as it is. */
export const USING: Commands = {
  'user, auth': () => refusalOf(composeUserCommandBootstrap),
  package: () => refusalOf(composePackageCommandBootstrap),
  backup: () => refusalOf(composeBackupCommandOperations),
  'migration-report': () => refusalOf(readLegacyAssetMigrationReport),
  'db compact': () => refusalOf(() => dbCompactCommand(compactDatabase)),
  ...lines([
    'status',
    'rebuild-code-history-index',
    'preflight --to postgresql --url-env AW_PG_URL',
    'migrate --to postgresql --url-env AW_PG_URL --auto',
    // Before it looks for texts to replace.
    'migrate --to postgresql --url-env AW_PG_URL --auto --replace-nul',
    `legacy inspect ${OLDER_MOVE} any`,
    `migration status ${OLDER_MOVE}`,
    `migration finalize ${OLDER_MOVE}`,
    `migration resume ${OLDER_MOVE}`,
  ]),
}

export const EVERY: Commands = { ...CONVERTING, ...USING }

/** What accepts a switch or undoes it, once it was made. */
export const endingSwitch = (operationId: string): Commands =>
  lines([
    `migration verify ${operationId}`,
    `migration complete ${operationId}`,
    `migration rollback ${operationId}`,
    `migration discard ${operationId} --confirm`,
  ])

/** What still looks at a switch another release made, unless nothing names the database any more. */
export const lookingAt = (operationId: string): Commands => ({
  ...lines([
    'migration status',
    `migration status ${operationId}`,
    `migration trace ${operationId} --task any`,
    `migration receipt ${operationId} plan`,
  ]),
  ...endingSwitch(operationId),
})

/** These would look at the restores of an installation; `restore <backup>` judges the backup first, then the same way. */
export const RESTORING: Commands = {
  'restore status': () => refusalOf(() => restore('status')),
  'restore cancel': () => refusalOf(() => restore('cancel')),
}

export async function expectRefused(
  home: string,
  database: ServerDatabase,
  sentence: string,
  commands: Commands = EVERY,
): Promise<void> {
  const before = await installationState(home, database)
  const answers: Record<string, string> = {}
  for (const [command, ask] of Object.entries(commands)) answers[command] = await ask()
  expect(answers).toEqual(
    Object.fromEntries(Object.keys(commands).map((command) => [command, sentence])),
  )
  expect(installationChanges(before, await installationState(home, database))).toEqual([])
}

interface Content {
  readonly groups?: readonly string[]
  readonly workflows?: readonly string[]
}

/** `start` goes on, and the first command that opens the database brings it to the schema of this release. */
export async function expectTaken(
  home: string,
  database: ServerDatabase,
  content: Content,
): Promise<void> {
  await start()
  expect(await refusedByDoctor()).toBeNull()
  const users = await composeUserCommandBootstrap()
  await users.shutdown()
  expect(await installedNow(home, database)).toMatchObject({
    version: persistenceHead().contract.version,
    ...content,
  })
}

/** The same through every command that would go on with a switch: they find nothing to do, and its record stays as it was. */
export async function expectInUse(
  home: string,
  database: ServerDatabase,
  content: Content,
): Promise<void> {
  const before = await installationState(home, database)
  await expectTaken(home, database, content)
  await migrateCommand()
  for (const line of UPGRADES)
    expect(await concluded(line)).toMatchObject({ exitCode: 0, conclusion: { outcome: 'noop' } })
  await start()
  const changed = installationChanges(before, await installationState(home, database))
  expect(
    changed.filter((name) => /^database-(?:generation\.json$|migrations\/)/.test(name)),
  ).toEqual([])
}
