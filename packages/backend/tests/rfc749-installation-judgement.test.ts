// RFC-749: what this release says to an installation it does not bring up to date, and the judgement behind it. The sentences
// stand here word for word: a person whose service does not start has nothing else to read. The judgement is asked with the
// journal, the receipt and the pointer that the real switch wrote (`rfc395V3SwitchFixture`) and with a pointer of v0.19.2.
// Homes on a disk and the commands themselves: `rfc749-refused-installations.test.ts`, `rfc749-unfinished-switches.test.ts` and
// `rfc749-lost-pointer.test.ts`; backups: `rfc749-older-backups.test.ts`.
// After the second gate reader three things are judged another way: what another release left open concerns only the database it
// was about, and only while that release can open it (it used to be accepted, undone or gone on with at any version, which could
// not work); a lost pointer file is told to SQLite, too; and `plan` and `restore-backup` have nothing left to do at any time.
// After their second look: a database file with nothing in it is no older installation and is told what it is; a restore another
// release only planned is named first, before the words about its backup; and where no command ends a switch, `status` offers
// none and `trace` says the same as the others.
import { afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  admitLocalEpochInstallation,
  type EpochBootConfiguration,
} from '@/modules/system-operations/application/epochBootAdmission'
import {
  refuseConversion,
  refuseOlderMove,
  type ConversionRefusal,
} from '@/modules/system-operations/application/epochSwitch/refusal'
import type { EpochSwitchApplicationWithWithdrawal } from '@/modules/system-operations/application/epochSwitch/session'
import { recordedEpochSwitchStatus } from '@/modules/system-operations/application/epochSwitch/status'
import {
  foldAutoUpgradeSession,
  type AutoUpgradeRecord,
} from '@/modules/system-operations/domain/epochSwitch/autoUpgrade'
import type { EpochSwitchJournal } from '@/modules/system-operations/domain/epochSwitch/model'
import {
  switchInTheWay,
  switchStanding,
  type SwitchStanding,
} from '@/modules/system-operations/domain/epochSwitch/switchStanding'
import {
  backupBelowFloor,
  backupLeftToConvert,
  backupNotToConvert,
  backupStillToConvert,
  databaseFileEmpty,
  databasePointerLost,
  hostedBackupBelowFloor,
  hostedDatabaseBelowFloor,
  installationBelowFloor,
  installationRefusal,
  lostPointerRefusal,
  nothingToPlan,
  rollbackLeftUnfinished,
  switchOutgrown,
  switchReplaced,
  UPGRADE_FLOOR,
  upgradeLeftUnfinished,
  type UpgradeFacts,
  type UpgradeFloor,
} from '@/modules/system-operations/domain/epochSwitch/upgradeFloor'
import { readSelectedPointer } from '@/modules/system-operations/infrastructure/epochSwitch/selectedPointer'
import { DATABASE_PROVIDERS, type DatabaseProvider } from '@/platform/persistence/databaseProviders'
import {
  parseGenerationPointerV2,
  type GenerationPointerV2,
} from '@/platform/persistence/generationPointerDocument'
import { writeGenerationPointerV2 } from '@/platform/persistence/generationPointerV2'
import { parseDatabaseGenerationText } from '@/platform/persistence/generationValidation'
import { INSTALLED_POINTER } from './helpers/installedPointer'
import { fixtureDigest, plannedFixture, plannedRestore } from './helpers/rfc395V3SwitchFixture'
import { runTestCommand } from './helpers/testCommand'
import { takeUpgradeFloorAway } from './helpers/upgradeFloor'

setDefaultTimeout(30_000)

const HOME = '/srv/aw'
const SESSION = 'dbm_e2_begun_by_v0201'

const BELOW =
  'This installation has the database format of a version before v0.20.0, and this version upgrades installations from v0.20.0 on. The database and its content were not changed. Install v0.20.1 and run `agent-workflow start` once until it serves requests (if it does not, do what it says), stop it, then start this version again. See docs/release-upgrade-rollback.md.'
const RESTORE_WAITING =
  'A restore is still waiting here. Start the version you used before once more; it applies the restore.'
const NOT_RESTORED =
  'This backup has the database format of a version before v0.20.0, and this version restores backups made by v0.20.0 or later. Nothing was restored.'
const OLD_SQLITE_BACKUP = `${NOT_RESTORED} Unpack it into an empty folder, copy secret.key and runs/ there from the folder it was made in, start v0.20.1 once on that folder, then start this version. See docs/release-upgrade-rollback.md.`
const LOST: Readonly<Record<DatabaseProvider, string>> = {
  sqlite:
    'This installation uses SQLite, but /srv/aw/database-generation.json, which names its database file, is missing. Nothing was changed. Copy that file and the folder database-migrations/ from the folder this installation used before. If they are lost, restore a backup.',
  postgresql:
    'This installation uses PostgreSQL, but /srv/aw/database-generation.json, which names its database, is missing. Nothing was changed. Copy that file and the folder database-migrations/ from the folder this installation used before. If they are lost, point the settings at an empty database and restore a backup.',
}
const EMPTY_FILE = '/srv/aw/databases/dbg_in_use/db.sqlite'
const EMPTY =
  'The database file of this installation, /srv/aw/databases/dbg_in_use/db.sqlite, is empty. Nothing was changed. If the installation was copied here from another folder, copy it again. Otherwise restore a backup: agent-workflow restore <backup> --yes'
/** The installation is fine, and that is said before anything about the backup. */
const restoreLeft = (operationId: string) =>
  `Another version began to restore a backup here and did not finish (operation ${operationId}). The installation itself is fine. ${OLD_SQLITE_BACKUP} To end operation ${operationId}: agent-workflow db migration discard ${operationId} --confirm`
const unfinished = (operationId: string) =>
  `Another version began to upgrade this installation and did not finish (operation ${operationId}). This version cannot finish it. The database and its content were not changed. Start v0.20.1: it finishes the upgrade or says what it needs. Then start this version.`

