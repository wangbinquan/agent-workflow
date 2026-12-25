// RFC-739: the offline database switch as `bootstrap/epochSwitchProgram.ts` assembles it, for a home a test made (the
// program itself takes its home and its environment from the process), or with the schema of a harness.
import { composeEpochSwitchMaterial } from '@/bootstrap/conversionRules'
import { classifyRestoreArtifact } from '@/bootstrap/epochSwitchProgram'
import { createEpochSwitchApplication } from '@/modules/system-operations/application/epochSwitch/application'
import type { EpochSwitchApplicationWithWithdrawal } from '@/modules/system-operations/application/epochSwitch/session'
import { parseHostedEpochJob } from '@/modules/system-operations/application/epochSwitch/hostedJob'
import {
  createRestoreArtifactVerifier,
  type RestoreArtifactVerifier,
} from '@/modules/system-operations/composition'
import {
  composeAutomaticEpochUpgrade,
  createAutoUpgradeSessionLock,
  type AutomaticEpochUpgradeInput,
  type EpochSwitchMaterial,
} from '@/modules/system-operations/composition/epochMigration'
import {
  composeHostedEpochSwitchDependencies,
  type HostedEpochSwitchOptions,
} from '@/modules/system-operations/composition/hostedEpochSwitch'
import {
  composeLocalEpochSwitchDependencies,
  type LocalEpochSwitchOptions,
} from '@/modules/system-operations/composition/localEpochSwitch'
import type { HostedSwitchPlatform } from '@/modules/system-operations/infrastructure/crewstation/epochSwitchControl'
import type { AutoUpgradeConclusion } from '@/modules/system-operations/public/types'
import type { PostgresqlCatalogArtifact } from '@/platform/persistence/schema/history/catalog'
import type { HistoryVersion } from '@/platform/persistence/schema/history/types'

/** What this release brings to a switch, converting into the head and the catalogs of a harness instead of its own. */
export function harnessSwitchMaterial(harness: {
  readonly head: HistoryVersion
  readonly catalogs: readonly PostgresqlCatalogArtifact[]
}): EpochSwitchMaterial {
  const material = composeEpochSwitchMaterial()
  return {
    ...material,
    schemaHistory: { ...material.schemaHistory, head: () => harness.head },
    postgresqlCatalogs: () => harness.catalogs,
  }
}

const notAsked = async (): Promise<never> => {
  throw new Error('the platform of this test was not expected to be asked')
}

/**
 * CrewStation, for a hosted switch of a test. It confirms every freeze, still points at the source, and has neither a backup
 * nor an object to give; what a test looks at it replaces.
 */
export function hostedPlatform(
  given: Pick<HostedSwitchPlatform, 'artifacts'> & Partial<HostedSwitchPlatform>,
): HostedSwitchPlatform {
  return {
    sourceBornOnPostgresql: false,
    verifyFreeze: async () => true,
    control: {
      async prepared() {},
      observe: async () => ({ pointsAt: 'source', pointerDigest: null }),
      async rollback() {},
    },
    downloadBackup: notAsked,
    objects: { stat: notAsked, open: notAsked },
    ...given,
  }
}

/**
 * What the job of a hosted switch works with, before anything is asked of it: two databases of a real server, and the
 * platform of the test. The caller closes it.
 */
export function hostedSwitchParts(given: {
  readonly sourceUrl: string
  readonly targetUrl: string
  readonly scratchRoot: string
  readonly platform: HostedSwitchPlatform
  readonly progress?: HostedEpochSwitchOptions['progress']
  readonly env?: Readonly<Record<string, string>>
}): ReturnType<typeof composeHostedEpochSwitchDependencies> {
  return composeHostedEpochSwitchDependencies(
    composeEpochSwitchMaterial(),
    parseHostedEpochJob({
      CS_DATABASE_MIGRATION_OPERATION_ID: 'dbm_e2_hosted_on_a_server',
      CS_DATABASE_MIGRATION_SOURCE_GENERATION: 'dbg_hosted_source',
      CS_DATABASE_MIGRATION_SOURCE_URL: given.sourceUrl,
      CS_DATABASE_MIGRATION_TARGET_URL: given.targetUrl,
      CS_DATABASE_MIGRATION_SCRATCH_ROOT: given.scratchRoot,
      ...given.env,
    }),
    { platform: given.platform, progress: given.progress },
  )
}

type OperatedSwitch = Pick<LocalEpochSwitchOptions, 'appHome' | 'config' | 'env'> &
  Partial<LocalEpochSwitchOptions>

/** A switch that an operator runs in the home of a test, with nobody to report to; what else a test needs, it names. */
export function operatedSwitch(given: OperatedSwitch): LocalEpochSwitchOptions {
  return {
    automatic: null,
    autoUpgradeRecords: undefined,
    retainedDatabases: undefined,
    progress: undefined,
    ...given,
  }
}

/** `db migration …` in the home of a test. */
export function localEpochSwitch(given: OperatedSwitch): EpochSwitchApplicationWithWithdrawal {
  return createEpochSwitchApplication(
    composeLocalEpochSwitchDependencies(composeEpochSwitchMaterial(), operatedSwitch(given)),
  )
}

/** `db migration auto` in the home of a test. */
export function automaticUpgradeOf(
  input: Pick<AutomaticEpochUpgradeInput, 'appHome' | 'env'> &
    Partial<Pick<AutomaticEpochUpgradeInput, 'createSessionLock'>>,
): Promise<AutoUpgradeConclusion> {
  return composeAutomaticEpochUpgrade(composeEpochSwitchMaterial(), {
    createSessionLock: createAutoUpgradeSessionLock,
    ...input,
  })({})
}

/** The question `restore` asks first: which epoch is this backup from? */
export function epochOfBackup(
  artifact: string,
  request: {
    readonly operation?: 'restore' | 'stage'
    readonly skipIntegrityCheck?: boolean
    readonly artifactVerifier?: RestoreArtifactVerifier
  } = {},
): Promise<'epoch1' | 'epoch2'> {
  return classifyRestoreArtifact({
    artifact,
    operation: request.operation ?? 'restore',
    skipIntegrityCheck: request.skipIntegrityCheck === true,
    artifactVerifier: request.artifactVerifier ?? createRestoreArtifactVerifier(),
  })
}
