// RFC-394: the standalone profile owns local dependency probes and their existing diagnostics.
// RFC-431: it is also the standalone assembly root — it states every selection a standalone daemon uses.
// RFC-528: the standalone maintenance worker's effects are the profile's worker part, ./standaloneMaintenanceWorker.ts
// (a worker thread does not load this file).
import { join } from 'node:path'
import {
  detectGitCapabilities,
  mergeTreeGateError,
  MIN_GIT_VERSION,
} from '@/platform/workspace/local/gitVersion'
import { composeDefaultRuntimeBinaryProbe } from '@/modules/runtime-management/composition/defaultRuntimeBinaryProbe'
import { createResourcePackagePluginInstaller } from '@/modules/resource-catalog/composition/resourcePackagePluginInstaller'
import { createMaterializingSpaces } from '@/platform/workspace/materializingSpaces'
import { createFileArchivedEventsReader } from '@/platform/background/eventsArchiveReader'
import { Paths } from '@/platform/configuration/installationPaths'
import { composeApplicationConfigurationBinding } from '@/modules/system-operations/composition/applicationConfiguration'
import {
  composeLocalRepositoryMirrorRefresh,
  composeLocalRepositoryMirrors,
  composeLocalWorkspaceExcludeProfiles,
  createFileConflictMergeWorkspaceEffects,
  createFileEmployeeCaseWorkspaceEffectsFactory,
  createFileFusionWorkspaceEffects,
  createFileRepositoryGitWorkspaceFactory,
  createFileRepositoryWorkspaceReadQueries,
  createFileWorkspaceContentEffectsFactory,
  createFileWorkspacePresenceQueries,
  createFileWorkspaceUploadContentFactory,
  createGitTaskDeletionRepositoryEffects,
  createLocalIsolationWorkspaceFactory,
  createLocalWorkspaceGitOperations,
  createLocalRepositoryCandidateEffects,
  createNodeWorkspaceMaintenanceFilesystem,
  createRepositoryPublicationTransport,
} from '@/modules/source-control/composition'
import { composeLocalRepositoryRevisionContent } from '@/modules/source-control/composition/repositoryRevisionContent'
import {
  composeLocalCodeReviewArtifacts,
  createCallGraphIndexCache,
} from '@/modules/workspace-insight/composition'
import { composeLocalTaskRunSelection } from '@/modules/task-execution/composition/localTaskRunSelection'
import { createScriptDepsBuilds } from '@/modules/task-execution/composition/localTaskScriptRunFamily'
import {
  composeNodeRunPromptOperations,
  createFileNodeRunPromptContent,
} from '@/modules/task-execution/composition/nodeRunPrompts'
import {
  composePortArtifactOperations,
  createFilePortArtifactContent,
} from '@/modules/task-execution/composition/portArtifacts'
import { createFileTaskArchiveContent } from '@/modules/task-execution/composition/taskArchiveMaintenance'
import { composeLocalTaskDeletionEffects } from '@/modules/task-execution/composition/taskDeletionEffects'
import { createLocalTaskRuntimeInventoryContent } from '@/modules/runtime-management/composition/taskRuntimeInventoryContent'
import { createLocalBootExecutionRecoveryFactory } from '@/modules/task-execution/composition/localBootExecutionRecovery'
import { createLocalScriptFixtureProcess } from '@/modules/task-execution/composition/programTools'
import { localActionWorkspaceEntries } from '@/modules/task-execution/composition/actionExecutionEnvironment'
import {
  composeLocalRuntimeManagementSelection,
  composeLocalSystemAgentRunFamilySelection,
  localTaskAgentRunProviders,
} from './runFamilyProviders'
import { composeLocalWorkspaceRollbackSnapshots } from '@/modules/collaboration/composition'
import { composeLocalMcpDiagnostics } from '@/modules/resource-catalog/composition/localMcpDiagnostics'
import { createLocalPluginInstaller } from '@/modules/resource-catalog/composition/pluginOperations'
import { createFileResourcePackagePluginArtifactOwner } from '@/modules/resource-catalog/composition/postgresqlResourcePackageCatalog'
import { composeLocalCredentialAdapters } from '@/modules/identity-access/composition/authentication'
import { createLocalCustomObserverProgramFactory } from '@/modules/event-center/composition'
import {
  createEmployeeInputArtifactStore,
  createProgramArtifactStore,
} from '@/modules/digital-employee/composition'
import {
  createLocalEvidenceArtifactPort,
  createLocalGraphDevelopmentArtifactPort,
} from '@/modules/development-automation/composition/evidenceStaging'
import { createLocalVerificationCommandEffectsFactory } from '@/modules/development-automation/composition/localVerificationCommands'
import {
  createFileActionWorkspaceEffects,
  createFileRepositoryBaselineEffectsFactory,
} from '@/modules/development-automation/composition'
import { composeLocalDevelopmentPurposes } from './developmentPurposeRoot'
import { createLocalRuntimeContent } from './contentRuntime'
import { createFileSkillContentBinding } from '@/modules/resource-catalog/composition/skillContentBinding'
import { createLocalReviewArtifacts } from '@/modules/collaboration/composition/contentArtifacts'
import { createFileResourcePackageSkillArtifactOwner } from '@/modules/resource-catalog/composition/postgresqlResourcePackageCatalog'
import { composeLocalIntentArtifacts } from '@/modules/intent/composition/apply'
import { composeLocalIntentResourceArtifacts } from '@/modules/resource-catalog/composition/intentApply'
import {
  composeLocalExecutionAuthority,
  createPostgresqlAdminBackupCoordinator,
} from '@/modules/system-operations/composition'
import { createSecretBox } from '@/platform/crypto/secretBox'
import { createDevelopmentWorkspaceRepositoryPreparation } from '@/modules/source-control/composition'
import {
  composeLocalRepositoryPreparationEffects,
  composeLocalScratchWorkspaceEffects,
} from '@/modules/source-control/composition/repositoryPreparation'
import type { DeploymentProfile, DeploymentSelections } from './deploymentProfile'
import { runAutoUpgradeChild } from './autoUpgradeChild'
import { composeLocalDaemonDatabaseInstallation } from '@/modules/system-operations/composition/daemonDatabaseInstallation'
import { composeRestoreDrivers } from './restoreDrivers'