test('every sentence a person gets says what is wrong, that nothing changed, and which step is next', () => {
  expect(installationBelowFloor(UPGRADE_FLOOR, { restorePending: false })).toBe(BELOW)
  // The release named in the sentence would set the restore aside, so the step before it comes first.
  expect(installationBelowFloor(UPGRADE_FLOOR, { restorePending: true })).toBe(
    `${RESTORE_WAITING} ${BELOW}`,
  )
  expect(upgradeLeftUnfinished(UPGRADE_FLOOR, SESSION)).toBe(unfinished(SESSION))
  for (const provider of DATABASE_PROVIDERS)
    expect(databasePointerLost(HOME, provider)).toBe(LOST[provider])
  expect(databaseFileEmpty(EMPTY_FILE)).toBe(EMPTY)
  expect(hostedDatabaseBelowFloor(UPGRADE_FLOOR)).toBe(
    'This database has the format of a release before v0.20.0. It was not changed. Deploy the release built from v0.20.1, complete its database job and let it serve once, then deploy this release.',
  )

  // Three kinds of older backups, three ways that work: v0.19.2 itself cannot restore its PostgreSQL backup into an empty
  // folder, so that one goes through the converter of the release in between.
  expect(backupBelowFloor(UPGRADE_FLOOR, 'old-sqlite')).toBe(OLD_SQLITE_BACKUP)
  expect(backupBelowFloor(UPGRADE_FLOOR, 'old-postgresql')).toBe(
    `${NOT_RESTORED} Restore it with v0.20.1 into an empty folder, using \`agent-workflow db migration restore-backup\` and two empty databases. The steps are in docs/release-upgrade-rollback.md.`,
  )
  expect(backupBelowFloor(UPGRADE_FLOOR, 'numbered')).toBe(
    `${NOT_RESTORED} Restore it with v0.20.1 into an empty folder, copy secret.key and runs/ there from the folder it was made in, start v0.20.1 once there, then start this version. See docs/release-upgrade-rollback.md.`,
  )
  expect(hostedBackupBelowFloor(UPGRADE_FLOOR)).toBe(
    `${NOT_RESTORED} Restore it with the release built from v0.20.1, complete its database job and let it serve once, then deploy this release.`,
  )
  expect(backupLeftToConvert(UPGRADE_FLOOR, 'dbm_e2_planned', 'old-sqlite')).toBe(
    restoreLeft('dbm_e2_planned'),
  )

  // Where nothing is too old, and a command has nothing left to do.
  expect(nothingToPlan(UPGRADE_FLOOR)).toBe(
    'Nothing was planned: there is no database of a version before v0.20.0 here, so there is nothing to convert.',
  )
  expect(backupNotToConvert(UPGRADE_FLOOR)).toBe(
    'This backup was made by v0.20.0 or later, so there is nothing to convert. Nothing was restored. Use: agent-workflow restore <backup>',
  )
  expect(switchOutgrown('dbm_e2_made', { undo: true })).toBe(
    'Nothing has to be done: this installation is in use, and operation dbm_e2_made can no longer be verified or completed.',
  )
  expect(switchOutgrown('dbm_e2_made', { undo: false })).toBe(
    'Nothing has to be done: this installation is in use, and operation dbm_e2_made can no longer be verified, completed, rolled back or discarded.',
  )
  expect(switchReplaced('dbm_e2_made')).toBe(
    'Nothing has to be done: this installation uses another database by now, and operation dbm_e2_made can no longer be verified, completed, rolled back or discarded.',
  )
  expect(rollbackLeftUnfinished('dbm_e2_made')).toBe(
    'The rollback of operation dbm_e2_made did not finish, and this installation cannot be used before it has. Run it again: agent-workflow db migration rollback dbm_e2_made',
  )
})

/** One switch of the real use case: its journal after each step, and the pointer it wrote. */
interface RecordedSwitch {
  readonly planned: EpochSwitchJournal
  readonly activated: EpochSwitchJournal
  readonly verified: EpochSwitchJournal
  readonly completed: EpochSwitchJournal
  readonly pointer: GenerationPointerV2
  /** The restore of an older backup, planned beside the installation this switch had made, and nothing more. */
  readonly restore: EpochSwitchJournal
}

let recorded: RecordedSwitch
/** The same switch in another home, undone. */
let rolledBack: EpochSwitchJournal
beforeAll(async () => {
  const [kept, undone] = [await plannedFixture(), await plannedFixture()]
  try {
    const { operationId } = kept
    const planned = (await kept.deps.journal.read(operationId))!
    const { journal: activated } = await kept.app.run({
      operationId,
      approve: kept.plan.plan.approvalDigest,
    })
    const bytes = readFileSync(kept.pointerPath)
    recorded = {
      planned,
      activated,
      verified: (await kept.app.verify({ operationId })).journal,
      completed: (await kept.app.complete({ operationId })).journal,
      pointer: parseGenerationPointerV2(bytes.toString('utf8')),
      restore: plannedRestore(planned, bytes),
    }
    await undone.app.run({ operationId, approve: undone.plan.plan.approvalDigest })
    rolledBack = (await undone.app.rollback({ operationId })).journal
  } finally {
    kept.close()
    undone.close()
  }
})

/** The automatic upgrade of another release, as its records on the disk read. */
const sessionOf = (operationId: string, ...kinds: AutoUpgradeRecord['kind'][]) =>
  foldAutoUpgradeSession(
    (['intent', ...kinds] as const).map((kind, index) => ({
      version: 1,
      operationId,
      sequence: index + 1,
      kind,
      at: index,
      data:
        kind === 'intent'
          ? { sessionSequence: 1, provider: 'sqlite', candidateBuild: 'v0.20.1', trigger: 'epoch1' }
          : {},
    })),
  )
const session = (...kinds: AutoUpgradeRecord['kind'][]) => sessionOf(SESSION, ...kinds)

const OLD_POINTER = parseDatabaseGenerationText(
  readFileSync(
    join(
      import.meta.dir,
      'fixtures/release-upgrade/rfc349-finalize/v0.19.2/before/home/database-generation.json',
    ),
    'utf8',
  ),
  'the pointer of v0.19.2',
)

const nothing: UpgradeFacts = {
  autoUpgradeSessions: [],
  pointer: null,
  provider: 'sqlite',
  sourceExists: false,
  operation: null,
  rfc349Operation: null,
  activationReceiptDigest: null,
  targetState: null,
  rollbackIncomplete: false,
  schemaVersion: null,
  emptyDatabaseFile: null,
  unnamedDatabase: null,
  rollbackBegun: false,
  openRestore: null,
  restorePending: false,
}

/** What v0.19.2 leaves: a SQLite installation has no pointer, a PostgreSQL one has a pointer of the previous format. */
const PREVIOUS_FORMAT: Record<DatabaseProvider, Partial<UpgradeFacts>> = {
  sqlite: { sourceExists: true },
  postgresql: { provider: 'postgresql', pointer: OLD_POINTER },
}

const onProvider = (pointer: GenerationPointerV2, provider: DatabaseProvider) => ({
  ...pointer,
  payload: {
    ...pointer.payload,
    provider,
    database:
      provider === 'sqlite'
        ? { kind: 'sqlite-file' as const, relativePath: 'db.sqlite' }
        : { kind: 'postgresql-target' as const, profileRef: 'env:AW_DATABASE_URL' },
  },
})

