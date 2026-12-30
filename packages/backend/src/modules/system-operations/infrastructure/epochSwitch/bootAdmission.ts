import { openSqliteForRead } from '@/platform/persistence/sqlite/openForRead'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { DatabaseProvider } from '@/platform/persistence/databaseProviders'
import type { GenerationPointerV2 } from '@/platform/persistence/generationPointerDocument'
import { persistenceDialect } from '@/platform/persistence/nativeDialect'
import { digestSchemaContract } from '@/platform/persistence/schema/canonical'
import {
  unnamedSqliteDatabases,
  type UnnamedSqliteDatabase,
} from '@/platform/persistence/unpublishedInstallation'
import {
  parseEpochSwitchJournal,
  type EpochSwitchJournal,
  type EpochSwitchJournalPayload,
} from '../../domain/epochSwitch/model'
import {
  sessionConcerns,
  switchConcerns,
  switchMade,
  switchStanding,
  switchStillToMake,
  type SwitchStanding,
} from '../../domain/epochSwitch/switchStanding'
import { epochSwitchOpen } from '../../domain/epochSwitch/transitions'
import {
  installationRefusal,
  lostPointerRefusal,
  rollbackLeftUnfinished,
  sourceVersionUnsupported,
  upgradeFloorOf,
  upgradeLeftUnfinished,
  type UpgradeFacts,
  type UpgradeFloor,
  type UpgradeQuestion,
} from '../../domain/epochSwitch/upgradeFloor'
import { restoreGuidance } from '../../domain/restoreOperation'
import { readAutoUpgradeSessions } from '../local/autoUpgradeState'
import {
  createFileRestoreOperationJournal,
  legacyRestorePending,
} from '../local/fileRestoreOperationJournal'
import {
  hasTables,
  probeConfiguredEpochSource,
  probeSelectedDatabase,
  type EpochProbeInput,
} from '@/platform/persistence/epochSourceEvidence'
import type { SchemaHistoryRuntime } from '@/platform/persistence/schema/history/runtime'
import {
  classifyEpochInstallation,
  epochInstallationGuidance,
} from '../../domain/epochSwitch/classification'
import { readSelectedPointer } from './selectedPointer'

export {
  classifyEpochInstallation,
  epochInstallationGuidance,
} from '../../domain/epochSwitch/classification'
export function readEpochBootFacts(input: {
  appHome: string
  provider: DatabaseProvider
}): UpgradeFacts {
  const pointer = readSelectedPointer(input.appHome)
  const root = join(input.appHome, 'database-migrations')
  const paths = existsSync(root)
    ? readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => join(root, entry.name))
    : []
  const journals = paths
    .flatMap((path) =>
      existsSync(join(path, 'epoch-switch.json'))
        ? [parseEpochSwitchJournal(readFileSync(join(path, 'epoch-switch.json'), 'utf8'))]
        : [],
    )
    .sort((a, b) => b.payload.updatedAt - a.payload.updatedAt)
  const autoUpgradeSessions = readAutoUpgradeSessions(input.appHome)
  // What is still open in the record of another database is history.
  const concerning = journals.filter((j) => switchConcerns(j.payload, pointer))
  const pendingAuto = [...autoUpgradeSessions]
    .reverse()
    .find((session) => session.unfinished && sessionConcerns(session, pointer))
  const operation =
    concerning.find((j) => j.payload.operationId === pendingAuto?.operationId) ??
    concerning.find((j) => epochSwitchOpen(j.payload)) ??
    journals.find((j) => j.payload.operationId === pointer?.payload.operationId) ??
    null
  const artifact = (name: string) =>
    operation ? join(root, operation.payload.operationId, name) : null
  const activation = artifact('activation-receipt.json')
  let activationReceiptDigest: string | null = null
  if (activation && existsSync(activation)) {
    const receipt = JSON.parse(readFileSync(activation, 'utf8')) as {
      payload: unknown
      digest: string
    }
    if (digestSchemaContract(receipt.payload) !== receipt.digest)
      throw new Error('epoch-activation-receipt-corrupt')
    activationReceiptDigest = receipt.digest
  }
  const retiredFile = artifact('rollback-retired.json')
  const retired =
    retiredFile && existsSync(retiredFile)
      ? (JSON.parse(readFileSync(retiredFile, 'utf8')) as { generationId: string })
      : null
  const rollbackIncomplete =
    retired !== null &&
    pointer !== null &&
    retired.generationId === pointer.payload.generationId &&
    operation?.payload.status !== 'rolled-back' &&
    operation?.payload.status !== 'abandoned'
  const rfc349Operation =
    paths.flatMap((path) => {
      if (!existsSync(join(path, 'manifest.json'))) return []
      const value = JSON.parse(readFileSync(join(path, 'manifest.json'), 'utf8')) as {
        payload: { phase: string; rolledBackAt: number | null; operationId: string }
        digest: string
      }
      if (digestSchemaContract(value.payload) !== value.digest)
        throw new Error('database-migration-manifest-corrupt')
      return value.payload.phase !== 'finalized' && value.payload.rolledBackAt === null
        ? [value.payload.operationId]
        : []
    })[0] ?? null
  const unnamed = pointer === null ? unnamedSqliteDatabases(input.appHome) : []
  const sourceExists = pointer === null && holdsTables(input.appHome, unnamed)
  return {
    autoUpgradeSessions,
    pointer,
    provider: pointer?.payload.provider ?? input.provider,
    sourceExists,
    operation,
    rfc349Operation,
    activationReceiptDigest,
    targetState: rollbackIncomplete ? ('retired' as const) : null,
    rollbackIncomplete,
    schemaVersion: null,
    emptyDatabaseFile: null,
    rollbackBegun: operation !== null && rollbackBegun(input.appHome, operation.payload),
    unnamedDatabase:
      pointer === null
        ? unnamedDatabase(input, {
            files: unnamed,
            switches: journals.map(({ payload }) => payload),
            nothingElse: !sourceExists && operation === null && rfc349Operation === null,
          })
        : null,
    openRestore: openRestoreGuidance(input.appHome),
    restorePending: legacyRestorePending(input.appHome),
  }
}

