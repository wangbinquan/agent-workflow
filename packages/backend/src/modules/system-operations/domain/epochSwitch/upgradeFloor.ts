// RFC-749: the oldest installation and the oldest backup this release brings up to date, the one judgement every entrance asks,
// and what each of them says. Nobody else words a refusal. Raising the line means changing it here, in the manuals and in the
// list of the release gate; `tests/rfc749-one-supported-version.test.ts` compares the three.
import { ValidationError } from '@/platform/errors/domainErrors'
import type { DatabaseProvider } from '@/platform/persistence/databaseProviders'
import { persistenceDialect } from '@/platform/persistence/nativeDialect'
import {
  classifyEpochInstallation,
  type EpochInstallationState,
  type InstallationFacts,
} from './classification'
import { EpochSwitchError, type EpochSwitchJournalPayload } from './model'
import { endsRollback, sessionConcerns, switchStillToMake } from './switchStanding'
import { epochSwitchOpen, phaseIndex } from './transitions'

export interface UpgradeFloor {
  /** The release whose installations and backups are the oldest this one takes. */
  readonly release: string
  /** The same line as the version of the schema history that release ends with. */
  readonly schemaVersion: number
  /** The release an older installation goes through. */
  readonly through: string
}

export const UPGRADE_FLOOR: UpgradeFloor = Object.freeze({
  release: 'v0.20.0',
  schemaVersion: 20,
  // Not v0.20.0 itself: that one runs out of memory converting a large database.
  through: 'v0.20.1',
})

/** The floor behind the number a schema history carries: the platform knows no names of releases. Null: this one takes all. */
export const upgradeFloorOf = (history: { floor(): number | null }): UpgradeFloor | null =>
  history.floor() === null ? null : UPGRADE_FLOOR

export const SOURCE_VERSION_UNSUPPORTED = 'source-version-unsupported'

/** A refusal: the message is all a person gets to read. */
export const sourceVersionUnsupported = (message: string): ValidationError =>
  new ValidationError(SOURCE_VERSION_UNSUPPORTED, message)

/** The same for a command that has nothing left to do here: neither the installation nor the backup is too old. */
export const nothingToDo = (message: string): EpochSwitchError =>
  new EpochSwitchError('v3-nothing-to-do', { category: 'operation-conflict', message })

const HANDBOOK = 'docs/release-upgrade-rollback.md'
const SEE_HANDBOOK = `See ${HANDBOOK}.`

/** An installation from before the floor. */
export function installationBelowFloor(
  floor: UpgradeFloor,
  waiting: { readonly restorePending: boolean },
): string {
  return [
    // The release named below would set that restore aside.
    ...(waiting.restorePending
      ? [
          'A restore is still waiting here. Start the version you used before once more; it applies the restore.',
        ]
      : []),
    `This installation has the database format of a version before ${floor.release}, and this version upgrades installations from ${floor.release} on. The database and its content were not changed.`,
    `Install ${floor.through} and run \`agent-workflow start\` once until it serves requests (if it does not, do what it says), stop it, then start this version again.`,
    SEE_HANDBOOK,
  ].join(' ')
}

/** What an older backup is decides how it can still be brought back. */
export type OlderBackup =
  /** The archive holds the database file itself, so unpacked it is a home. */
  | 'old-sqlite'
  /**
   * Rows for a server. The release that made it does not restore it into an empty folder, and the next one takes over no
   * database it was restored into: only the converter brings it back, into a database of its own.
   */
  | 'old-postgresql'
  /** Of this format, with a schema version below the floor. */
  | 'numbered'

/** A backup from before the floor. */
export function backupBelowFloor(floor: UpgradeFloor, backup: OlderBackup): string {
  // An archive has neither the key nor the files of the runs.
  const alsoCopy = 'copy secret.key and runs/ there from the folder it was made in'
  const next: Record<OlderBackup, string> = {
    'old-sqlite': `Unpack it into an empty folder, ${alsoCopy}, start ${floor.through} once on that folder, then start this version. ${SEE_HANDBOOK}`,
    'old-postgresql': `Restore it with ${floor.through} into an empty folder, using \`agent-workflow db migration restore-backup\` and two empty databases. The steps are in ${HANDBOOK}.`,
    numbered: `Restore it with ${floor.through} into an empty folder, ${alsoCopy}, start ${floor.through} once there, then start this version. ${SEE_HANDBOOK}`,
  }
  return `${unsupportedBackup(floor)} ${next[backup]}`
}

/** The same backup, given to a job of the platform. */
export function hostedBackupBelowFloor(floor: UpgradeFloor): string {
  return `${unsupportedBackup(floor)} Restore it with the release built from ${floor.through}, complete its database job and let it serve once, then deploy this release.`
}

const unsupportedBackup = (floor: UpgradeFloor) =>
  `This backup has the database format of a version before ${floor.release}, and this version restores backups made by ${floor.release} or later. Nothing was restored.`

