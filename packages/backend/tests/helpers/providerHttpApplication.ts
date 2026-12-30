import { uncheckedOutcomes } from './jobOutcomes'
import { createFileSnapshotTracker } from '@/platform/persistence/fileSnapshots'
import {
  attachSkillBootAvailability,
  skillBootAvailabilityOf,
} from '@/modules/resource-catalog/infrastructure/skills/skillBootAvailability'
import type { TaskExecutionPermitRegistry } from '@/modules/task-execution/application/ports/taskExecutionPermits'
import type { ChildTaskBudgetRuntime } from '@/modules/task-execution/infrastructure/childBudget'
import { registerProviderFixtureCleanup } from './providerFixtureCleanup'
// RFC-392: every HTTP fixture enters the same application graph and owns its finite lifetime.
import { gateOperationDigests } from '@/modules/collaboration/composition/gateOperationDigests'
import { getLogicalSchemaContract, persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import { afterEach } from 'bun:test'
import { existsSync, readFileSync, rmSync, writeFileSync, mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createSecretBoxFromKey } from '@/platform/crypto/secretBox'
import type { SecretBox } from '@/platform/contracts/secretBox'
import { ALWAYS_WRITABLE_DATABASE_SOURCE } from '@/platform/contracts/databaseSourceWriteWindow'
import { createOidcLoginFlows } from '@/modules/identity-access/composition/routes'
import {
  composeDaemonApplication,
  type DaemonApplication,
  type DaemonApplicationInput,
  type DaemonApplicationTestSeams,
  type UnstartedApplicationScope,
} from '@/bootstrap/daemonApplication'
import { NotApplicable } from '@/bootstrap/daemonLifecycleProgram'
import {
  invalidateReadConfigCache,
  loadConfig,
  saveConfigRaw,
} from '@/platform/configuration/fileConfiguration'
import {
  composeDatabaseMigrationModule,
  createFileDatabaseConfiguration,
  type DatabaseMigrationModule,
} from '@/modules/system-operations/composition/databaseMigration'
import { createFileDaemonRuntimeQueries } from '@/modules/system-operations/infrastructure/local/fileDaemonRuntimeQueries'
import {
  composeApplicationConfigurationBinding,
  type ApplicationConfigurationBinding,
} from '@/modules/system-operations/composition/applicationConfiguration'
import { composeTaskLaunchConfiguration } from '@/modules/task-execution/composition/launchConfiguration'
import type { ApplicationConfigurationQueries } from '@/modules/system-operations/public/queries'
import type { DatabaseRuntimeTelemetry } from '@agent-workflow/shared'
import { createLogger } from '@/platform/logging/logger'
import { composeLocalMcpDiagnostics } from '@/modules/resource-catalog/composition/localMcpDiagnostics'
import { standaloneSelections } from '@/bootstrap/standalone'
import type { DeploymentSelections } from '@/bootstrap/deploymentProfile'
import { composeLocalDevelopmentPurposes } from '@/bootstrap/developmentPurposeRoot'
import type { McpDiagnosticsRuntime } from '@/modules/resource-catalog/composition/mcpDiagnostics'
import type { ProviderDatabaseHarness, ProviderApplicationBinding } from './eachProvider'
import type { WebhookDispatcher } from '@/modules/integration/application/ports/webhookDispatcher'
import type { MrTerminalControl } from '@/modules/integration/application/ports/mrTerminalControl'

// RFC-431: the application starts from the standalone profile's selections; a case overrides any of them.
export type ProviderHttpApplicationInput = Pick<DaemonApplicationInput, 'token' | 'dbVersion'> &
  Partial<
    Pick<
      DaemonApplicationInput,
      | 'recoveredExecutionTaskIds'
      | 'taskArchive'
      | 'employeePrograms'
      | 'employeeInputArtifacts'
      | 'pluginInstaller'
      | 'runtimeInventoryContent'
      | 'taskRunSelection'
      | 'workspaceExcludeProfiles'
      | 'evidenceArtifacts'
      | 'resourcePackagePluginArtifacts'
      | 'workspaceContent'
      | 'workspaceUploads'
      | 'workspaceReads'
      | 'repositoryCandidateEffects'
      | 'employeeCaseWorkspaceEffects'
      | 'repositoryBaselines'
      | 'verificationCommands'
      | 'actionWorkspaceEffects'
      | 'conflictMergeWorkspaceEffects'
      | 'daemonRuntime'
      | 'maintenanceStatus'
      | 'executionAuthority'
      // RFC-698: a case hands one table to two applications (the provider-switch shape); otherwise each gets its own.
      | 'oidcLoginFlows'
      // RFC-747: as above; a case that looks at what was counted hands in the counting object.
      | 'jobOutcomes'
    >
  > &
  Omit<
    DaemonApplicationTestSeams,
    'workflowRuntime' | 'webhookDispatcher' | 'webhookTerminalControl'
  > & {
    /** RFC-737: these two seams are factories; a case gives the instance and the helper states the factory. */
    readonly webhookDispatcher?: WebhookDispatcher
    readonly webhookTerminalControl?: MrTerminalControl
    /**
     * RFC-432: these deployment selections are session factories; a case gives the session value and the helper
     * states it as the factory (a closure, as the hosted profile does).
     */
    readonly contentStore?: ReturnType<DaemonApplicationInput['contentStore']>
    readonly skillContent?: ReturnType<DaemonApplicationInput['skillContent']>
    readonly reviewArtifacts?: ReturnType<DaemonApplicationInput['reviewArtifacts']>
    readonly resourcePackageSkillArtifacts?: ReturnType<
      DaemonApplicationInput['resourcePackageSkillArtifacts']
    >
    /**
     * RFC-709: the profile selections the application starts from. A case hands one profile's selections to several
     * applications — the shape of a daemon's source and candidate sessions, which spread the same `profile.selections`
     * and so share its host state (`hostState`) and the adapters that close over it; otherwise each application states
     * its own `standaloneSelections` (a profile per application).
     */
    readonly deploymentSelections?: DeploymentSelections
    /** A case may select single purposes; the others stay local, over the case's evidence store. */
    readonly developmentPurposes?: Partial<DaemonApplicationInput['developmentPurposes']>
    readonly requiredProvider?: DaemonApplicationInput['requiredProvider']
    readonly appHome?: string
    readonly configPath?: string
    readonly configuration?: ApplicationConfigurationQueries
    readonly applicationConfiguration?: ApplicationConfigurationBinding
    readonly secretBox?: SecretBox
    readonly databaseMigration?: DatabaseMigrationModule
    readonly databaseTelemetry?: () => DatabaseRuntimeTelemetry
    readonly workflowExactOperationHook?: NonNullable<
      DaemonApplicationTestSeams['workflowRuntime']
    >['workflowExactOperationHook']
    /** Configuration fields written before finite application initialization. */
    readonly config?: Readonly<Record<string, unknown>>
    /** RFC-712: the source write window a provider-switch case wires to its migration admission. */
    readonly sourceWriteWindow?: DaemonApplicationInput['sourceWriteWindow']
    /**
     * Why this application's task work may go on after a case. The default is that it may not: the disposal ends it
     * (`endTaskWork`) and `tests/setup.ts` checks after every case that none is left (`leftTaskWork`). A launch answers
     * while its drive goes on, and files of one shared process hand the same PostgreSQL pool to each other, so a drive left
     * running sends its statements into the next file's recording (nightly 52192403478). A case that states a reason here
     * gets neither; it ends the work itself, before its database goes to the next file.
     */
    readonly taskWorkGoesOnBecause?: string
  }

export interface ProviderHttpApplication extends Pick<
  DaemonApplication,
  | 'app'
  | 'core'
  | 'modules'
  | 'runtime'
  | 'operations'
  | 'lifecycleSteps'
  | 'webSocket'
  | 'realtimeTopics'
  | 'applicationWork'
> {
  readonly appHome: string
  readonly secretBox: SecretBox
  readonly executionPermits: TaskExecutionPermitRegistry
  /** RFC-533: the session's child-task budget (the settings hot apply's third receiver). */
  readonly childTaskBudget: ChildTaskBudgetRuntime
  /** RFC-536: the application configuration's applied listeners (saving the settings notifies them). */
  readonly configApplied: ApplicationConfigurationBinding['listeners']
  readonly processConcurrencyScope: object
  readonly repositoryWorkspaceStore: DaemonApplication['core']['repositoryWorkspaceStore']
  readonly taskExecutionReadModels: DaemonApplication['runtime']['taskExecution']['readModels']
  readonly collaborationContext: DaemonApplication['runtime']['collaborationContext']
  readonly identityAccess: DaemonApplication['core']['identityAccess']
  readonly tokenCallAudit: DaemonApplication['core']['tokenCallAudit']
  readonly taskExecution: Readonly<{
    provider: ProviderApplicationBinding['provider']
    selected: DaemonApplication['runtime']['taskExecution']
    workspace: DaemonApplication['runtime']['workspaceMaintenance']
  }>
  dispose(): Promise<void>
}

/** What a composition under test may use of its owner: work the owner waits for, and the runtime tests it ends. */
export interface UnstartedCompositionScope extends UnstartedApplicationScope {
  readonly trackReady: <T>(ready: Promise<T>) => Promise<T>
}

/** Await finite module initialization and dispose only application-owned services. */
export async function composeUnstartedApplication<T extends object>(
  compose: (scope: UnstartedCompositionScope) => T | Promise<T>,
): Promise<T & { readonly dispose: () => Promise<void> }> {
  const initializations: Promise<unknown>[] = []
  const runtimeTests: McpDiagnosticsRuntime[] = []
  let disposal: Promise<void> | undefined
  const dispose = (): Promise<void> => {
    disposal ??= (async () => {
      const outcomes = await Promise.allSettled(runtimeTests.map((service) => service.dispose()))
      const failures = outcomes.flatMap((outcome) =>
        outcome.status === 'rejected' ? [outcome.reason] : [],
      )
      if (failures.length === 1) throw failures[0]
      if (failures.length > 1) throw new AggregateError(failures, 'application disposal failed')
    })()
    return disposal
  }
  const scope = Object.freeze<UnstartedCompositionScope>({
    trackReady<TReady>(ready: Promise<TReady>): Promise<TReady> {
      initializations.push(ready)
      // Composition can fail before reaching its readiness await.
      void ready.catch(() => {})
      return ready
    },
    createMcpRuntimeTests(deps) {
      const service = composeLocalMcpDiagnostics(deps)
      runtimeTests.push(service)
      return service
    },
  })
  try {
    const application = await compose(scope)
    const outcomes = await Promise.allSettled(initializations)
    const failures = outcomes.flatMap((outcome) =>
      outcome.status === 'rejected' ? [outcome.reason] : [],
    )
    if (failures.length === 1) throw failures[0]
    if (failures.length > 1) throw new AggregateError(failures, 'application initialization failed')
    return Object.freeze({ ...application, dispose })
  } catch (error) {
    // All finite initialization finishes before owned services are disposed.
    await Promise.allSettled(initializations)
    try {
      await dispose()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'application composition and disposal failed')
    }
    throw error
  }
}

