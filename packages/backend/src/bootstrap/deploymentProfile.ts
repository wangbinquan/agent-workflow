import type { ContentStore as ImportedContentStore } from '@/platform/content/contentStore'
// RFC-394: deployment contracts are declared once, independently of the startup sequence.
import type { TaskInputFiles } from '@/modules/task-execution/composition/crewstationTaskInputFiles'
import type { TaskRecoveryDeploymentSelection } from '@/modules/task-execution/composition/taskRecoverySelection'
import type { PostgresqlBackupCoordinatorFactory } from '@/modules/system-operations/composition'
import type { HumanGateArtifactRecovery } from '@/modules/collaboration/public/commands'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { CrewStationEventIngress } from '@/modules/integration/composition/crewstationEvents'
import type { ReviewArtifactSelection } from '@/modules/collaboration/composition'
import type { WorkspaceRollbackSnapshotInspector } from '@/modules/collaboration/composition'
import type { WorkspacePresenceQueries } from '@/modules/source-control/public/queries'
import type {
  DevelopmentWorkspaceRepositoryPreparationSelection,
  RepositoryMirrorRefreshSelection,
  RepositoryMirrorsSelection,
  RepositoryPreparationEffectsSelection,
  RepositoryPublicationTransportSelection,
  ScratchWorkspaceEffectsSelection,
} from '@/modules/source-control/composition'
import type { FusionWorkspaceEffects } from '@/modules/source-control/public/participants'
import type { WorkspaceMaintenanceEffectsFilesystem } from '@/modules/source-control/composition'
import type { DevelopmentPurposeSelection } from './developmentPurposeRoot'
import type { RuntimeManagementSelection, SystemAgentRuntimeBinder } from './runFamilyProviders'
import type { SystemAgentRunFamilySelection } from '@/modules/task-execution/composition/systemAgentRunFamilySelection'
import type { McpDiagnosticsSelection } from '@/modules/resource-catalog/composition/mcpDiagnostics'
import type { TaskRunRootSelection } from '@/modules/task-execution/composition/taskRunSelection'
import type {
  WorkspaceExcludeProfileFactory,
  WorkspaceGitOperations,
} from '@/modules/source-control/public/participants'
import type {
  WorkspaceUploadContentFactory,
  IsolationWorkspaceFactory,
  RepositoryGitWorkspaceFactory,
} from '@/modules/source-control/public/types'
import type { RepositoryCandidateEffectsFactory } from '@/modules/source-control/composition'
import type {
  TaskArchiveContentBinding,
  TaskArchivedEventsReader,
  TaskDeletionEffects,
  TaskRuntimeInventoryContent,
} from '@/modules/task-execution/public/types'
import type { ActionWorkspaceEffects } from '@/modules/development-automation/composition'
import type { ConflictMergeWorkspaceEffects } from '@/modules/source-control/public/types'
import type {
  RepositoryBaselineEffectsFactory,
  VerificationCommandEffectsFactory,
} from '@/modules/development-automation/composition'
import type { ApplicationConfigurationBinding } from '@/modules/system-operations/composition/applicationConfiguration'
import type { DatabaseProvider } from '@/platform/persistence/databaseProviders'
import type { SecretBox } from '@/platform/contracts/secretBox'
import type { ExecutionAuthorityPort } from '@/modules/system-operations/public/participants'
import type { CredentialAdapterSelection } from '@/modules/identity-access/composition/authentication'
import type { EvidenceArtifactPort } from '@/modules/development-automation/composition'
import type { BootExecutionRecoveryFactory } from '@/modules/task-execution/composition/bootRecovery'
import type { DaemonDatabaseInstallation } from '@/modules/system-operations/composition/daemonDatabaseInstallation'
import type { PluginInstallerPort } from '@/modules/resource-catalog/composition/pluginOperations'
import type { Logger } from '@/platform/logging/logger'
import type { CustomObserverProgramFactory } from '@/modules/event-center/composition'
import type { SignalledDaemonRuntimeOwner } from './daemonProviderRuntimeHandles'
import type { MaintenanceWorkerEffectsDescriptor } from '@/platform/background/maintenanceWorkerEffects'
import type {
  EmployeeCaseWorkspaceEffectsFactory,
  WorkspaceContentEffectsFactory,
} from '@/modules/source-control/composition'
import type {
  ResourcePackageSkillArtifactOwner,
  ResourcePackagePluginArtifactOwner,
} from '@/modules/resource-catalog/composition/resourcePackageRuntime'
import type { IntentArtifactSelection } from '@/modules/intent/composition/apply'
import type { SkillContentBinding } from '@/modules/resource-catalog/composition/skillContentBinding'
import type {
  ProgramArtifactPort,
  EmployeeInputArtifactPort,
} from '@/modules/digital-employee/composition'
import type { ScriptFixtureProcess } from '@/modules/task-execution/composition/programTools'
import type { ActionWorkspaceEntries } from '@/modules/task-execution/composition/actionExecutionEnvironment'
import type { CodeReviewArtifactStore } from '@/modules/workspace-insight/public/types'
import type { CallGraphIndexCache } from '@/modules/workspace-insight/composition'
import type { MaterializingSpaces } from '@/platform/workspace/materializingSpaces'
import type { RepositoryRevisionContentFactory } from '@/modules/source-control/public/participants'
import type { RepositoryWorkspaceReadQueries } from '@/modules/source-control/public/queries'
import type { Config, CountedDaemonJobKey } from '@agent-workflow/shared'

