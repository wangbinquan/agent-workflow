// RFC-393: type-only contracts shared by the daemon startup sequence and session graph.
import type { DeploymentKind, DeploymentSessionSelections } from './deploymentProfile'
import type { DatabaseProvider } from '@/platform/persistence/databaseProviders'
import type { AuthRuntime } from '@/modules/identity-access/composition'
import type { DatabaseSourceWriteWindow } from '@/platform/contracts/databaseSourceWriteWindow'
import type { composeTaskLaunchConfiguration } from '@/modules/task-execution/composition/launchConfiguration'
import type { ApplicationConfigurationQueries } from '@/modules/system-operations/public/queries'
import type { SecretBox } from '@/platform/contracts/secretBox'
import type { loadConfig } from '@/platform/configuration/fileConfiguration'
import type { DaemonStartupLease } from '@/modules/system-operations/composition'
import type { createLogger } from '@/platform/logging/logger'
import type { ResolvedDatabaseProviderRuntime } from '@/platform/persistence/databaseProviderRuntime'
import type { composeDatabaseMigrationModule } from '@/modules/system-operations/composition/databaseMigration'
import type { DaemonProviderListenerRuntimeSession } from './daemonProviderRuntimeRouter'
import type { DaemonProviderSessionLifecycleInput } from './daemonProviderSession'
import type { DaemonRuntimeQueries } from '@/modules/system-operations/public/queries'
import type { DaemonApplicationInput } from './daemonApplication'
import type { DaemonJobOutcomes } from './daemonJobOutcomes'

type DatabaseMigrationAdmission = Parameters<typeof composeDatabaseMigrationModule>[0]['admission']

/** RFC-359 W3-T16：两个 provider 的会话装配器共用的输入——`startCommand` 只准备这一份。 */
export interface DaemonProviderSessionComposeInput extends DeploymentSessionSelections {
  readonly requiredProvider: DatabaseProvider | null
  /** RFC-425: the deployment kind and SPA marker of the selected profile. */
  readonly deploymentKind: DeploymentKind
  readonly frontendMarker: string | null
  readonly provider: ResolvedDatabaseProviderRuntime
  readonly lifecycle: DaemonProviderSessionLifecycleInput
  readonly config: ReturnType<typeof loadConfig>
  readonly configuration: ApplicationConfigurationQueries
  readonly taskLaunchConfiguration: ReturnType<typeof composeTaskLaunchConfiguration>
  readonly daemonRuntime: DaemonRuntimeQueries
  readonly token: string
  readonly secretBox: SecretBox
  /** RFC-698: the daemon's OIDC login flow table; both provider sessions of one daemon start receive the same one. */
  readonly oidcLoginFlows: DaemonApplicationInput['oidcLoginFlows']
  /** RFC-747: what of the background work keeps failing; both provider sessions of one daemon start count in the same one. */
  readonly jobOutcomes: DaemonJobOutcomes
  /** Reported when a background handle fails to start on activation. */
  readonly onExecutionActivationFailure: (error: unknown) => void
  readonly dbVersion: number
  readonly migrationAdmission: DatabaseMigrationAdmission
  readonly sourceWriteWindow: DatabaseSourceWriteWindow
  readonly log: ReturnType<typeof createLogger>
  readonly lock: DaemonStartupLease
  readonly migrationsFolder: string
  readonly digitalEmployeeTypePackageDriftPolicy: 'draft-overlay' | 'reject'
}

export interface ComposedDaemonProviderSession {
  readonly application: {
    readonly core: {
      readonly authRuntime: Pick<AuthRuntime, 'isBootstrapRequired'>
    }
  }
  readonly session: DaemonProviderListenerRuntimeSession
}
