// RFC-370 v2 §3.1 — the single deployment selection point.
//
// `AW_DEPLOYMENT_MODE` chooses the deployment explicitly (never inferred from
// whichever platform variables happen to be present); standalone is the
// default. A CrewStation-hosted instance runs the same start and migrate
// sequences with the hosted adapters selected here.
//
// RFC-427: the mode is read once, by `selectDeployment`; `migrate` and the two
// hosted verification commands are operations of the selected deployment, and
// an operation a deployment does not offer fails with one error type.
//
// RFC-739: what the mode may be, the refusal, and the steps of the hosted
// commands are system-operations'. The commands that need the converter load it
// when they run: no deployment reaches it at its start.
import { composeHostedDatabaseCommands } from '@/modules/system-operations/composition/databaseMigrateCommand'
import {
  readDeploymentMode,
  unavailableOperation,
} from '@/modules/system-operations/composition/deploymentMode'
import { composeCrewStationProfile, composeCrewStationRestoreNormalization } from './crewstation'
import type { Deployment, DeploymentKind } from './deploymentProfile'
import { getLogicalSchemaContract, persistenceSchemaBinding } from './persistenceSchema'
import { composeStandaloneProfile } from './standalone'

export type DeploymentMode = DeploymentKind

type DeploymentEnvironment = Readonly<Record<string, string | undefined>>

const DEPLOYMENTS: Readonly<Record<DeploymentMode, (env: DeploymentEnvironment) => Deployment>> = {
  standalone: standaloneDeployment,
  crewstation: crewStationDeployment,
}

/** The selected deployment; the only place that reads the deployment mode. */
export function selectDeployment(env: DeploymentEnvironment): Deployment {
  return DEPLOYMENTS[readDeploymentMode(env)](env)
}

function standaloneDeployment(): Deployment {
  return Object.freeze({
    kind: 'standalone',
    profile: async () => composeStandaloneProfile(),
    /** `agent-workflow migrate`: the local recovery path. */
    migrate: () => import('./migrate').then((command) => command.migrateCommand()),
    verifyDatabaseRestore: unavailableOperation('database restore verification', 'CrewStation'),
    verifyDatabaseMigration: unavailableOperation('database migration verification', 'CrewStation'),
  } satisfies Deployment)
}

/**
 * A hosted instance verifies its database while composing its profile, so
 * Settings are readable from it at the start of the shared boot sequence; the
 * verified runtime is then handed to that boot.
 */
function crewStationDeployment(env: DeploymentEnvironment): Deployment {
  const loadSwitchJob = () =>
    import('./epochSwitchProgram').then((program) => program.composeHostedSwitchJob(env))
  const databaseCommands = () =>
    composeHostedDatabaseCommands({
      contract: getLogicalSchemaContract(),
      liveSchema: persistenceSchemaBinding,
      env,
      normalization: composeCrewStationRestoreNormalization(),
      loadSwitchJob,
    })
  return Object.freeze({
    kind: 'crewstation',
    profile: () => composeCrewStationProfile(env),
    /** `agent-workflow migrate`: the platform's release migration Job. */
    migrate: () => databaseCommands().migrate(),
    verifyDatabaseRestore: () => databaseCommands().verifyRestore(),
    verifyDatabaseMigration: () => loadSwitchJob().then((job) => job.verify()),
  } satisfies Deployment)
}