export type DeploymentKind = 'standalone' | 'crewstation'

export interface HostCheckInput {
  readonly log: Logger
  readonly config: Config
}

/** RFC-739: one thing the host is checked for before the daemon starts; a refusal is the text the operator reads. */
export type HostCheck = (input: HostCheckInput) => Promise<string | null>

export interface DeploymentProfile {
  readonly kind: DeploymentKind
  /** RFC-425: the deployment marker the embedded SPA reads before routing; null serves the page unchanged. */
  readonly frontendMarker: string | null
  readonly requiredProvider: DatabaseProvider | null
  /** What this deployment checks on its host, asked in this order: the first refusal ends the start. */
  readonly hostChecks: readonly HostCheck[]
  readonly listen: { readonly host?: string; readonly port?: number }
  readonly selections: DeploymentSelections
}

/**
 * RFC-427: the selected deployment. Its kind is read once, its start profile is composed on demand (a hosted profile
 * verifies the database first), and the deployment-level commands are its operations.
 */
export interface Deployment {
  readonly kind: DeploymentKind
  profile(): Promise<DeploymentProfile>
  /** `agent-workflow migrate`. */
  migrate(): Promise<{ readonly output: string }>
  /** `agent-workflow verify-database-restore`. */
  verifyDatabaseRestore(): Promise<string>
  /** `agent-workflow verify-database-migration`. */
  verifyDatabaseMigration(): Promise<string>
}

/** RFC-432: what a session-scoped selection is built from in a standalone session. */
export interface DeploymentSessionStorage {
  readonly db: PersistenceDb
  readonly appHome: string
}

/**
 * RFC-709 (RFC-294 S20): the host-scoped state a deployment profile builds once per process and shares by reference —
 * not an adapter, but state the profile's own adapters reference (its workspace maintenance filesystem invalidates the
 * call-graph index) that also reaches the applications through the selections. The source and candidate provider
 * sessions of one daemon spread the same `profile.selections`, so they share every member (RFC-294 design §10.4, the
 * host row); profiles composed separately (tests) each build their own. RFC-710 adds the materialization leases.
 */
export interface DeploymentHostState {
  /** RFC-709: the class→file index per worktree root (workspace-insight's call-graph targets read it). */
  readonly callGraphIndex: CallGraphIndexCache
  /**
   * RFC-710: the materialization leases over this deployment's application home (keyed by task) — the writers (task
   * execution's preparations, source control's materializer and effects), the session's maintenance snapshot and the
   * profile's own maintenance predicate share them.
   */
  readonly materializingSpaces: MaterializingSpaces
}