/**
 * Undoing a switch begins with this file and ends with its last record. An operation that has not switched can be given up in
 * the same way, and that takes nothing out of use.
 */
const rollbackBegun = (appHome: string, operation: EpochSwitchJournalPayload): boolean =>
  switchMade(operation) &&
  epochSwitchOpen(operation) &&
  existsSync(join(appHome, 'database-migrations', operation.operationId, 'rollback-retired.json'))

/**
 * What keeps the database that was in use in a home where no file names it (`UpgradeFacts.unnamedDatabase`): a switch that was
 * made says so, and so does a database file with an active generation. Not one a first installation has just made, which the
 * next start takes over, and not the target of a switch that never happened.
 */
function unnamedDatabase(
  { appHome, provider }: { readonly appHome: string; readonly provider: DatabaseProvider },
  found: {
    readonly files: readonly UnnamedSqliteDatabase[]
    /** The latest first. */
    readonly switches: readonly EpochSwitchJournalPayload[]
    /** Neither an older database nor an operation that is still open lies here. The ones that have ended are not asked for. */
    readonly nothingElse: boolean
  },
): DatabaseProvider | null {
  const made = found.switches.find(
    // Undoing it takes the file away as well.
    (operation) => switchMade(operation) && !rollbackBegun(appHome, operation),
  )
  if (made && epochSwitchOpen(made)) return made.target.provider
  // A server is asked itself. The files a move to it left behind say nothing about the database on it.
  if (!inFile(provider)) return null
  const targets = new Set(
    found.switches.flatMap((operation) =>
      switchStillToMake(operation) && operation.target.location?.kind === 'sqlite-file'
        ? [resolve(appHome, operation.target.location.relativePath)]
        : [],
    ),
  )
  const files = found.files.filter(({ path }) => !targets.has(resolve(path)))
  if (
    files.some(({ state }) => state === 'used') ||
    // Two first installations: which of them somebody has seen, the files do not say.
    files.filter(({ state }) => state === 'adoptable').length > 1 ||
    (found.nothingElse && files.some(({ state }) => state === 'leftover' || state === 'unreadable'))
  )
    return provider
  // A switch to a server that is over has left nothing else here that shows it, and the settings may still name the file before.
  return made && !inFile(made.target.provider) ? made.target.provider : null
}

const inFile = (provider: DatabaseProvider) =>
  persistenceDialect(provider).targetLocationKind === 'sqlite-file'

/**
 * Whether `db.sqlite` holds an installation, asked only while no pointer names the database in use: what an earlier move
 * left in that file may be anything. A first installation that has not written its pointer yet is none.
 */
function holdsTables(appHome: string, unnamed: readonly UnnamedSqliteDatabase[]): boolean {
  const file = join(appHome, 'db.sqlite')
  if (!existsSync(file)) return false
  if (unnamed.some(({ path, state }) => path === file && state === 'adoptable')) return false
  const db = openSqliteForRead(file)
  try {
    return hasTables(db)
  } finally {
    db.close()
  }
}

/** A journal that cannot be read is reported by the restore step, which reads it before anything is done. */
function openRestoreGuidance(appHome: string): string | null {
  try {
    const open = createFileRestoreOperationJournal({ appHome })
      .list()
      .find((operation) => operation.payload.status === 'open')
    return open === undefined ? null : restoreGuidance(open)
  } catch {
    return null
  }
}