/** The steps of a daemon's start without which its routes cannot answer, in the start's own order. */
const READY_TO_ANSWER = [
  'daemon-identity',
  'event-catalog',
  'employee-tool-catalog',
  'employee-authoring-ready',
] as const

/**
 * An application whose routes can answer: composed as the daemon composes it, then taken through the few steps of the start
 * that its catalogs need. Nothing recovers, seeds or runs in the background.
 */
export async function composeReadyApplication(
  input: DaemonApplicationInput,
  scope: UnstartedCompositionScope,
): Promise<DaemonApplication> {
  const application = await composeDaemonApplication(input, { kind: 'unstarted', scope })
  for (const id of READY_TO_ANSWER) {
    const step = application.lifecycleSteps[id]
    if (step !== NotApplicable) await scope.trackReady(Promise.resolve(step()))
  }
  return application
}

/** Borrow a harness binding; the harness retains ownership of its database. */
export function createProviderHttpApplication(
  harness: ProviderDatabaseHarness,
  input: ProviderHttpApplicationInput,
): Promise<ProviderHttpApplication> {
  return createProviderHttpApplicationFromBinding(harness.applicationBinding, input)
}

type TaskWorkOwner = Pick<DaemonApplication, 'runtime' | 'applicationWork'>

/** The opened applications whose task work is checked after each case; a disposed one is checked once more, then dropped. */
const checkedApplications = new Map<TaskWorkOwner, { disposed: boolean }>()