/**
 * RFC-431: every deployment states each selection. The standalone profile builds its values in
 * `standaloneSelections` (`./standalone.ts`), the hosted profile in `./crewstation.ts`; consumers never
 * substitute a default. Three groups:
 * - required: both profiles give a value; RFC-432: a value the standalone deployment can only build from the
 *   session graph is a factory each session calls (standalone: the module's local constructor; hosted: a
 *   closure over the object its profile built — RFC-531: except the mirrors, whose hosted closure builds over
 *   the session's repository store);
 * - required, nullable: a capability only the hosted deployment has; standalone states `null`, and a consumer
 *   decides with an explicit `null` check.
 * RFC-433: no selection is optional — what used to be a deployment switch by presence is either a real
 * standalone value (the local execution authority, the post-lock secret box factory) or a nullable capability.
 */
export interface DeploymentSelections {
  // ── Required ──
  applicationConfiguration: ApplicationConfigurationBinding
  workspaceUploads: WorkspaceUploadContentFactory
  isolationWorkspaces: IsolationWorkspaceFactory
  repositoryGitWorkspaces: RepositoryGitWorkspaceFactory
  /**
   * RFC-725: the deployment's workspace git operations — node rollback, the zero-delta canonical delta and (through the
   * participant bindings) the review gate's rollback. Standalone: the local git; hosted: Source Control's explicit refusal.
   */
  readonly workspaceGitOperations: WorkspaceGitOperations
  workspaceReads: RepositoryWorkspaceReadQueries
  workspaceContent: WorkspaceContentEffectsFactory
  readonly workspacePresence: WorkspacePresenceQueries
  /** RFC-370 §10 V20 — hosted: the fusion engine task's volume workspace. */
  readonly fusionWorkspaceEffects: FusionWorkspaceEffects
  /** RFC-724: the deployment's maintenance filesystem — Source Control's phases and Task Execution's reclamation participant. */
  readonly workspaceMaintenanceFilesystem: WorkspaceMaintenanceEffectsFilesystem
  /** RFC-709: the profile's host state, built once with the profile (see `DeploymentHostState`). */
  readonly hostState: DeploymentHostState
  workspaceExcludeProfiles: WorkspaceExcludeProfileFactory
  employeeCaseWorkspaceEffects: EmployeeCaseWorkspaceEffectsFactory
  /**
   * RFC-370 §9.2 V3: hosted remote-volume candidate execution and conflict merge. RFC-527: required — standalone selects
   * the local effects the bindings used to build per request.
   */
  readonly repositoryCandidateEffects: RepositoryCandidateEffectsFactory
  readonly conflictMergeWorkspaceEffects: ConflictMergeWorkspaceEffects
  /** RFC-370 §10 V16: code-review reads (hosted: of the task volumes). */
  repositoryRevisionContent: RepositoryRevisionContentFactory
  /** RFC-370 §10 V16: code-review artifacts (hosted: as object publications). */
  codeReviewArtifacts: CodeReviewArtifactStore
  taskRunSelection: TaskRunRootSelection
  taskArchive: TaskArchiveContentBinding
  taskDeletionEffects: TaskDeletionEffects
  archivedNodeEvents: TaskArchivedEventsReader
  readonly reviewRollbackSnapshots: WorkspaceRollbackSnapshotInspector
  runtimeInventoryContent: TaskRuntimeInventoryContent
  bootExecutionRecovery: BootExecutionRecoveryFactory
  /** RFC-370 §10 V19: where a program tool's contract fixture runs. */
  programFixtureProcess: ScriptFixtureProcess
  /** RFC-370 §10 V18: entry checks below an action workspace. */
  actionWorkspaceEntries: ActionWorkspaceEntries
  readonly recoveredExecutionTaskIds: () => readonly string[]
  /** RFC-370 §9.2 V1 — deployment workers started with execution authority (standalone: none). */
  readonly hostedBackgroundOwners: readonly SignalledDaemonRuntimeOwner<CountedDaemonJobKey>[]
  /** RFC-489: Runtime Management's assembly with the smoke run family bootstrap pairs in. RFC-531: each selection below
   * is typed by its owner's selection type (the session's input and the returned port), not a local factory. */
  readonly runtimeManagement: RuntimeManagementSelection
  /** RFC-489: Task Execution's System Agent run family over the providers bootstrap binds. */
  readonly systemAgentRunFamily: SystemAgentRunFamilySelection<SystemAgentRuntimeBinder>
  readonly mcpDiagnostics: McpDiagnosticsSelection
  /** RFC-370 v2 §3.6 — the deployment's credential mechanism. */
  credentials: CredentialAdapterSelection
  customObserverPrograms: CustomObserverProgramFactory
  pluginInstaller: PluginInstallerPort
  resourcePackagePluginArtifacts: ResourcePackagePluginArtifactOwner
  employeePrograms: ProgramArtifactPort
  employeeInputArtifacts: EmployeeInputArtifactPort
  evidenceArtifacts: EvidenceArtifactPort
  /**
   * RFC-431: the graph-development (RFC-396) design artifacts. Hosted: the evidence store itself;
   * standalone: the app home root, where v0.19.3 and later already keep them.
   */
  graphDevelopmentArtifacts: EvidenceArtifactPort
  readonly developmentPurposes: DevelopmentPurposeSelection
  verificationCommands: VerificationCommandEffectsFactory
  repositoryBaselines: RepositoryBaselineEffectsFactory
  actionWorkspaceEffects: ActionWorkspaceEffects