/** An upgrade another release began here and did not end. */
export function upgradeLeftUnfinished(floor: UpgradeFloor, operationId: string): string {
  return `Another version began to upgrade this installation and did not finish (operation ${operationId}). This version cannot finish it. The database and its content were not changed. Start ${floor.through}: it finishes the upgrade or says what it needs. Then start this version.`
}

/** The backup of the previous format that an operation begun by another release would still convert; null for any other. */
export function backupStillToConvert(operation: EpochSwitchJournalPayload): OlderBackup | null {
  if (operation.kind !== 'old-epoch-restore' || !switchStillToMake(operation)) return null
  return isOnServer(operation.source.provider) ? 'old-postgresql' : 'old-sqlite'
}

/** The restore of an older backup that another release planned here; the installation itself is one this release takes. */
export function backupLeftToConvert(
  floor: UpgradeFloor,
  operationId: string,
  backup: OlderBackup,
): string {
  return [
    `Another version began to restore a backup here and did not finish (operation ${operationId}). The installation itself is fine.`,
    backupBelowFloor(floor, backup),
    `To end operation ${operationId}: agent-workflow db migration discard ${operationId} --confirm`,
  ].join(' ')
}

/** `db migration restore-backup` with a backup this release restores as it is. */
export function backupNotToConvert(floor: UpgradeFloor): string {
  return `This backup was made by ${floor.release} or later, so there is nothing to convert. Nothing was restored. Use: agent-workflow restore <backup>`
}

/** `db migration plan` of an installation this release takes. */
export function nothingToPlan(floor: UpgradeFloor): string {
  return `Nothing was planned: there is no database of a version before ${floor.release} here, so there is nothing to convert.`
}

/** The check another release never made of its switch cannot be made up for (`switchStanding`), and nobody misses it. */
export function switchOutgrown(operationId: string, can: { readonly undo: boolean }): string {
  const over = can.undo ? 'verified or completed' : 'verified, completed, rolled back or discarded'
  return `Nothing has to be done: this installation is in use, and operation ${operationId} can no longer be ${over}.`
}

/** The switch is about a database that is not the one in use any more. */
export function switchReplaced(operationId: string): string {
  return `Nothing has to be done: this installation uses another database by now, and operation ${operationId} can no longer be verified, completed, rolled back or discarded.`
}

/** This release was taking the database out of use again and was stopped half way. */
export function rollbackLeftUnfinished(operationId: string): string {
  return `The rollback of operation ${operationId} did not finish, and this installation cannot be used before it has. Run it again: agent-workflow db migration rollback ${operationId}`
}

/** The database of a hosted release, from before the floor. */
export function hostedDatabaseBelowFloor(floor: UpgradeFloor): string {
  return `This database has the format of a release before ${floor.release}. It was not changed. Deploy the release built from ${floor.through}, complete its database job and let it serve once, then deploy this release.`
}

/** Only that file says which database is in use, so nothing here may teach to empty one. A file database is not lost with it. */
export function databasePointerLost(home: string, provider: DatabaseProvider): string {
  const [uses, names, last] = isOnServer(provider)
    ? ['PostgreSQL', 'its database', 'point the settings at an empty database and restore a backup']
    : ['SQLite', 'its database file', 'restore a backup']
  return `This installation uses ${uses}, but ${home}/database-generation.json, which names ${names}, is missing. Nothing was changed. Copy that file and the folder database-migrations/ from the folder this installation used before. If they are lost, ${last}.`
}

/** The file that is named lies there with nothing in it. An installation whose copying was cut short looks like that, too. */
export function databaseFileEmpty(file: string): string {
  return `The database file of this installation, ${file}, is empty. Nothing was changed. If the installation was copied here from another folder, copy it again. Otherwise restore a backup: agent-workflow restore <backup> --yes`
}

/** What the judgement reads besides what the classification does. */
export interface UpgradeFacts extends InstallationFacts {
  /** The version of the schema history in the selected database; null where nothing is selected or it cannot be read. */
  readonly schemaVersion: number | null
  /** The file of the selected database, when it lies there with nothing in it; null otherwise. */
  readonly emptyDatabaseFile: string | null
  /** What keeps the database that was in use here, when it is certain that a file named it which is gone; null otherwise. */
  readonly unnamedDatabase: DatabaseProvider | null
  /** Undoing the switch that was made here was begun and not ended, whether or not the previous database is in use again. */
  readonly rollbackBegun: boolean
  /** How to end a restore that was begun here (`restoreGuidance`); null without one. */
  readonly openRestore: string | null
  /** A restore that an older release staged, for its own next start. */
  readonly restorePending: boolean
}