/**
 * RFC-431: every selection a standalone daemon makes, rooted at `appHome`. The hosted capabilities are stated as
 * `null`; the deployment switches stay unset (`DeploymentSelections`, optional group). RFC-432: what a standalone
 * session can only build from its own graph is stated as the module's local constructor, which each session calls.
 * Construction performs no IO: the profile is built before the startup lock, and the stores that create
 * directories open on first use.
 */
export function standaloneSelections(input: { readonly appHome: string }): DeploymentSelections {
  const { appHome } = input
  const evidenceArtifacts = createLocalEvidenceArtifactPort(appHome)
  // RFC-709: the host's call-graph index cache — the maintenance filesystem below invalidates the one the routes read.
  const callGraphIndex = createCallGraphIndexCache()
  // RFC-710: the host's materialization leases — the applications' writers and the sessions' maintenance snapshots take
  // them through the host state; the maintenance filesystem below reads the same table.
  const materializingSpaces = createMaterializingSpaces()
  // RFC-711 (RFC-294 S20, task-execution): the host's in-flight script dependency builds. The environments live under
  // `appHome`, which the provider-switch source and candidate applications share, so the profile builds the map once.
  const scriptDepsBuilds = createScriptDepsBuilds()
  return {
    applicationConfiguration: composeApplicationConfigurationBinding({
      kind: 'file',
      configPath: join(appHome, 'config.json'),
    }),
    workspaceUploads: createFileWorkspaceUploadContentFactory(),
    // RFC-725: the local isolation scenes and the isolation read live under the app home the profile is rooted at.
    isolationWorkspaces: createLocalIsolationWorkspaceFactory({ appHome }),
    repositoryGitWorkspaces: createFileRepositoryGitWorkspaceFactory(),
    // RFC-725: the local git performs the node rollback, the zero-delta delta and the review gate's rollback.
    workspaceGitOperations: createLocalWorkspaceGitOperations(),
    workspaceReads: createFileRepositoryWorkspaceReadQueries({ appHome }),
    workspaceContent: createFileWorkspaceContentEffectsFactory(),
    workspacePresence: createFileWorkspacePresenceQueries(),
    fusionWorkspaceEffects: createFileFusionWorkspaceEffects({ appHome }),
    workspaceMaintenanceFilesystem: createNodeWorkspaceMaintenanceFilesystem({
      appHome,
      isMaterializingTask: (taskId) => materializingSpaces.has(taskId),
      invalidateWorkspacePath: (path) => callGraphIndex.invalidate(path),
    }),
    hostState: { callGraphIndex, materializingSpaces },
    workspaceExcludeProfiles: composeLocalWorkspaceExcludeProfiles({ appHome }),
    employeeCaseWorkspaceEffects: createFileEmployeeCaseWorkspaceEffectsFactory(),
    // RFC-527: the local candidate steps (their pushes open the local fixture session) and conflict-merge effects the
    // bindings used to build per request.
    repositoryCandidateEffects: createLocalRepositoryCandidateEffects(),
    conflictMergeWorkspaceEffects: createFileConflictMergeWorkspaceEffects(),
    repositoryRevisionContent: composeLocalRepositoryRevisionContent(),
    codeReviewArtifacts: composeLocalCodeReviewArtifacts(),
    taskRunSelection: composeLocalTaskRunSelection({
      // RFC-526: the local prompt and port artifact content, built with the roots the compositions used to default to.
      nodeRunPrompts: composeNodeRunPromptOperations(
        createFileNodeRunPromptContent(join(appHome, 'runs')),
      ),
      portArtifacts: composePortArtifactOperations(createFilePortArtifactContent(appHome)),
      taskAgentProviders: localTaskAgentRunProviders,
      scriptDepsBuilds,
    }),
    taskArchive: { content: createFileTaskArchiveContent() },
    taskDeletionEffects: composeLocalTaskDeletionEffects(createGitTaskDeletionRepositoryEffects()),
    archivedNodeEvents: createFileArchivedEventsReader(),
    reviewRollbackSnapshots: composeLocalWorkspaceRollbackSnapshots(),
    runtimeInventoryContent: createLocalTaskRuntimeInventoryContent(),
    bootExecutionRecovery: createLocalBootExecutionRecoveryFactory(),
    programFixtureProcess: createLocalScriptFixtureProcess(),
    actionWorkspaceEntries: localActionWorkspaceEntries,
    recoveredExecutionTaskIds: () => [],
    hostedBackgroundOwners: [],
    runtimeManagement: composeLocalRuntimeManagementSelection,
    systemAgentRunFamily: composeLocalSystemAgentRunFamilySelection,
    mcpDiagnostics: composeLocalMcpDiagnostics,
    credentials: composeLocalCredentialAdapters,
    customObserverPrograms: createLocalCustomObserverProgramFactory(),
    pluginInstaller: createLocalPluginInstaller(),
    resourcePackagePluginArtifacts: createFileResourcePackagePluginArtifactOwner({
      pluginsDir: join(appHome, 'plugins'),
      installer: createResourcePackagePluginInstaller(),
    }),
    employeePrograms: createProgramArtifactStore(appHome),
    employeeInputArtifacts: createEmployeeInputArtifactStore(
      join(appHome, 'artifacts', 'employee-inputs'),
    ),
    evidenceArtifacts,
    graphDevelopmentArtifacts: createLocalGraphDevelopmentArtifactPort(appHome),
    developmentPurposes: composeLocalDevelopmentPurposes({ appHome, evidenceArtifacts }),
    verificationCommands: createLocalVerificationCommandEffectsFactory(),
    repositoryBaselines: createFileRepositoryBaselineEffectsFactory(),
    actionWorkspaceEffects: createFileActionWorkspaceEffects(),
    // RFC-432: session-scoped factories — each session builds these from its own database and services.
    contentStore: (session) => createLocalRuntimeContent(session.db, session.appHome),
    skillContent: (session) => createFileSkillContentBinding(session.db, session.appHome),
    reviewArtifacts: createLocalReviewArtifacts,
    resourcePackageSkillArtifacts: createFileResourcePackageSkillArtifactOwner,
    // RFC-595: Resource Catalog composes the standalone family's owners and compensation; Intent assembles them with its
    // artifact content. The same constructions as before, now assembled here instead of inside Intent's composition.
    intentArtifacts: (session) =>
      composeLocalIntentArtifacts({
        appHome: session.appHome,
        resources: composeLocalIntentResourceArtifacts({
          db: session.db,
          appHome: session.appHome,
        }),
      }),
    databaseBackup: createPostgresqlAdminBackupCoordinator,
    repositoryPublicationTransport: createRepositoryPublicationTransport,
    developmentWorkspaceRepositoryPreparation: createDevelopmentWorkspaceRepositoryPreparation,
    repositoryPreparationEffects: composeLocalRepositoryPreparationEffects,
    scratchWorkspaceEffects: composeLocalScratchWorkspaceEffects,
    // RFC-433: opened once after the startup lock; reads or creates the local secret.key then, never here.
    secretBox: () => createSecretBox(join(appHome, 'secret.key')),
    // RFC-433: always active and never lost, so the session's activation gate starts everything at once.
    executionAuthority: composeLocalExecutionAuthority(),
    taskInputFiles: null,
    humanGateArtifactRecovery: null,
    beforeEventObservationWrite: null,
    taskRecovery: null,
    maintenanceEffectsBootstrap: null,
    initializeExecution: null,
    // RFC-531: the daemon's own mirror clones and their submodule refresh.
    repositoryMirrors: composeLocalRepositoryMirrors,
    repositoryMirrorRefresh: composeLocalRepositoryMirrorRefresh,
    // RFC-433: a hosted-only capability — standalone has no CrewStation events.
    crewStationEvents: null,
    // RFC-532: the local epoch installation path (the automatic upgrade runs this binary's CLI in a child) and the
    // local file preparation.
    databaseInstallation: composeLocalDaemonDatabaseInstallation({
      appHome,
      runAutoUpgrade: runAutoUpgradeChild,
      restore: composeRestoreDrivers(),
    }),
  }
}

