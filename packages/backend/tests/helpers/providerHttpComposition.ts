import { uncheckedOutcomes } from './jobOutcomes'
import { memoryWebhookDeliverySpool } from './applicationWorkFixture'
import { createApplicationWork } from '@/platform/background/applicationWork'
import { createFileSnapshotTracker } from '@/platform/persistence/fileSnapshots'
import { epoch2RuntimeTestPorts } from './epoch2RuntimePorts'
import {
  createCodeHistoryIndexCommands,
  createCodeHistoryQueryReader,
} from '@/modules/development-automation/composition/codeHistoryQueries'
import { readActiveEpochInstallation } from '@/modules/system-operations/composition/epochInstallation'
// RFC-392: exercise the passive HTTP injection boundary with complete session modules on both engines.
import { gateOperationDigests } from '@/modules/collaboration/composition/gateOperationDigests'
import { getLogicalSchemaContract, persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import {
  composeProviderAppComposition,
  type ProviderAppOwnerInput,
} from '@/bootstrap/daemonHttpComposition'
import { composeProviderAppDeps } from '@/bootstrap/httpRoutes'
import { createComposedApp } from '@/bootstrap/httpApplication'
import { composeApplicationConfigurationBinding } from '@/modules/system-operations/composition/applicationConfiguration'
import {
  composeDatabaseMigrationModule,
  createFileDatabaseConfiguration,
} from '@/modules/system-operations/composition/databaseMigration'
import { createFileDaemonRuntimeQueries } from '@/modules/system-operations/infrastructure/local/fileDaemonRuntimeQueries'
import { composeLocalExecutionAuthority } from '@/modules/system-operations/composition'
import { createRepositoryBatchImports } from '@/modules/source-control/composition'
import {
  composePortArtifactOperations,
  createFilePortArtifactContent,
} from '@/modules/task-execution/composition/portArtifacts'
import { join } from 'node:path'
import { standaloneSelections } from '@/bootstrap/standalone'
import type { DatabaseProvider } from '@/platform/persistence/databaseProviders'
import type { ProviderDatabaseHarness } from './eachProvider'
import {
  createProviderHttpApplication,
  type ProviderHttpApplicationInput,
} from './providerHttpApplication'
import { createFileSkillPackageContentReader } from '@/modules/resource-catalog/composition/resourcePackageRuntime'
import { createOidcLoginFlows } from '@/modules/identity-access/composition/routes'
import { NO_PROCESS_FACT_CHANGES } from '@/platform/contracts/processFactChanges'

export async function createProviderHttpCompositionFixture(
  harness: ProviderDatabaseHarness,
  input: ProviderHttpApplicationInput,
) {
  const application = await createProviderHttpApplication(harness, input)
  const configPath = input.configPath ?? join(application.appHome, 'config.json')
  const unexpected = async (): Promise<never> => {
    throw new Error('HTTP composition fixture does not migrate')
  }
  const databaseMigration = composeDatabaseMigrationModule({
    schemaHistory: persistenceSchemaBinding.history,
    contract: getLogicalSchemaContract(),
    gateOperationDigests,
    configuration: createFileDatabaseConfiguration(configPath),
    sqlitePath: join(application.appHome, 'db.sqlite'),
    operationsRoot: join(application.appHome, 'database-migrations'),
    generationPointerPath: join(application.appHome, 'database-generation.json'),
    admission: {
      freezeAndDrain: unexpected,
      reopenSqlite: unexpected,
      activatePostgresql: unexpected,
      openPostgresqlAdmission: unexpected,
    },
    // RFC-539: the fixture's migration snapshots count on a tracker of their own.
    fileSnapshots: createFileSnapshotTracker(),
    executionMode: 'inline',
  })
  const installation = await readActiveEpochInstallation(harness.db)
  await createCodeHistoryIndexCommands({
    db: harness.db,
    content: epoch2RuntimeTestPorts(harness.db).content,
    installation: installation.history,
  }).initialize()
  const codeHistory = createCodeHistoryQueryReader({
    db: harness.db,
    installation: installation.history,
  })
  return {
    ...application,
    compose(overrides: Partial<ProviderAppOwnerInput<DatabaseProvider>['modules']>) {
      const modules = { ...application.modules, ...overrides }
      // RFC-709 (design N6): a profile of its own per composed graph — its call-graph index cache is not the one the
      // application's workspace maintenance invalidates. None of this fixture's users drives call targets.
      const standalone = standaloneSelections({ appHome: application.appHome })
      const http = composeProviderAppComposition({
        processFactChanges: NO_PROCESS_FACT_CHANGES,
        // RFC-712: a work admission and spool of this composed graph's own (none of its users freezes it).
        applicationWork: createApplicationWork().work,
        webhookSpool: memoryWebhookDeliverySpool(),
        workspaceQueries: application.runtime.workspaceQueries,
        reviewRuns: application.runtime.reviewRuns,
        reviewChecks: application.runtime.reviewChecks,
        workflowEvaluations: application.runtime.workflowEvaluations,
        historyRestrictions: epoch2RuntimeTestPorts(harness.db).historyRestrictions,
        codeHistory,
        repositoryBatchImports: createRepositoryBatchImports(),
        // RFC-668: the application's own repo-import topic (its channel table subscribes on it).
        repoImportRealtime: application.realtimeTopics.repoImport,
        // RFC-669: the application's own task topic (the collaboration routes and the room publish there).
        taskRealtime: application.realtimeTopics.task,
        db: harness.db,
        token: input.token,
        // RFC-698: each composed HTTP graph gets its own OIDC login flow table.
        oidcLoginFlows: createOidcLoginFlows(),
        jobOutcomes: input.jobOutcomes ?? uncheckedOutcomes(),
        appHome: application.appHome,
        secretBox: application.secretBox,
        dbVersion: input.dbVersion,
        opencodeVersion: input.opencodeVersion ?? null,
        applicationConfiguration:
          input.applicationConfiguration ??
          composeApplicationConfigurationBinding({ kind: 'file', configPath }),
        executionAuthority: composeLocalExecutionAuthority(),
        // RFC-425: the test composition is a standalone deployment.
        deploymentKind: 'standalone',
        frontendMarker: null,
        databaseTelemetry: () => ({
          version: 1,
          provider: harness.applicationBinding.provider,
          poolWait: null,
        }),
        daemonRuntime: createFileDaemonRuntimeQueries({
          infoPath: join(application.appHome, '.daemon.info'),
        }),
        databaseMigration,
        portArtifacts: composePortArtifactOperations(
          createFilePortArtifactContent(application.appHome),
        ),
        integrationIdentityAccess: {
          ...modules.core.identityAccess,
          integrationTriggerResources:
            modules.scheduledTasks.scheduledTaskRuntime.integrationTriggerResources,
          taskExecutionResources: modules.taskExecution.resources,
        },
        modules,
        // RFC-431: the composition reads the standalone profile's selections; RFC-432: the session-scoped
        // package skill owner is built for this session.
        selections: {
          ...standalone,
          resourcePackageSkillArtifacts: standalone.resourcePackageSkillArtifacts({
            db: harness.db,
            appHome: application.appHome,
          }),
          // RFC-525: the package content the resource-package provider used to default to.
          resourcePackageSkillContent: createFileSkillPackageContentReader(
            application.appHome,
            harness.db,
          ),
        },
      })
      return {
        composition: http.composition,
        app: createComposedApp(composeProviderAppDeps(http.composition)),
      }
    },
  }
}