/** With what only the databases say: whether the configured one is in use, and what the selected one holds. */
export async function readEpochBootFactsForConfig(
  input: EpochProbeInput & { readonly appHome: string },
): Promise<UpgradeFacts> {
  const facts = readEpochBootFacts({ appHome: input.appHome, provider: input.database.provider })
  if (facts.pointer?.payload.version === 2)
    return {
      ...facts,
      ...(await probeSelectedDatabase({ ...input, pointer: facts.pointer as GenerationPointerV2 })),
    }
  if (facts.pointer) return facts
  // A configured, empty PostgreSQL database is a fresh install, not an epoch-1 source.
  const sourceExists = await probeConfiguredEpochSource(input)
  return sourceExists === undefined ? facts : { ...facts, sourceExists }
}

/** The installation a command is asked about, and the release that answers. */
export interface AskedInstallation extends EpochProbeInput {
  readonly appHome: string
  readonly schemaHistory: Pick<SchemaHistoryRuntime, 'floor'>
}

/** What is said to an installation whose database nothing names any more; null for every other. */
export async function readLostPointerRefusal(input: AskedInstallation): Promise<string | null> {
  if (upgradeFloorOf(input.schemaHistory) === null) return null
  // Whoever has the file is not made to wait for a database server.
  if (existsSync(join(input.appHome, 'database-generation.json'))) return null
  return lostPointerRefusal({
    home: input.appHome,
    facts: await readEpochBootFactsForConfig(input),
  })
}

/** What a command says to an installation this release does not take; null when it takes it. */
export async function readInstallationRefusal(
  input: AskedInstallation & Pick<UpgradeQuestion, 'endsUpgrades'>,
): Promise<string | null> {
  const floor = upgradeFloorOf(input.schemaHistory)
  if (floor === null) return null
  return installationRefusal(floor, {
    home: input.appHome,
    facts: await readEpochBootFactsForConfig(input),
    endsUpgrades: input.endsUpgrades,
  })
}

/** Where a switch another release made here stands. */
export async function readSwitchStanding(
  input: AskedInstallation & { readonly floor: UpgradeFloor },
  operation: EpochSwitchJournal,
): Promise<SwitchStanding> {
  return standingAmong(await readEpochBootFactsForConfig(input), input, operation)
}

const standingAmong = (
  facts: UpgradeFacts,
  { appHome, floor }: { readonly appHome: string; readonly floor: UpgradeFloor },
  { payload }: EpochSwitchJournal,
): SwitchStanding =>
  switchStanding({
    operation: payload,
    pointer: facts.pointer,
    schemaVersion: facts.schemaVersion,
    floorVersion: floor.schemaVersion,
    checked: existsSync(
      join(appHome, 'database-migrations', payload.operationId, 'switch-receipt.json'),
    ),
    rollbackBegun: rollbackBegun(appHome, payload),
  })

/**
 * Why a restore may tell nobody to empty the database in use, or to look for another: nothing says which one it is, the
 * release that made it has still to check it, or somebody has begun to go back to the one before. Null when the backup may take
 * its place.
 */
export async function readDatabaseToKeep(input: AskedInstallation): Promise<string | null> {
  const floor = upgradeFloorOf(input.schemaHistory)
  if (floor === null) return null
  // The restore that asks is open itself, and that is no answer to it.
  const facts = { ...(await readEpochBootFactsForConfig(input)), openRestore: null }
  const lost = lostPointerRefusal({ home: input.appHome, facts })
  if (lost !== null || facts.operation === null) return lost
  const { operationId } = facts.operation.payload
  const standing = standingAmong(facts, { appHome: input.appHome, floor }, facts.operation)
  if (standing === 'unchecked') return upgradeLeftUnfinished(floor, operationId)
  return standing === 'half-undone' ? rollbackLeftUnfinished(operationId) : null
}

/** What a command that uses the database knows of the installation. */
export interface InstallationInUse extends AskedInstallation {
  /** The setting (`UpgradeQuestion.endsUpgrades`); unset means on. */
  readonly autoEpochMigration?: boolean
}

/** For a command that only uses the database: it upgrades no installation, and it ends no upgrade. */
export async function admitInstallationInUse(input: InstallationInUse): Promise<void> {
  const facts = await readEpochBootFactsForConfig(input)
  const floor = upgradeFloorOf(input.schemaHistory)
  if (floor === null) {
    const guidance = epochInstallationGuidance(classifyEpochInstallation(facts))
    if (guidance) throw new Error(guidance)
    return
  }
  const refusal = installationRefusal(floor, {
    home: input.appHome,
    facts,
    endsUpgrades: input.autoEpochMigration !== false,
  })
  if (refusal) throw sourceVersionUnsupported(refusal)
}