/** An installation of this format at a version of the schema. */
const atVersion = (
  provider: DatabaseProvider,
  schemaVersion: number | null,
): Partial<UpgradeFacts> => ({
  provider,
  pointer: onProvider({ payload: INSTALLED_POINTER, digest: fixtureDigest }, provider),
  sourceExists: provider === 'sqlite',
  schemaVersion,
})

/** The same, converted by the recorded switch; without another word nobody has checked it. */
const convertedAt = (
  provider: DatabaseProvider,
  schemaVersion: number | null,
  operation = recorded.activated,
): Partial<UpgradeFacts> => ({
  ...atVersion(provider, schemaVersion),
  pointer: onProvider(recorded.pointer, provider),
  operation,
  activationReceiptDigest: recorded.activated.payload.activation!.receiptDigest,
})
/** The records of the automatic upgrade that made that switch. */
const itsSession = (...kinds: AutoUpgradeRecord['kind'][]) =>
  sessionOf(recorded.planned.payload.operationId, ...kinds)

const said = (facts: Partial<UpgradeFacts>, endsUpgrades: boolean, floor = UPGRADE_FLOOR) =>
  installationRefusal(floor, { home: HOME, facts: { ...nothing, ...facts }, endsUpgrades })

interface Judged {
  readonly state: string
  facts(provider: DatabaseProvider): Partial<UpgradeFacts>
  /**
   * With the automatic upgrade on, and to whoever plans or runs a switch; then with it off, to a command that uses the
   * installation.
   */
  readonly refusals: readonly [on: () => string | null, off: () => string | null]
}

const both = (sentence: string | null): Judged['refusals'] => [() => sentence, () => sentence]
const operation = () => unfinished(recorded.planned.payload.operationId)
const halfRolledBack = () => rollbackLeftUnfinished(recorded.planned.payload.operationId)

const JUDGED: readonly Judged[] = [
  { state: 'no installation yet', facts: (provider) => ({ provider }), refusals: both(null) },
  {
    state: 'the previous format',
    facts: (provider) => PREVIOUS_FORMAT[provider],
    refusals: both(BELOW),
  },
  {
    state: 'the previous format, with a provider move that did not finish',
    facts: (provider) => ({ ...PREVIOUS_FORMAT[provider], rfc349Operation: 'dbm_older_move' }),
    refusals: both(BELOW),
  },
  {
    state: 'the previous format, after an automatic upgrade that ended without a new database',
    facts: (provider) => ({
      ...PREVIOUS_FORMAT[provider],
      autoUpgradeSessions: [session('refused', 'failed')],
    }),
    refusals: both(BELOW),
  },
  {
    state: 'the previous format, after a switch that was undone',
    facts: (provider) => ({ ...PREVIOUS_FORMAT[provider], operation: rolledBack }),
    refusals: both(BELOW),
  },
  {
    state: 'the previous format, with a restore an older release staged',
    facts: (provider) => ({ ...PREVIOUS_FORMAT[provider], restorePending: true }),
    refusals: both(`${RESTORE_WAITING} ${BELOW}`),
  },
  {
    state: 'an automatic upgrade that stopped half way',
    facts: (provider) => ({
      ...PREVIOUS_FORMAT[provider],
      autoUpgradeSessions: [session('plan-evaluated', 'approved')],
    }),
    refusals: both(unfinished(SESSION)),
  },
  {
    state: 'an automatic upgrade whose check of the new database failed',
    facts: (provider) => ({
      ...PREVIOUS_FORMAT[provider],
      autoUpgradeSessions: [session('verify-failed', 'rolled-back', 'failed')],
    }),
    refusals: both(unfinished(SESSION)),
  },
  {
    state: 'an operation somebody planned by hand',
    facts: (provider) => ({ ...PREVIOUS_FORMAT[provider], operation: recorded.planned }),
    refusals: [operation, operation],
  },
  {
    state: 'a switch whose pointer is not the one it wrote',
    facts: (provider) => ({ ...PREVIOUS_FORMAT[provider], operation: recorded.activated }),
    refusals: [operation, operation],
  },
  { state: 'schema version 0', facts: (p) => atVersion(p, 0), refusals: both(BELOW) },
  { state: 'schema version 19', facts: (p) => atVersion(p, 19), refusals: both(BELOW) },
  { state: 'schema version 20', facts: (p) => atVersion(p, 20), refusals: both(null) },
  { state: 'schema version 30', facts: (p) => atVersion(p, 30), refusals: both(null) },
  {
    // A guess would send the owner of a good installation back to an old release.
    state: 'a database that cannot be read',
    facts: (provider) => atVersion(provider, null),
    refusals: both(null),
  },
  {
    state: 'a database that cannot be read, converted by an automatic upgrade that never ended',
    facts: (provider) => ({
      ...convertedAt(provider, null),
      autoUpgradeSessions: [itsSession('approved')],
    }),
    refusals: both(null),
  },
  {
    // v0.20.1 leaves this when it is stopped after the switch. With the automatic upgrade off the installation is in use.
    state: 'version 20, converted by an automatic upgrade that never ended',
    facts: (provider) => ({
      ...convertedAt(provider, 20),
      autoUpgradeSessions: [itsSession('approved')],
    }),
    refusals: [operation, () => null],
  },
  {
    state: 'version 20, converted by an operation nobody accepted yet',
    facts: (provider) => convertedAt(provider, 20),
    refusals: [operation, () => null],
  },
  {
    // Every installation v0.20.1 converted by itself is like this, until somebody completes the operation.
    state: 'version 20, converted by an operation that was checked and never completed',
    facts: (provider) => convertedAt(provider, 20, recorded.verified),
    refusals: both(null),
  },
  {
    // A restore put this database in the place of the converted one.
    state:
      'version 20, beside the records of an upgrade that never ended and was about another database',
    facts: (provider) => ({
      ...atVersion(provider, 20),
      autoUpgradeSessions: [session('approved')],
    }),
    refusals: both(null),
  },
  {
    // The installation itself is fine: what to do with that backup is said, and how to end the operation.
    state: 'version 20, beside the restore of an older backup that was only planned',
    facts: (provider) => ({ ...atVersion(provider, 20), operation: recorded.restore }),
    refusals: [
      () => backupLeftToConvert(UPGRADE_FLOOR, recorded.restore.payload.operationId, 'old-sqlite'),
      () => null,
    ],
  },
  {
    state: 'version 20, with a switch record that does not match the pointer',
    facts: (provider) => ({ ...convertedAt(provider, 20), activationReceiptDigest: fixtureDigest }),
    refusals: [operation, operation],
  },
  {
    state: 'version 20, converted by an automatic upgrade that ended',
    facts: (provider) => ({
      ...convertedAt(provider, 20, recorded.verified),
      autoUpgradeSessions: [itsSession('approved', 'completed')],
    }),
    refusals: both(null),
  },
  {
    state: 'version 20, converted by hand after the check of an automatic upgrade had failed',
    facts: (provider) => ({
      ...convertedAt(provider, 20, recorded.completed),
      autoUpgradeSessions: [session('verify-failed', 'rolled-back', 'failed')],
    }),
    refusals: both(null),
  },
  {
    state: 'version 19, converted by an automatic upgrade that never ended',
    facts: (provider) => ({
      ...convertedAt(provider, 19),
      autoUpgradeSessions: [itsSession('approved')],
    }),
    refusals: [operation, operation],
  },
  {
    // v0.20.1 cannot open such a database any more: naming it would send the owner to a release that does not start.
    state: 'version 21, with an upgrade that never ended',
    facts: (provider) => ({
      ...convertedAt(provider, 21),
      autoUpgradeSessions: [itsSession('approved')],
    }),
    refusals: both(null),
  },
  {
    state: 'version 30, with an operation nobody accepted',
    facts: (provider) => convertedAt(provider, 30),
    refusals: both(null),
  },
  {
    // The one thing that was begun here by a release that can end it: this one.
    state: 'version 30, taken out of use by a rollback that stopped half way',
    facts: (provider) => ({
      ...convertedAt(provider, 30),
      targetState: 'retired',
      rollbackIncomplete: true,
      rollbackBegun: true,
    }),
    refusals: [halfRolledBack, halfRolledBack],
  },
  {
    // v0.20.1 cannot open the database of the switch any more, so it could not end that either.
    state: 'the previous format, in use again by a rollback that stopped before its last record',
    facts: (provider) => ({
      ...PREVIOUS_FORMAT[provider],
      operation: recorded.activated,
      rollbackBegun: true,
    }),
    refusals: [halfRolledBack, halfRolledBack],
  },
  {
    state: 'version 20, taken out of use by a rollback of the release that made the switch',
    facts: (provider) => ({
      ...convertedAt(provider, 20),
      targetState: 'retired',
      rollbackIncomplete: true,
      rollbackBegun: true,
    }),
    refusals: [operation, operation],
  },
  {
    state: 'version 30, with a switch record that does not match the pointer',
    facts: (provider) => ({ ...convertedAt(provider, 30), activationReceiptDigest: fixtureDigest }),
    refusals: both(null),
  },
]