const TASK_WORK_END_MS = 10_000

/**
 * End the task work of an application by the means its daemon's shutdown has: refuse further claims, abort the attached
 * drives and wait until each has given its owner row back; then close the work admission, which aborts the work that can
 * stop early (an intent turn, a mission drive, a batch import), and wait for all it had admitted. A shutdown closes the
 * admission first and so skips the workspace finalization a drive sends after giving its owner row back; here the drives end
 * first, so the finalization still runs and is waited for.
 */
async function endTaskWork(application: TaskWorkOwner): Promise<void> {
  const deadline = Date.now() + TASK_WORK_END_MS
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      application.runtime.taskExecution.background.stop(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, TASK_WORK_END_MS)
      }),
    ])
  } finally {
    clearTimeout(timer)
    application.applicationWork.close('daemon-shutdown')
  }
  await application.applicationWork.drain(deadline)
  const left = await taskWorkOf(application)
  if (left.length > 0)
    throw new Error(
      `task work did not end within ${TASK_WORK_END_MS} ms of the disposal: ${left.join(', ')}`,
    )
}

/** The running task drives and admitted work of an application, each by its name. */
async function taskWorkOf({ runtime, applicationWork }: TaskWorkOwner): Promise<string[]> {
  const drives = runtime.taskExecution.executionModule.runtimeRegistry
    .activeTokens()
    .map(({ taskId }) => `drive of task ${taskId}`)
  const work = await applicationWork.drain(Date.now())
  return work.drained
    ? drives
    : [...drives, ...Object.entries(work.inFlight).map(([kind, count]) => `${count} ${kind}`)]
}