export function composeStandaloneProfile(): DeploymentProfile {
  return {
    kind: 'standalone',
    frontendMarker: null,
    requiredProvider: null,
    listen: {},
    selections: standaloneSelections({ appHome: Paths.root }),
    async probeHost({ log, config }) {
      // 4. git version probe — RFC-130 D7: every node run merge-backs via
      // `git merge-tree --write-tree` (git >= 2.38). On older git the daemon boots
      // fine and every task dies at merge-back (AFTER its agent already ran) with a
      // cryptic `merge-back-failed: git merge-tree: usage: ...` — refuse at boot
      // instead. Unlike optional agent runtimes, git is a platform dependency for
      // repository/worktree/snapshot/merge-back operations. Side effect: populate
      // the RFC-034 capability cache read by resolveSubmoduleParams.
      const gitCaps = await detectGitCapabilities()
      const gitGateError = mergeTreeGateError(gitCaps)
      if (gitGateError !== null) {
        log.error('git incompatible', {
          found: gitCaps.version?.raw ?? null,
          requiredMinimum: MIN_GIT_VERSION,
        })
        return (
          `agent-workflow: ${gitGateError}\n` +
          `  upgrade git to >= ${MIN_GIT_VERSION} and restart; the daemon's PATH must resolve the upgraded binary.`
        )
      }
      log.info('git probe ok', { version: gitCaps.version?.raw ?? null })

      // RFC-111 D10: claude-code is optional — probe it SOFT (warn only, NEVER
      // refuse to start) when it is the configured default. RFC-226 makes OpenCode
      // optional too, but deliberately does not probe it here at all: its
      // version/build admission belongs to explicit runtime validation and use.
      if (config.defaultRuntime === 'claude-code') {
        // RFC-487: the same default-binary probe the native doctor receives from runtime-management.
        const runtimeBinary = composeDefaultRuntimeBinaryProbe()
        const claudeProbe = await runtimeBinary.probe('claude-code', config)
        if (!claudeProbe.compatible) {
          log.warn('claude-code default runtime unavailable (nodes selecting it will fail)', {
            binary: claudeProbe.binary,
            found: claudeProbe.version,
            requiredMinimum: runtimeBinary.minVersion('claude-code'),
            reason: claudeProbe.incompatibleReason ?? 'not found',
          })
        } else {
          log.info('claude-code probe ok', {
            version: claudeProbe.version,
            binary: claudeProbe.binary,
          })
        }
      }

      return null
    },
  }
}