describe.each([...DATABASE_PROVIDERS])('an installation on %s', (provider) => {
  test.each(JUDGED.map((judged) => [judged.state, judged] as const))(
    '%s gets the sentence that fits it, or none',
    (_state, { facts, refusals: [on, off] }) => {
      expect(said(facts(provider), true)).toBe(on())
      expect(said(facts(provider), false)).toBe(off())
    },
  )

  test('a restore that was begun goes before any refusal, and is no reason for one', () => {
    const openRestore = 'restore operation dbr_1 is open; resume it'
    for (const endsUpgrades of [true, false]) {
      expect(said({ ...PREVIOUS_FORMAT[provider], openRestore }, endsUpgrades)).toBe(openRestore)
      expect(said({ ...atVersion(provider, 19), openRestore }, endsUpgrades)).toBe(openRestore)
      expect(said({ ...atVersion(provider, 30), openRestore }, endsUpgrades)).toBeNull()
    }
  })

  test('the line is one value: another floor moves the judgement and the words with it', () => {
    const later: UpgradeFloor = { release: 'v0.21.0', schemaVersion: 30, through: 'v0.20.9' }
    expect(said(atVersion(provider, 30), true, later)).toBeNull()
    const refused = said(atVersion(provider, 20), true, later)
    expect(refused).toContain('a version before v0.21.0,')
    expect(refused).toContain('upgrades installations from v0.21.0 on')
    expect(refused).toContain('Install v0.20.9 and run')
    expect(refused).not.toMatch(/v0\.20\.[01]\b/)
  })
})

describe('an installation whose pointer file is gone', () => {
  // On a server any content found without the file was named by it once. In a home the reading of its files tells.
  const lost: Readonly<Record<DatabaseProvider, readonly Partial<UpgradeFacts>[]>> = {
    sqlite: [
      { unnamedDatabase: 'sqlite' },
      // The database from before a conversion, which is kept beside the new one.
      { unnamedDatabase: 'sqlite', sourceExists: true },
      { unnamedDatabase: 'sqlite', provider: 'postgresql' },
    ],
    postgresql: [
      { provider: 'postgresql', sourceExists: true },
      { unnamedDatabase: 'postgresql', provider: 'postgresql' },
      // A move to a server was completed, and the settings still name the file from before.
      { unnamedDatabase: 'postgresql', provider: 'sqlite' },
    ],
  }

  test.each([...DATABASE_PROVIDERS])(
    'on %s it is told to copy the file back, whatever else lies there, and never to install or empty anything',
    (provider) => {
      for (const facts of lost[provider])
        for (const beside of [
          {},
          { autoUpgradeSessions: [session('approved')] },
          { operation: recorded.planned },
          { operation: recorded.activated },
          { operation: recorded.verified },
          { rfc349Operation: 'dbm_older_move' },
          { restorePending: true },
        ])
          for (const endsUpgrades of [true, false])
            expect(said({ ...facts, ...beside }, endsUpgrades)).toBe(LOST[provider])
    },
  )

  test('only a lost pointer stops the commands that look at a switch', () => {
    const looked = (facts: Partial<UpgradeFacts>) =>
      lostPointerRefusal({ home: HOME, facts: { ...nothing, ...facts } })
    for (const provider of DATABASE_PROVIDERS)
      for (const facts of lost[provider]) {
        expect(looked(facts)).toBe(LOST[provider])
        expect(looked({ ...facts, openRestore: 'a restore is open' })).toBe('a restore is open')
      }
    // An empty database is where an installation begins.
    expect(looked({ provider: 'postgresql' })).toBeNull()
    expect(looked(PREVIOUS_FORMAT.sqlite)).toBeNull()
    expect(looked(PREVIOUS_FORMAT.postgresql)).toBeNull()
    for (const provider of DATABASE_PROVIDERS)
      for (const version of [0, 19, 20, 30]) expect(looked(atVersion(provider, version))).toBeNull()
  })
})