/**
 * The task work that still runs after a case, over every application this fixture opened without a stated reason. It looks
 * at the applications themselves and not at whether their disposal ran, so a case whose ending is lost turns red here, where
 * it launched, instead of in whichever file follows it in the process. An application nobody disposed is asked again after
 * every later case of the process and keeps those red too, until its work has ended.
 */
async function leftTaskWork(): Promise<string[]> {
  const left: string[] = []
  for (const [application, { disposed }] of [...checkedApplications]) {
    left.push(...(await taskWorkOf(application)))
    if (disposed) checkedApplications.delete(application)
  }
  return left
}

// Self-register with `packages/backend/tests/setup.ts`, whose hooks run after every hook of the file itself. An `afterEach`
// here would reach only the first importing file of a process that shares its modules between files.
const SETUP_AFTER_EACH_HOOKS_KEY = Symbol.for('agent-workflow.backendTestSetup.afterEachHooks')
{
  const holder = globalThis as Record<PropertyKey, unknown>
  const hooks = (holder[SETUP_AFTER_EACH_HOOKS_KEY] ??= []) as {
    name: string
    leftRunning?(): Promise<readonly string[]>
  }[]
  if (!hooks.some(({ name }) => name === 'providerHttpApplicationTaskWork'))
    hooks.push({ name: 'providerHttpApplicationTaskWork', leftRunning: leftTaskWork })
}