/** Which installation is asked about, and by whom. */
export interface UpgradeQuestion {
  readonly home: string
  readonly facts: UpgradeFacts
  /**
   * Whether an unfinished upgrade is still to be ended: with the automatic upgrade on, for every command, for the first one
   * that opened the database would bring it to a version the release that began the upgrade cannot open. With it switched
   * off a converted installation is used as it is, and only the commands that plan and run a switch ask for the end.
   */
  readonly endsUpgrades: boolean
}

/** Why this release neither serves the installation nor brings it up to date, as a person is told; null when it does. */
export const installationRefusal = (floor: UpgradeFloor, question: UpgradeQuestion) =>
  unlessRestoring(question.facts, unsupported(floor, question))

/** The one refusal that also holds for looking at a switch: which database this installation uses cannot be told. */
export const lostPointerRefusal = (question: Pick<UpgradeQuestion, 'home' | 'facts'>) =>
  unlessRestoring(question.facts, lostPointer(question))

/** A restore that was begun replaces this database: ending it is the way on, whatever the database is now. */
const unlessRestoring = (facts: UpgradeFacts, refusal: string | null): string | null =>
  refusal === null ? null : (facts.openRestore ?? refusal)

const lostPointer = ({ home, facts }: Pick<UpgradeQuestion, 'home' | 'facts'>): string | null => {
  // On a server anything found without the file was named by it once; which database it was, nobody can tell.
  const lost =
    facts.unnamedDatabase ??
    (facts.pointer === null &&
    isOnServer(facts.provider) &&
    classifyEpochInstallation(facts).kind !== 'fresh'
      ? facts.provider
      : null)
  return lost === null ? null : databasePointerLost(home, lost)
}

const isOnServer = (provider: DatabaseProvider) =>
  persistenceDialect(provider).sourceLocationKind === 'postgresql-database'

/** The first line that applies decides. */
function unsupported(floor: UpgradeFloor, question: UpgradeQuestion): string | null {
  const lost = lostPointer(question)
  if (lost !== null) return lost
  const { facts, endsUpgrades } = question
  // Whoever made the switch that led to it: nothing of it is left to check, to undo or to bring up to date.
  if (facts.emptyDatabaseFile !== null) return databaseFileEmpty(facts.emptyDatabaseFile)
  const version = facts.schemaVersion
  const switched = facts.pointer?.payload.version === 2
  // Why it cannot be read is said where it is opened.
  if (switched && version === null) return null
  // The one thing that takes a database out of use, and this release ends it.
  if (
    facts.operation !== null &&
    facts.rollbackBegun &&
    endsRollback(facts.pointer, version, floor.schemaVersion)
  )
    return rollbackLeftUnfinished(facts.operation.payload.operationId)
  // A release later than `through` has brought this database up to date, and `through` cannot open it any more. What another
  // release left open here can be ended by nobody then: its check wants the database as that release left it, and undoing the
  // switch would take the content away that has been written since. The installation is in use, and the rest is history.
  if (switched && version !== null && version > floor.schemaVersion) return null
  const installation = classifyEpochInstallation(facts)
  const below =
    installation.kind === 'epoch1' || (version !== null && version < floor.schemaVersion)
  const unfinished = unfinishedUpgrade(facts, installation)
  if (unfinished !== null && (endsUpgrades || below || installation.kind !== 'epoch2'))
    return (
      (below ? null : backupStillWaiting(floor, facts.operation?.payload)) ??
      upgradeLeftUnfinished(floor, unfinished)
    )
  return below ? installationBelowFloor(floor, facts) : null
}

/** The installation itself is one this release takes; only a backup was to be converted beside it. */
const backupStillWaiting = (
  floor: UpgradeFloor,
  operation: EpochSwitchJournalPayload | undefined,
): string | null => {
  const backup = operation ? backupStillToConvert(operation) : null
  return operation && backup ? backupLeftToConvert(floor, operation.operationId, backup) : null
}

/**
 * The operation of an upgrade that was begun and not ended, among those that concern the database in use. A failed one counts
 * as long as the old database is in use; one whose switch has been checked is over, whether or not somebody completed it.
 */
function unfinishedUpgrade(
  facts: InstallationFacts,
  installation: EpochInstallationState,
): string | null {
  if (installation.kind === 'switch-recovery-required')
    return installation.operation.payload.operationId
  const sessions = (facts.autoUpgradeSessions ?? []).filter((session) =>
    sessionConcerns(session, facts.pointer),
  )
  const open = [...sessions].reverse().find((session) => session.unfinished)
  if (open) return open.operationId
  const operation = facts.operation?.payload
  if (
    operation &&
    epochSwitchOpen(operation) &&
    phaseIndex(operation.phase) < phaseIndex('verified') &&
    // The operation of an automatic upgrade ends with its session.
    !sessions.some((session) => session.operationId === operation.operationId)
  )
    return operation.operationId
  const latest = sessions.at(-1)
  return installation.kind === 'epoch1' && latest?.verificationFailed ? latest.operationId : null
}