// What made it is of no interest any more: no release can check, undo or bring up to date what is gone.
test('an installation whose database file holds nothing is told so, whatever is recorded beside it', () => {
  const empty = (facts: Partial<UpgradeFacts>) => ({ ...facts, emptyDatabaseFile: EMPTY_FILE })
  for (const facts of [
    atVersion('sqlite', null),
    { ...atVersion('sqlite', null), operation: recorded.restore },
    convertedAt('sqlite', null),
    convertedAt('sqlite', null, recorded.verified),
    convertedAt('sqlite', null, recorded.completed),
    { ...convertedAt('sqlite', null), autoUpgradeSessions: [itsSession('approved')] },
    { ...convertedAt('sqlite', null), rollbackIncomplete: true, rollbackBegun: true },
  ])
    for (const endsUpgrades of [true, false]) {
      expect(said(empty(facts), endsUpgrades)).toBe(EMPTY)
      expect(said({ ...empty(facts), openRestore: 'a restore is open' }, endsUpgrades)).toBe(
        'a restore is open',
      )
    }
})

describe('a switch of another release, seen from the database in use', () => {
  const another = { payload: INSTALLED_POINTER, digest: fixtureDigest }
  const stands = (
    operation: EpochSwitchJournal,
    pointer: UpgradeFacts['pointer'],
    schemaVersion: number | null,
    { checked = false, rollbackBegun = false } = {},
  ) =>
    switchStanding({
      operation: operation.payload,
      pointer,
      schemaVersion,
      floorVersion: UPGRADE_FLOOR.schemaVersion,
      checked,
      rollbackBegun,
    })

  test('it can be ended as long as the release that made it can open the database, and past that it is over', () => {
    const { planned, activated, verified, completed, pointer, restore } = recorded
    const checked = { checked: true }
    const half = { rollbackBegun: true }
    const found: Record<string, SwitchStanding> = {
      'still to be made': stands(planned, null, null),
      'still to be made, beside a pointer of the previous format': stands(
        planned,
        OLD_POINTER,
        null,
      ),
      'the restore of a backup, still to be made': stands(restore, pointer, 30),
      'made, at the last version that release opens': stands(activated, pointer, 20),
      'made, one version later': stands(activated, pointer, 21),
      // It was stopped between writing down that the check had passed and its last record: this release can go on.
      'made and checked, one version later': stands(activated, pointer, 21, checked),
      'made, with a database nobody can read': stands(activated, pointer, null),
      'accepted, whatever the version': stands(verified, pointer, 30, checked),
      'made, with another database in its place': stands(activated, another, 20),
      'accepted, with another database in its place': stands(verified, another, 30, checked),
      'still to be made, with another database in its place': stands(restore, another, 30),
      'over, with another database in its place': stands(completed, another, 30, checked),
      'half undone, one version later': stands(activated, pointer, 21, half),
      'half undone, with the database from before in use again': stands(
        activated,
        null,
        null,
        half,
      ),
      'half undone, at the last version that release opens': stands(activated, pointer, 20, half),
      undone: stands(rolledBack, null, null, half),
    }
    expect(found).toEqual({
      'still to be made': 'ahead',
      'still to be made, beside a pointer of the previous format': 'ahead',
      'the restore of a backup, still to be made': 'ahead',
      'made, at the last version that release opens': 'unchecked',
      'made, one version later': 'outgrown',
      'made and checked, one version later': 'as-recorded',
      'made, with a database nobody can read': 'as-recorded',
      'accepted, whatever the version': 'as-recorded',
      'made, with another database in its place': 'replaced',
      'accepted, with another database in its place': 'replaced',
      'still to be made, with another database in its place': 'replaced',
      'over, with another database in its place': 'replaced',
      'half undone, one version later': 'half-undone',
      'half undone, with the database from before in use again': 'half-undone',
      'half undone, at the last version that release opens': 'unchecked',
      undone: 'as-recorded',
    })
  })

  test('a restore or a move waits for one that is open and about this database, and for no other', () => {
    const { planned, activated, verified, completed, pointer, restore } = recorded
    const inTheWay = (operation: EpochSwitchJournal, selected: UpgradeFacts['pointer']) =>
      switchInTheWay(operation.payload, selected)
    for (const operation of [activated, verified, restore])
      expect(inTheWay(operation, pointer)).toBe(true)
    for (const operation of [activated, verified, restore, completed])
      expect(inTheWay(operation, another)).toBe(false)
    expect(inTheWay(completed, pointer)).toBe(false)
    // No file names a database. It was so when this one was planned; the others know of a file that is lost.
    expect(inTheWay(planned, null)).toBe(true)
    for (const operation of [activated, verified, restore, completed, rolledBack])
      expect(inTheWay(operation, null)).toBe(false)
  })
})

/** Every command of `db migration …`, by what it does with an operation. */
const commands = (application: EpochSwitchApplicationWithWithdrawal, operationId: string) => ({
  converting: {
    plan: () => application.plan({ operationId }),
    'plan, no operation named': () => application.plan({}),
    acknowledge: () =>
      application.acknowledge({ operationId, items: ['item'], reason: 'known', by: 'operator' }),
    'withdraw-acknowledgement': () =>
      application.withdrawAcknowledgements({ operationId, decisions: 'all' }),
    run: () => application.run({ operationId }),
    'run --new-run': () => application.run({ operationId, newRun: true }),
    'restore-backup': () => application.restoreBackup({ artifact: '/backups/older.tar.gz' }),
  },
  looking: {
    status: () => application.status({ operationId }),
    'status, no operation named': () => application.status({}),
    trace: () => application.trace({ operationId, taskId: 'task' }),
    verify: () => application.verify({ operationId }),
    rollback: () => application.rollback({ operationId }),
    complete: () => application.complete({ operationId }),
    discard: () => application.discard({ operationId, confirm: true }),
    receipt: () => application.receipt({ operationId, kind: 'plan' }),
  },
})