  // ── Required, nullable: hosted-only capabilities; standalone states null ──
  taskInputFiles: TaskInputFiles | null
  humanGateArtifactRecovery: HumanGateArtifactRecovery | null
  beforeEventObservationWrite: ((tx: PersistenceDb) => Promise<void>) | null
  taskRecovery: TaskRecoveryDeploymentSelection | null
  maintenanceEffectsBootstrap: MaintenanceWorkerEffectsDescriptor | null
  readonly initializeExecution: ((initialize: () => Promise<void>) => Promise<void>) | null
  readonly crewStationEvents: CrewStationEventIngress | null

  // ── Required, session-scoped factories (RFC-432): each session calls them with its own graph ──
  readonly contentStore: (session: DeploymentSessionStorage) => ImportedContentStore
  readonly skillContent: (session: DeploymentSessionStorage) => SkillContentBinding
  readonly reviewArtifacts: (
    session: DeploymentSessionStorage & { readonly content: ImportedContentStore },
  ) => ReviewArtifactSelection
  readonly resourcePackageSkillArtifacts: (
    session: DeploymentSessionStorage,
  ) => ResourcePackageSkillArtifactOwner
  readonly intentArtifacts: (session: DeploymentSessionStorage) => IntentArtifactSelection
  /** Called by a PostgreSQL session only; a SQLite session keeps its legacy recovery adapter. */
  readonly databaseBackup: PostgresqlBackupCoordinatorFactory
  /** RFC-370 §9.2 V3 — hosted: publication network Git in the task volume. */
  readonly repositoryPublicationTransport: RepositoryPublicationTransportSelection
  readonly developmentWorkspaceRepositoryPreparation: DevelopmentWorkspaceRepositoryPreparationSelection
  readonly repositoryPreparationEffects: RepositoryPreparationEffectsSelection
  readonly scratchWorkspaceEffects: ScratchWorkspaceEffectsSelection
  /** RFC-370 §10 V17 / RFC-531: registered repositories' reads, registration and refresh — standalone: the daemon's own
   * mirror clones; hosted: remote reads in the release's system volume. */
  readonly repositoryMirrors: RepositoryMirrorsSelection
  /** RFC-531: the periodic mirror refresh — standalone: its mirrors' submodules; hosted: nothing to refresh. */
  readonly repositoryMirrorRefresh: RepositoryMirrorRefreshSelection

  // ── Required, process-scoped (RFC-433) ──
  /**
   * RFC-370 M0 / RFC-433: opened once after the startup lock — standalone reads or creates `appHome/secret.key`
   * (which must not happen before the lock); hosted returns the platform-provided master key's box.
   */
  readonly secretBox: () => SecretBox
  /**
   * RFC-532: the deployment's database installation, which the daemon's boot asks to admit the installation (before
   * the secret box opens) and to prepare the selected database. Standalone: the local epoch path and file preparation;
   * hosted: the release's installation port.
   */
  readonly databaseInstallation: DaemonDatabaseInstallation
  /** RFC-370 v2 H7 — the deployment's execution authority; the standalone one is always active, so it gates nothing. */
  readonly executionAuthority: ExecutionAuthorityPort
}

/** RFC-433: what a session receives — the stated selections, with the secret box opened after the startup lock. */
export type DeploymentSessionSelections = Omit<DeploymentSelections, 'secretBox'> & {
  readonly secretBox: SecretBox
}