/** Direct fixtures register this lifetime before their database cleanup hooks. */
export function registerProviderHttpApplicationLifetime() {
  const applications: ProviderHttpApplication[] = []
  afterEach(async () => {
    const outcomes = await Promise.allSettled(
      applications
        .splice(0)
        .reverse()
        .map((app) => app.dispose()),
    )
    const failures = outcomes.flatMap((outcome) =>
      outcome.status === 'rejected' ? [outcome.reason] : [],
    )
    if (failures.length > 0) throw new AggregateError(failures, 'HTTP fixture disposal failed')
  })
  return async (binding: ProviderApplicationBinding, input: ProviderHttpApplicationInput) => {
    const application = await createProviderHttpApplicationFromBinding(binding, input)
    applications.push(application)
    return application
  }
}

/** One composition call for SQLite and PostgreSQL, including former direct HTTP fixtures. */
export async function createProviderHttpApplicationFromBinding(
  binding: ProviderApplicationBinding,
  input: ProviderHttpApplicationInput,
): Promise<ProviderHttpApplication> {
  const { taskWorkGoesOnBecause } = input
  if (taskWorkGoesOnBecause?.trim() === '')
    throw new Error('taskWorkGoesOnBecause must say why the task work goes on after the case')
  const ownedHome =
    input.appHome === undefined ? mkdtempSync(join(tmpdir(), 'aw-http-application-')) : undefined
  const appHome = input.appHome ?? ownedHome!
  const configPath = input.configPath ?? join(appHome, 'config.json')
  const originalConfig = existsSync(configPath) ? readFileSync(configPath) : null
  let application: Awaited<ReturnType<typeof compose>> | undefined
  let disposal: Promise<void> | undefined
  const dispose = (): Promise<void> => {
    disposal ??= (async () => {
      try {
        try {
          if (application !== undefined && taskWorkGoesOnBecause === undefined)
            await endTaskWork(application)
        } finally {
          await application?.dispose()
        }
      } finally {
        // RFC-711: the owner heartbeats are the application's driver lifecycle's (no process-wide reset reaches them); a
        // driver still attached when the case ends must not keep heartbeating into later cases of a pooled batch.
        application?.runtime.taskExecution.driverLifecycle.stop()
        application?.core.identityAccess.shutdown()
        // RFC-652: the application attached its session's skill boot availability to `binding.db` (RFC-548 per-database
        // state). The PostgreSQL harness reuses one client per file, so hand the handle back its ungated default — a gate
        // this application activated must not reach the next case, and a case that forgot to attach must not pass on one
        // engine only. Attaching the current instance and calling the detach at once restores the default. A case that
        // wants its own instance attaches it after opening the application (opening replaces whatever was attached).
        if (application !== undefined)
          attachSkillBootAvailability(binding.db, skillBootAvailabilityOf(binding.db))()
        if (originalConfig === null) rmSync(configPath, { force: true })
        else writeFileSync(configPath, originalConfig)
        invalidateReadConfigCache(configPath)
        if (ownedHome !== undefined) rmSync(ownedHome, { recursive: true, force: true })
        const checked = application === undefined ? undefined : checkedApplications.get(application)
        if (checked !== undefined) checked.disposed = true
      }
    })()
    return disposal
  }
  const compose = (graphInput: DaemonApplicationInput) =>
    composeUnstartedApplication((scope) => composeReadyApplication(graphInput, scope))
  try {
    const config = {
      ...loadConfig(configPath),
      ...input.config,
      database:
        binding.provider === 'sqlite' ? { provider: 'sqlite' as const } : binding.databaseConfig,
    }
    saveConfigRaw(configPath, config)
    const unexpectedAdmission = async (): Promise<never> => {
      throw new Error('provider HTTP fixture does not implement daemon migration admission')
    }
    const databaseMigration =
      input.databaseMigration ??
      composeDatabaseMigrationModule({
        schemaHistory: persistenceSchemaBinding.history,
        contract: getLogicalSchemaContract(),
        gateOperationDigests,
        admission: {
          freezeAndDrain: unexpectedAdmission,
          reopenSqlite: unexpectedAdmission,
          activatePostgresql: unexpectedAdmission,
          openPostgresqlAdmission: unexpectedAdmission,
        },
        sqlitePath: join(appHome, 'db.sqlite'),
        operationsRoot: join(appHome, 'database-migrations'),
        generationPointerPath: join(appHome, 'database-generation.json'),
        configuration: createFileDatabaseConfiguration(configPath),
        // RFC-539: the test application's migration snapshots count on a tracker of their own.
        fileSnapshots: createFileSnapshotTracker(),
        executionMode: 'inline',
      })
    const applicationConfiguration =
      input.applicationConfiguration ??
      composeApplicationConfigurationBinding({
        kind: 'file',
        configPath,
        ...(input.configuration === undefined ? {} : { queries: input.configuration }),
      })
    const taskLaunchConfiguration = composeTaskLaunchConfiguration(applicationConfiguration.queries)
    const secretBox = input.secretBox ?? createSecretBoxFromKey(Buffer.alloc(32, 29))
    const provider =
      binding.provider === 'sqlite'
        ? {
            provider: 'sqlite' as const,
            telemetry:
              input.databaseTelemetry ??
              (() => ({ version: 1 as const, provider: 'sqlite' as const, poolWait: null })),
          }
        : {
            provider: 'postgresql' as const,
            runtime: binding.runtime,
            telemetry: input.databaseTelemetry ?? binding.runtime.telemetry,
          }
    const {
      buildScheduleLaunch,
      schedulerDriver,
      runtimeDiagnosticTestDependencies,
      webhookDispatcher,
      mcpRuntimeTestDependencies,
      mcpProbeOptions,
      intentTestDependencies,
      opencodeVersion,
      codeHostFetch,
      webhookTerminalControl,
      systemOperations,
      workflowExactOperationHook,
      legacyDaemonTestAccess,
      contentStore,
      skillContent,
      reviewArtifacts,
      resourcePackageSkillArtifacts,
      oidcLoginFlows,
      jobOutcomes,
      deploymentSelections,
      taskWorkGoesOnBecause: _taskWorkGoesOnBecause,
      ...selections
    } = input
    const standalone = deploymentSelections ?? standaloneSelections({ appHome })
    // A case that selects its own evidence store stands for a deployment with a single store, as the
    // hosted profile is: the local purposes stage into it and graph-development artifacts share it.
    const localPurposes =
      selections.evidenceArtifacts === undefined
        ? standalone.developmentPurposes
        : composeLocalDevelopmentPurposes({
            appHome,
            evidenceArtifacts: selections.evidenceArtifacts,
          })
    application = await compose({
      ...standalone,
      ...(selections.evidenceArtifacts === undefined
        ? {}
        : { graphDevelopmentArtifacts: selections.evidenceArtifacts }),
      ...selections,
      ...(contentStore === undefined ? {} : { contentStore: () => contentStore }),
      ...(skillContent === undefined ? {} : { skillContent: () => skillContent }),
      ...(reviewArtifacts === undefined ? {} : { reviewArtifacts: () => reviewArtifacts }),
      ...(resourcePackageSkillArtifacts === undefined
        ? {}
        : { resourcePackageSkillArtifacts: () => resourcePackageSkillArtifacts }),
      developmentPurposes: {
        requirement: selections.developmentPurposes?.requirement ?? localPurposes.requirement,
        pipeline: selections.developmentPurposes?.pipeline ?? localPurposes.pipeline,
        approval: selections.developmentPurposes?.approval ?? localPurposes.approval,
      },
      requiredProvider: input.requiredProvider ?? null,
      digitalEmployeeTypePackageDriftPolicy: 'reject',
      recoveryProof: async () => {
        throw new Error('provider HTTP fixture recovers no predecessor')
      },
      // RFC-425: the test application is a standalone deployment.
      deploymentKind: 'standalone',
      frontendMarker: null,
      db: binding.db,
      provider,
      config,
      secretBox,
      // RFC-698: as the daemon start does, one OIDC login flow table per daemon — here, per application.
      oidcLoginFlows: oidcLoginFlows ?? createOidcLoginFlows(),
      jobOutcomes: jobOutcomes ?? uncheckedOutcomes(),
      databaseMigration,
      appHome,
      configPath,
      dbPath: join(appHome, 'db.sqlite'),
      lockPath: join(appHome, '.daemon.lock'),
      // RFC-524: a case's own runtime query wins (it rides in with `...selections` above); otherwise the file query over
      // the scope's info file — what the HTTP composition used to build when none was given.
      daemonRuntime:
        selections.daemonRuntime ??
        createFileDaemonRuntimeQueries({ infoPath: join(appHome, '.daemon.info') }),
      log: createLogger('daemon'),
      applicationConfiguration,
      taskLaunchConfiguration,
      sourceWriteWindow: input.sourceWriteWindow ?? ALWAYS_WRITABLE_DATABASE_SOURCE,
      testSeams: {
        buildScheduleLaunch,
        schedulerDriver,
        runtimeDiagnosticTestDependencies,
        ...(webhookDispatcher === undefined ? {} : { webhookDispatcher: () => webhookDispatcher }),
        mcpRuntimeTestDependencies,
        mcpProbeOptions,
        intentTestDependencies,
        opencodeVersion,
        codeHostFetch,
        ...(webhookTerminalControl === undefined
          ? {}
          : { webhookTerminalControl: () => webhookTerminalControl }),
        systemOperations,
        workflowRuntime: { workflowExactOperationHook },
        // RFC-651: a case's own value, else the fixture binding's, else a 'ready' fixture's.
        // RFC-651: case value, then the binding's (the harness derives it from `options.bootstrap`), then 'ready': a
        // hand-built binding without it is over `createInMemoryDb()`; one over a 'required' database must pass false.
        legacyDaemonTestAccess: legacyDaemonTestAccess ?? binding.legacyDaemonTestAccess ?? true,
      },
    })
    if (taskWorkGoesOnBecause === undefined)
      checkedApplications.set(application, { disposed: false })
    registerProviderFixtureCleanup(binding.db, dispose)
    const { core, runtime } = application
    return Object.freeze({
      app: application.app,
      // RFC-649: the application's WebSocket adapter (its connection instance is what write points revalidate).
      webSocket: application.webSocket,
      // RFC-668: the application's realtime topics (its publishers and its channel table share them).
      realtimeTopics: application.realtimeTopics,
      // RFC-712: the application's work admission (a provider-switch case closes and drains it).
      applicationWork: application.applicationWork,
      appHome,
      secretBox,
      core,
      runtime,
      modules: application.modules,
      operations: application.operations,
      lifecycleSteps: application.lifecycleSteps,
      executionPermits: runtime.taskExecutionModules.executionPermits,
      childTaskBudget: runtime.taskExecutionModules.childTaskBudget,
      configApplied: applicationConfiguration.listeners,
      processConcurrencyScope: runtime.taskExecutionModules.processConcurrencyScope,
      repositoryWorkspaceStore: core.repositoryWorkspaceStore,
      taskExecutionReadModels: runtime.taskExecution.readModels,
      collaborationContext: runtime.collaborationContext,
      identityAccess: core.identityAccess,
      tokenCallAudit: core.tokenCallAudit,
      taskExecution: Object.freeze({
        provider: binding.provider,
        selected: runtime.taskExecution,
        workspace: runtime.workspaceMaintenance,
      }),
      dispose,
    })
  } catch (error) {
    try {
      await dispose()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'HTTP fixture composition and cleanup failed')
    }
    throw error
  }
}