describe('db migration', () => {
  let close = () => {}
  afterEach(() => {
    close()
    close = () => {}
  })

  /**
   * The real commands on the recorded operation, as this release puts them behind its refusal. The database of the fixture has
   * no version, so the test says which one it has.
   */
  async function planned(
    refusal: Partial<Pick<ConversionRefusal, 'installation' | 'lostPointer' | 'admitBackup'>> = {},
  ) {
    const f = await plannedFixture()
    close = f.close
    const installed: { schemaVersion: number | null } = { schemaVersion: 20 }
    const application = refuseConversion(f.app, {
      floor: UPGRADE_FLOOR,
      journal: f.deps.journal,
      installation: async () => null,
      lostPointer: async () => null,
      admitBackup: async () => {},
      standing: async ({ payload }) => {
        const written = (name: string) =>
          existsSync(join(f.root, 'database-migrations', payload.operationId, name))
        return switchStanding({
          operation: payload,
          pointer: readSelectedPointer(f.root),
          schemaVersion: installed.schemaVersion,
          floorVersion: UPGRADE_FLOOR.schemaVersion,
          checked: written('switch-receipt.json'),
          rollbackBegun: written('rollback-retired.json'),
        })
      },
      recorded: (operation) => recordedEpochSwitchStatus(f.deps, operation),
      ...refusal,
    })
    return { ...f, installed, application, commands: commands(application, f.operationId) }
  }

  /** The same after `run`: switched, and nobody has checked it. */
  async function switched(refusal: Parameters<typeof planned>[0] = {}) {
    const f = await planned(refusal)
    await f.app.run({ operationId: f.operationId, approve: f.plan.plan.approvalDigest })
    return f
  }

  const guidanceOf = async (view: Promise<object>) => {
    const { guidance } = (await view) as { readonly guidance: readonly string[] }
    return guidance
  }

  test('what would convert says the next step instead, and the operation stays as it was', async () => {
    const f = await planned({ installation: async () => BELOW })
    const before = await f.deps.journal.list()
    for (const [command, run] of Object.entries(f.commands.converting))
      await expect(run(), command).rejects.toMatchObject({
        code: 'source-version-unsupported',
        category: 'validation',
        message: BELOW,
      })
    expect(await f.deps.journal.list()).toEqual(before)
    expect(f.control.installed).toBe(false)
  })

  test('the operation is still shown, and what is taught next is no command that refuses', async () => {
    const f = await planned({
      // Whoever only looks is not told to end an upgrade.
      installation: async ({ endsUpgrades }) => (endsUpgrades ? 'end the upgrade' : BELOW),
    })
    const { operationId } = f
    expect(await guidanceOf(f.app.status({ operationId }))).toContainEqual(
      expect.stringContaining(`db migration run ${operationId}`),
    )
    expect(await guidanceOf(f.application.status({ operationId }))).toEqual([BELOW])
    expect(await f.application.status({})).toEqual(await f.app.status({}))
    expect(JSON.parse((await f.application.receipt({ operationId, kind: 'plan' })).json)).toEqual(
      JSON.parse((await f.app.receipt({ operationId, kind: 'plan' })).json),
    )
    expect(await guidanceOf(f.application.discard({ operationId, confirm: true }))).toEqual([
      'Discarded: nothing was switched.',
      BELOW,
    ])
  })

  test('an installation this release takes has nothing to convert, and nothing is recorded that somebody has to end', async () => {
    const f = await planned()
    const before = await f.deps.journal.list()
    const over = { code: 'v3-nothing-to-do', category: 'operation-conflict' }
    const {
      plan,
      'plan, no operation named': planAnew,
      'restore-backup': restore,
    } = f.commands.converting
    for (const run of [plan, planAnew])
      await expect(run()).rejects.toMatchObject({ ...over, message: nothingToPlan(UPGRADE_FLOOR) })
    await expect(restore()).rejects.toMatchObject({
      ...over,
      message: backupNotToConvert(UPGRADE_FLOOR),
    })
    expect(await f.deps.journal.list()).toEqual(before)
  })

  /** The commands that accept a switch or undo it, and what they say instead. */
  const ending = async (f: Awaited<ReturnType<typeof planned>>, verbs: readonly string[]) => {
    const before = await f.deps.journal.list()
    const said: Record<string, unknown> = {}
    for (const verb of verbs) {
      const run = f.commands.looking[verb as keyof typeof f.commands.looking]
      said[verb] = await run().then(
        () => 'it did its work',
        ({ code, message }: { code: string; message: string }) => ({ code, message }),
      )
    }
    expect(await f.deps.journal.list()).toEqual(before)
    return said
  }
  const all = (verbs: readonly string[], code: string, message: string) =>
    Object.fromEntries(verbs.map((verb) => [verb, { code, message }]))
  const ACCEPT = ['verify', 'complete'] as const
  const END = [...ACCEPT, 'rollback', 'discard'] as const

  test('a switch the other release had checked is completed as ever, at any version', async () => {
    const f = await switched()
    const { operationId } = f
    await f.app.verify({ operationId })
    for (const version of [20, 21]) {
      f.installed.schemaVersion = version
      expect(await f.application.status({ operationId })).toEqual(
        await f.app.status({ operationId }),
      )
      expect((await f.application.verify({ operationId })).phase).toBe('verified')
    }
    expect((await f.application.complete({ operationId })).status).toBe('completed')
    expect(await guidanceOf(f.application.status({ operationId }))).toEqual([
      expect.stringContaining('Completed: epoch 2 is active.'),
    ])
  })

  test('one that nobody checked is left to the release that made it as long as that one can open the database', async () => {
    const f = await switched()
    const { operationId } = f
    const verbs = [...END, 'trace']
    expect(await ending(f, verbs)).toEqual(
      all(verbs, 'source-version-unsupported', unfinished(operationId)),
    )
    // Its record can be read; what it teaches is what this release refuses.
    expect(await guidanceOf(f.app.status({ operationId }))).toContainEqual(
      expect.stringContaining(`db migration verify ${operationId}`),
    )
    expect(await f.application.status({ operationId })).toMatchObject({
      phase: 'activated',
      rollback: { allowed: false, reason: 'source-version-unsupported' },
      guidance: [unfinished(operationId)],
    })
    expect((await f.application.receipt({ operationId, kind: 'activation' })).json).toBeString()
  })

  test('past that version it is in use: nobody is sent to a check that cannot pass, and before the first write it can be undone', async () => {
    const f = await switched({
      installation: async () => (readSelectedPointer(f.root) === null ? BELOW : null),
    })
    const { operationId } = f
    f.installed.schemaVersion = 21
    const undo = switchOutgrown(operationId, { undo: true })
    expect(await ending(f, ACCEPT)).toEqual(all(ACCEPT, 'v3-nothing-to-do', undo))
    expect(await guidanceOf(f.application.status({ operationId }))).toEqual([
      undo,
      `Before the first business write: db migration rollback ${operationId}`,
    ])

    f.control.firstWrite = 7
    const over = switchOutgrown(operationId, { undo: false })
    expect(await ending(f, END)).toEqual(all(END, 'v3-nothing-to-do', over))
    expect(await guidanceOf(f.application.status({ operationId }))).toEqual([over])

    f.control.firstWrite = null
    // Undone means the previous format is in use again, so the way on is said, too.
    expect(await guidanceOf(f.application.rollback({ operationId }))).toEqual([
      expect.stringContaining('Rolled back: epoch 1 is active again'),
      BELOW,
    ])
  })

  test.each(['after-retire', 'after-rollback-file'] as const)(
    'a rollback that was stopped %s has to be run again before anything else, and that ends it',
    async (stop) => {
      const f = await switched()
      const { operationId } = f
      f.installed.schemaVersion = 21
      f.control.inject = (point) => {
        if (point === stop) throw new Error('stopped here')
      }
      await expect(f.application.rollback({ operationId })).rejects.toThrow('stopped here')
      f.control.inject = undefined
      // The second time the database from before is in use again.
      if (readSelectedPointer(f.root)?.payload.version !== 2) f.installed.schemaVersion = null

      const again = rollbackLeftUnfinished(operationId)
      expect(await ending(f, ACCEPT)).toEqual(all(ACCEPT, 'source-version-unsupported', again))
      expect(await guidanceOf(f.application.status({ operationId }))).toEqual([again])
      expect(await f.application.rollback({ operationId })).toMatchObject({ status: 'rolled-back' })
    },
  )

  test.each(['verified', 'completed'] as const)(
    'one that was %s and whose database was replaced is history: it is shown, and nothing is done with it',
    async (phase) => {
      const f = await switched()
      const { operationId } = f
      await f.app.verify({ operationId })
      if (phase === 'completed') await f.app.complete({ operationId })
      writeGenerationPointerV2({ pointerPath: f.pointerPath, payload: INSTALLED_POINTER })
      // A restore on a server takes the database it made away.
      f.control.installed = false
      const replaced = switchReplaced(operationId)
      expect(await ending(f, END)).toEqual(all(END, 'v3-nothing-to-do', replaced))
      expect(await f.application.status({ operationId })).toMatchObject({
        phase,
        rollback: { allowed: false, reason: 'v3-nothing-to-do' },
        guidance: [replaced],
      })
    },
  )

  test('into the database of a replaced switch one can still look where it lies beside the new one, and only there', async () => {
    const f = await switched()
    const { operationId } = f
    const { trace } = f.commands.looking
    const answer = await f.app.trace({ operationId, taskId: 'task' })
    writeGenerationPointerV2({ pointerPath: f.pointerPath, payload: INSTALLED_POINTER })
    expect(await trace()).toEqual(answer)

    const failing = (code: string) => {
      f.deps.target.open = async () => {
        throw new Error(code)
      }
    }
    failing('v3-target-generation-mismatch')
    await expect(trace()).rejects.toMatchObject({
      code: 'v3-nothing-to-do',
      message: switchReplaced(operationId),
    })
    // Anything else that is wrong is said as it is.
    failing('the server does not answer')
    await expect(trace()).rejects.toThrow('the server does not answer')
  })

  test('with the pointer file lost, no command answers as if nothing had happened', async () => {
    const f = await planned({
      installation: async () => LOST.sqlite,
      lostPointer: async () => LOST.sqlite,
    })
    const before = await f.deps.journal.list()
    for (const [command, run] of Object.entries({
      ...f.commands.converting,
      ...f.commands.looking,
    }))
      await expect(run(), command).rejects.toMatchObject({ message: LOST.sqlite })
    expect(await f.deps.journal.list()).toEqual(before)
  })

  test('an older backup that another release planned to restore is not converted here, and can be discarded', async () => {
    // A converted installation in use, which this release takes; the restore was planned beside it.
    const f = await planned()
    const { operationId } = f
    const before = (await f.deps.journal.read(operationId))!
    await f.app.run({ operationId, approve: f.plan.plan.approvalDigest })
    await f.app.verify({ operationId })
    await f.app.complete({ operationId })
    const { payload: restore } = await f.deps.journal.create(
      plannedRestore(before, readFileSync(f.pointerPath)),
    )
    const { operationId: restoring } = restore
    const sentence = restoreLeft(restoring)
    await expect(f.application.run({ operationId: restoring })).rejects.toThrow(sentence)
    // Without a name the open operation is meant, and this one is open.
    await expect(f.application.plan({})).rejects.toThrow(sentence)
    expect(await guidanceOf(f.application.status({ operationId: restoring }))).toEqual([sentence])
    // The sentence is about that operation only.
    await expect(f.application.run({ operationId })).rejects.toThrow('v3-operation-terminal')
    expect(await guidanceOf(f.application.status({ operationId }))).toEqual([
      expect.stringContaining('Completed: epoch 2 is active.'),
    ])

    expect(
      await guidanceOf(f.application.discard({ operationId: restoring, confirm: true })),
    ).toEqual(['Discarded: nothing was switched.'])

    // What decides is the kind of the operation, whether the switch is still ahead, and where the backup came from.
    const server = { ...restore, source: { ...restore.source, provider: 'postgresql' as const } }
    expect(backupStillToConvert(server)).toBe('old-postgresql')
    expect(backupStillToConvert({ ...restore, status: 'abandoned' })).toBeNull()
    expect(backupStillToConvert({ ...restore, phase: 'activated' })).toBeNull()
    expect(backupStillToConvert(before.payload)).toBeNull()
  })

  test('restore-backup judges the backup before the installation, and converts neither', async () => {
    const asked: string[] = []
    const f = await planned({
      installation: async () => {
        asked.push('installation')
        return BELOW
      },
      admitBackup: async (artifact) => {
        asked.push(artifact)
        throw new Error(OLD_SQLITE_BACKUP)
      },
    })
    await expect(f.commands.converting['restore-backup']()).rejects.toThrow(OLD_SQLITE_BACKUP)
    expect(asked).toEqual(['/backups/older.tar.gz'])
  })

  test('a provider move from before the previous format was left is neither shown nor ended here', async () => {
    const asked: string[] = []
    const move = {
      status: async (operationId: string) => {
        asked.push(`status ${operationId}`)
        throw new Error('the move itself was asked')
      },
      finalize: async (operationId: string) => {
        asked.push(`finalize ${operationId}`)
        throw new Error('the move itself was asked')
      },
    }
    const refused = refuseOlderMove(move, async () => BELOW)
    await expect(refused.status('dbm_older_move')).rejects.toThrow(BELOW)
    await expect(refused.finalize('dbm_older_move')).rejects.toThrow(BELOW)
    expect(asked).toEqual([])

    const taken = refuseOlderMove(move, async () => null)
    await expect(taken.status('dbm_older_move')).rejects.toThrow('the move itself was asked')
    await expect(taken.finalize('dbm_older_move')).rejects.toThrow('the move itself was asked')
    expect(asked).toEqual(['status dbm_older_move', 'finalize dbm_older_move'])
  })
})

describe('the start of the daemon', () => {
  /** The steps of an admission in their order, with the facts each reading finds. */
  function admission(given: {
    readonly facts: readonly Partial<UpgradeFacts>[]
    readonly restore?: 'none' | 'applied'
    readonly floor?: UpgradeFloor | null
    readonly autoEpochMigration?: boolean
  }) {
    const steps: string[] = []
    const readings = given.facts.map((facts) => ({ ...nothing, ...facts }))
    const config: EpochBootConfiguration = {
      database: { provider: 'sqlite' },
      autoEpochMigration: given.autoEpochMigration ?? true,
    }
    return {
      steps,
      admitted: () =>
        admitLocalEpochInstallation(
          {
            appHome: HOME,
            upgradeFloor: given.floor === undefined ? UPGRADE_FLOOR : given.floor,
            sweepBackupTemporaries() {
              steps.push('sweep')
            },
            async readFacts() {
              steps.push('read')
              const facts = readings.shift()
              if (facts === undefined) throw new Error('the installation was read once too often')
              return facts
            },
            async applyDueRestore() {
              steps.push('restore')
              return given.restore ?? 'none'
            },
            async runAutoUpgrade() {
              steps.push('upgrade')
            },
            readConfiguration: () => config,
            upgradeLog: () => ({ info() {}, warn() {} }),
          },
          config,
        ),
    }
  }

  test('an installation it does not take is refused before anything in its folder is touched', async () => {
    for (const facts of [
      PREVIOUS_FORMAT.sqlite,
      PREVIOUS_FORMAT.postgresql,
      { ...PREVIOUS_FORMAT.sqlite, restorePending: true },
      atVersion('sqlite', 19),
      { provider: 'postgresql', sourceExists: true } as const,
      { unnamedDatabase: 'sqlite' } as const,
    ]) {
      const start = admission({ facts: [facts] })
      await expect(start.admitted()).rejects.toMatchObject({ code: 'source-version-unsupported' })
      expect(start.steps).toEqual(['read'])
    }
  })

  test('an installation it takes is prepared as before', async () => {
    const start = admission({ facts: [atVersion('sqlite', 20)] })
    await start.admitted()
    expect(start.steps).toEqual(['read', 'sweep', 'restore'])
  })

  test('a restore that was begun is finished first; what it leaves is judged', async () => {
    // A PostgreSQL restore that stopped in the middle: rows, and no pointer yet.
    const begun = { provider: 'postgresql', sourceExists: true, openRestore: 'open' } as const
    const finished = admission({
      facts: [begun, atVersion('postgresql', 30)],
      restore: 'applied',
    })
    await finished.admitted()
    expect(finished.steps).toEqual(['read', 'sweep', 'restore', 'read'])

    const older = admission({
      facts: [begun, PREVIOUS_FORMAT.postgresql],
      restore: 'applied',
    })
    await expect(older.admitted()).rejects.toThrow(BELOW)
    expect(older.steps).toEqual(['read', 'sweep', 'restore', 'read'])
  })

  test('a restore that only the restore step finds is judged as well', async () => {
    const start = admission({
      facts: [atVersion('sqlite', 30), atVersion('sqlite', 19)],
      restore: 'applied',
    })
    await expect(start.admitted()).rejects.toThrow(BELOW)
  })

  test('an upgrade that never ended stops a start that would go on with it, and no other', async () => {
    const converted = {
      ...convertedAt('sqlite', 20),
      autoUpgradeSessions: [itsSession('approved')],
    }
    const automatic = admission({ facts: [converted] })
    await expect(automatic.admitted()).rejects.toThrow(operation())
    expect(automatic.steps).toEqual(['read'])

    const off = admission({ facts: [converted], autoEpochMigration: false })
    await off.admitted()
    expect(off.steps).toEqual(['read', 'sweep', 'restore'])
  })

  // `start` used to go on with it here: it checked the switch, failed, and undid it, or failed for good once something had been
  // written. The setting decided which of the two it was.
  test('past the floor nothing that was left open is gone on with, whatever the setting says', async () => {
    for (const autoEpochMigration of [true, false])
      for (const left of [
        { autoUpgradeSessions: [itsSession('approved')] },
        { autoUpgradeSessions: [itsSession('verify-failed')] },
        // Made by hand.
        {},
      ]) {
        const start = admission({
          facts: [{ ...convertedAt('sqlite', 21), ...left }],
          autoEpochMigration,
        })
        await start.admitted()
        expect(start.steps).toEqual(['read', 'sweep', 'restore'])
      }
  })

  // The records of that upgrade say "failed" for good. Every start used to ask for a retry, and the retry finds nothing to do.
  test('an installation converted by hand after its automatic upgrade had failed is served', async () => {
    const start = admission({
      facts: [
        {
          ...convertedAt('sqlite', 20, recorded.completed),
          autoUpgradeSessions: [session('verify-failed', 'rolled-back', 'failed')],
        },
      ],
    })
    await start.admitted()
    expect(start.steps).toEqual(['read', 'sweep', 'restore'])
  })

  // The converter is still in the program. Without this case the refusals above would also pass if nothing could convert.
  test('nothing but the floor keeps it from converting the previous format', async () => {
    const start = admission({
      facts: [PREVIOUS_FORMAT.sqlite, atVersion('sqlite', 30)],
      floor: null,
    })
    await start.admitted()
    expect(start.steps).toEqual(['read', 'sweep', 'restore', 'upgrade', 'read'])
  })
})

test('only the file of the converter tests takes the floor away, not the folder they work in', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'aw-rfc749-floor-'))
  const module = resolve(
    import.meta.dir,
    '../src/modules/system-operations/infrastructure/local/upgradeFloor.ts',
  )
  const floorIn = (hooks: string | undefined) =>
    runTestCommand(
      [
        process.execPath,
        '-e',
        `import { upgradeFloorInForce } from ${JSON.stringify(module)}; process.stdout.write(String(upgradeFloorInForce()))`,
      ],
      {
        env: { ...process.env, AGENT_WORKFLOW_TEST_EPOCH_UPGRADE: hooks },
        timeoutMs: 20_000,
      },
    )
  try {
    const hooks = join(folder, 'test-hooks')
    mkdirSync(hooks)
    expect(await floorIn(undefined)).toBe('20')
    expect(await floorIn(hooks)).toBe('20')
    takeUpgradeFloorAway(hooks)
    expect(await floorIn(hooks)).toBe('null')
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
})
