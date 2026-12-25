// RFC-394: profile factories preserve every hosted selection, construction order and host diagnostic.
import { expect, test } from 'bun:test'
import { useScopedSpy } from './helpers/scopedSpy'
import { DEFAULT_CONFIG } from '@agent-workflow/shared'
import { createSecretBoxFromKey } from '@/platform/crypto/secretBox'
import { composeStandaloneProfile } from '@/bootstrap/standalone'
import { composeCrewStationProfile } from '@/bootstrap/crewstation'
import { selectDeployment } from '@/bootstrap/deployment'
import { deploymentSelectionsOf, DEPLOYMENT_SELECTION_KEYS } from '@/bootstrap/deploymentSelections'
import type {
  DeploymentSelections,
  DeploymentSessionSelections,
  DeploymentProfile,
  HostCheckInput,
} from '@/bootstrap/deploymentProfile'
import * as git from '@/platform/workspace/local/gitVersion'
import { capabilitiesFromVersion, parseGitVersion } from '@/platform/contracts/gitVersion'
import { getRuntimeDriver } from '@/modules/runtime-management/infrastructure/drivers'
import * as hosted from '@/modules/system-operations/composition/crewstationDeployment'
import { composeApplicationConfigurationBinding } from '@/modules/system-operations/composition/applicationConfiguration'
import { createHostedExecutionStore } from '@/modules/task-execution/infrastructure/crewstation/executionStore'
import { createStandbyExecutionAuthority } from './helpers/standbyExecutionAuthority'
import { createLogger } from '@/platform/logging/logger'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import { nodeRunFixture, taskFixture, workflowFixture } from './helpers/model'
import { repoRef, wsRef } from './helpers/workspaceRefs'
import {
  NULLABLE_SELECTIONS,
  REQUIRED_SELECTIONS,
  SESSION_BUILT_SELECTIONS,
  SESSION_FACTORY_SELECTIONS,
} from './helpers/deploymentSelectionPartition'

const scopedSpies = useScopedSpy()

// The former hosted factory returned 70 keys: listen takes host/port and the host selector retires.
// This explicit list must not be derived from the production key table.
const HOSTED_SELECTION_KEYS = [
  'actionWorkspaceEffects',
  'actionWorkspaceEntries',
  'applicationConfiguration',
  'archivedNodeEvents',
  'beforeEventObservationWrite',
  'bootExecutionRecovery',
  'codeReviewArtifacts',
  'conflictMergeWorkspaceEffects',
  'contentStore',
  'credentials',
  'crewStationEvents',
  'customObserverPrograms',
  'databaseBackup',
  'databaseInstallation',
  'developmentPurposes',
  'developmentWorkspaceRepositoryPreparation',
  'employeeCaseWorkspaceEffects',
  'employeeInputArtifacts',
  'employeePrograms',
  'evidenceArtifacts',
  'executionAuthority',
  'fusionWorkspaceEffects',
  // RFC-431: graph-development artifacts are a selection (hosted: the evidence store itself).
  'graphDevelopmentArtifacts',
  // RFC-709: the profile's host-scoped state (the call-graph index cache).
  'hostState',
  'hostedBackgroundOwners',
  'humanGateArtifactRecovery',
  'initializeExecution',
  'intentArtifacts',
  'isolationWorkspaces',
  'maintenanceEffectsBootstrap',
  'mcpDiagnostics',
  'pluginInstaller',
  'programFixtureProcess',
  'recoveredExecutionTaskIds',
  'repositoryBaselines',
  'repositoryCandidateEffects',
  'repositoryGitWorkspaces',
  // RFC-531: the nullable remote became the profile's mirrors and their refresh.
  'repositoryMirrorRefresh',
  'repositoryMirrors',
  'repositoryPreparationEffects',
  'repositoryPublicationTransport',
  'repositoryRevisionContent',
  'resourcePackagePluginArtifacts',
  'resourcePackageSkillArtifacts',
  'reviewArtifacts',
  'reviewRollbackSnapshots',
  'runtimeInventoryContent',
  'runtimeManagement',
  'scratchWorkspaceEffects',
  'secretBox',
  'skillContent',
  'systemAgentRunFamily',
  'taskArchive',
  'taskDeletionEffects',
  'taskInputFiles',
  'taskRecovery',
  'taskRunSelection',
  'verificationCommands',
  'workspaceContent',
  'workspaceExcludeProfiles',
  // RFC-725: the workspace git operations (hosted: Source Control's explicit refusal).
  'workspaceGitOperations',
  'workspaceMaintenanceFilesystem',
  'workspacePresence',
  'workspaceReads',
  'workspaceUploads',
] as const satisfies readonly (keyof DeploymentSelections)[]
function probeInput(defaultRuntime?: string) {
  const log = createLogger('rfc394-probe')
  const info = scopedSpies.spy(log, 'info').mockImplementation(() => {})
  const warn = scopedSpies.spy(log, 'warn').mockImplementation(() => {})
  const error = scopedSpies.spy(log, 'error').mockImplementation(() => {})
  return {
    input: { log, config: { ...DEFAULT_CONFIG, defaultRuntime } } satisfies HostCheckInput,
    info,
    warn,
    error,
    restore() {
      info.mockRestore()
      warn.mockRestore()
      error.mockRestore()
    },
  }
}
/** RFC-739: a deployment states what it checks on its host; the start program asks in that order and ends at the first refusal
 * (rfc394-start-sequence holds it to that). */
async function firstRefusal(profile: DeploymentProfile, input: HostCheckInput) {
  for (const check of profile.hostChecks) {
    const refusal = await check(input)
    if (refusal !== null) return refusal
  }
  return null
}
// RFC-425 added the sixth profile field, `frontendMarker` (the SPA marker that used to come from the authority).
test('standalone selection needs no environment and has exactly the six profile fields', async () => {
  const profile = composeStandaloneProfile()
  expect(Object.keys(profile).sort()).toEqual([
    'frontendMarker',
    'hostChecks',
    'kind',
    'listen',
    'requiredProvider',
    'selections',
  ])
  expect(profile).toMatchObject({
    kind: 'standalone',
    frontendMarker: null,
    requiredProvider: null,
    listen: {},
  })
  // RFC-431: the standalone profile states the required and hosted-only selections, nothing else.
  const stated = [...REQUIRED_SELECTIONS, ...NULLABLE_SELECTIONS].sort()
  expect(Object.keys(profile.selections).sort()).toEqual(stated)
  for (const key of NULLABLE_SELECTIONS) expect(profile.selections[key]).toBeNull()
  const selected = await selectDeployment({ CS_PROJECT: 'does-not-select-hosting' }).profile()
  expect(selected.kind).toBe('standalone')
  expect(Object.keys(selected.selections).sort()).toEqual(stated)
  // RFC-427: the mode is read when the deployment is selected; the hosted profile still checks its inputs.
  expect(() => selectDeployment({ AW_DEPLOYMENT_MODE: 'invalid' })).toThrow('AW_DEPLOYMENT_MODE')
  await expect(selectDeployment({ AW_DEPLOYMENT_MODE: 'crewstation' }).profile()).rejects.toThrow(
    'CS_PROJECT',
  )
})
test('selection projection preserves all receivers and excludes session-only fields', () => {
  const values = Object.fromEntries(
    Object.keys(DEPLOYMENT_SELECTION_KEYS).map((key) => [key, Object.freeze({ key })]),
  ) as unknown as DeploymentSessionSelections
  const selected = deploymentSelectionsOf({
    ...values,
    token: 'private-session-input',
    requiredProvider: null,
  })
  expect(Object.keys(selected).sort()).toEqual(Object.keys(DEPLOYMENT_SELECTION_KEYS).sort())
  for (const key of Object.keys(DEPLOYMENT_SELECTION_KEYS) as (keyof DeploymentSessionSelections)[])
    expect(selected[key]).toBe(values[key])
  expect('token' in selected).toBe(false)
  expect('requiredProvider' in selected).toBe(false)
  // RFC-428: four dead / shadowed selections retired (72 → 68); RFC-429: the evidence group (68 → 64);
  // RFC-430: three derivable selections (64 → 61); RFC-431: graph-development artifacts (61 → 62); RFC-531: the nullable
  // repository remote became the mirrors and their refresh (62 → 63); RFC-709: the host state group (63 → 64); RFC-725: the
  // workspace git operations (64 → 65).
  expect(Object.keys(DEPLOYMENT_SELECTION_KEYS)).toHaveLength(65)
})
for (const version of ['git version 2.37.9', null])
  test('incompatible standalone git returns the unchanged fatal message: ' + version, async () => {
    const f = probeInput('claude-code')
    const caps = capabilitiesFromVersion(version === null ? null : parseGitVersion(version))
    const detect = scopedSpies.spy(git, 'detectGitCapabilities').mockResolvedValue(caps)
    const runtime = scopedSpies.spy(getRuntimeDriver('claude-code'), 'probe')
    try {
      expect(await firstRefusal(composeStandaloneProfile(), f.input)).toBe(
        `agent-workflow: ${git.mergeTreeGateError(caps)}\n` +
          `  upgrade git to >= ${git.MIN_GIT_VERSION} and restart; the daemon's PATH must resolve the upgraded binary.`,
      )
      expect(f.error).toHaveBeenCalledWith('git incompatible', {
        found: caps.version?.raw ?? null,
        requiredMinimum: git.MIN_GIT_VERSION,
      })
      expect(runtime).not.toHaveBeenCalled()
      expect(f.info).not.toHaveBeenCalled()
    } finally {
      runtime.mockRestore()
      detect.mockRestore()
      f.restore()
    }
  })
for (const [compatible, incompatibleReason] of [
  [false, 'missing fixture binary'],
  [false, undefined],
  [true, undefined],
] as const)
  test(`the configured claude-code probe remains soft: ${compatible}, ${incompatibleReason ?? 'without a reason'}`, async () => {
    const f = probeInput('claude-code')
    const caps = capabilitiesFromVersion(parseGitVersion('git version 2.38.0'))
    const detect = scopedSpies.spy(git, 'detectGitCapabilities').mockResolvedValue(caps)
    const driver = getRuntimeDriver('claude-code')
    const probe = scopedSpies.spy(driver, 'probe').mockResolvedValue({
      binary: 'claude',
      version: compatible ? '2.0.0' : null,
      compatible,
      incompatibleReason,
    })
    try {
      expect(await firstRefusal(composeStandaloneProfile(), f.input)).toBeNull()
      expect(f.info).toHaveBeenCalledWith('git probe ok', { version: 'git version 2.38.0' })
      expect(probe).toHaveBeenCalledWith(driver.defaultBinary(f.input.config)[0]!)
      if (compatible) {
        expect(f.info).toHaveBeenCalledWith('claude-code probe ok', {
          version: '2.0.0',
          binary: 'claude',
        })
        expect(f.warn).not.toHaveBeenCalled()
      } else
        expect(f.warn).toHaveBeenCalledWith(
          'claude-code default runtime unavailable (nodes selecting it will fail)',
          {
            binary: 'claude',
            found: null,
            requiredMinimum: driver.minVersion,
            reason: incompatibleReason ?? 'not found',
          },
        )
      expect(f.error).not.toHaveBeenCalled()
    } finally {
      probe.mockRestore()
      detect.mockRestore()
      f.restore()
    }
  })
// The default runtime is a name: a profile made by the installation may bear any, and an installation need not name one.
for (const defaultRuntime of ['opencode', 'a-profile-of-ours', undefined])
  test(`another default runtime (${defaultRuntime ?? 'none named'}) does not trigger a claude-code probe`, async () => {
    const f = probeInput(defaultRuntime)
    const detect = scopedSpies
      .spy(git, 'detectGitCapabilities')
      .mockResolvedValue(capabilitiesFromVersion(parseGitVersion('git version 2.50.1')))
    const probe = scopedSpies.spy(getRuntimeDriver('claude-code'), 'probe')
    try {
      expect(await firstRefusal(composeStandaloneProfile(), f.input)).toBeNull()
      expect(probe).not.toHaveBeenCalled()
    } finally {
      probe.mockRestore()
      detect.mockRestore()
      f.restore()
    }
  })

/** A run whose agent a stopped service left working on the platform. */
async function runLeftWorking(db: PersistenceDb) {
  const snapshot = '{"$schema_version":2,"inputs":[],"nodes":[],"edges":[]}'
  const isolated = wsRef('cs-workspace:task/iso/task/run')
  await workflowFixture(db, { id: 'workflow', name: 'hosted', definition: snapshot })
  await taskFixture(db, {
    id: 'task',
    name: 'hosted',
    workflowId: 'workflow',
    workflowSnapshot: snapshot,
    repoPath: 'cs-workspace:task/repos/repo',
    worktreePath: 'cs-workspace:task/worktrees/task',
    baseBranch: 'main',
    branch: 'aw/task',
    status: 'interrupted',
    inputs: '{}',
    startedAt: 1,
  })
  await nodeRunFixture(db, {
    id: 'run',
    taskId: 'task',
    nodeId: 'writer',
    status: 'pending',
    startedAt: 1,
    isoWorktreePath: isolated,
    mergeState: 'isolating',
  })
  await createHostedExecutionStore({
    db,
    fence: {
      current: () => ({ epoch: 1, leaseId: 'lease', instanceId: 'rfc394' }),
      assertHeld: async () => {},
    },
  }).prepare({
    executionId: 'agent:run',
    taskId: 'task',
    nodeRunId: 'run',
    businessTaskId: 'parent',
    requestKey: 'agent:run',
    request: { kind: 'command', name: 'agent', cwd: '/work', argv: ['true'] },
  })
  return isolated
}

describeEachProvider('RFC-394 hosted factory with provider-owned storage', (harness) => {
  test('factory and selector retain the exact hosted keys and verify database before reading capabilities', async () => {
    const order: string[] = []
    const prepared = {
      databaseConfig: { provider: 'postgresql' },
      runtime: { runtime: {}, generation: { payload: { generationId: 'rfc394' } } },
    } as unknown as Awaited<ReturnType<typeof hosted.prepareCrewStationDatabase>>
    const prepare = scopedSpies
      .spy(hosted, 'prepareCrewStationDatabase')
      .mockImplementation(async () => {
        order.push('verify-database')
        return prepared
      })
    const config = composeApplicationConfigurationBinding({
      kind: 'file',
      configPath: '/unused/rfc394/config.json',
    })
    const system: hosted.CrewStationSystemSelections = {
      database: harness.db,
      applicationConfiguration: config,
      databaseInstallation: {} as hosted.CrewStationSystemSelections['databaseInstallation'],
      executionAuthority: {
        ...createStandbyExecutionAuthority({ reason: 'fixture' }),
        instanceId: 'rfc394',
        start() {},
        drainMigrationWith() {},
      },
      mutationFence: {
        current: () => {
          throw new Error('factory must not acquire execution')
        },
        assertHeld: async () => {},
      },
      platform: {
        async get<T>() {
          order.push('read-capabilities')
          return { protocolVersion: 3, releaseId: 'rfc394', agentProfiles: [] } as T
        },
        async post() {
          throw new Error('factory must not dispatch')
        },
        async *stream<T>(): AsyncGenerator<T> {
          yield* []
        },
      },
      secretBox: createSecretBoxFromKey(Buffer.alloc(32, 39)),
    }
    const compose = scopedSpies
      .spy(hosted, 'composeCrewStationSystemSelections')
      .mockImplementation(async ({ prepared: received }) => {
        expect(received).toBe(prepared)
        order.push('compose-system')
        return system
      })
    const env = {
      AW_DEPLOYMENT_MODE: 'crewstation',
      CS_PROJECT: 'aw',
      CS_SERVICE: 'backend',
      CS_DATABASE_URL: 'postgres://fixture/aw',
      CS_JWKS_URL: 'http://fixture/jwks',
      CS_PLATFORM_API_URL: 'http://fixture',
      CS_OBJECTS_URL: 'http://fixture/objects',
      CS_OBJECT_SPACE_ID: 'rfc394',
      PORT: '4010',
      AW_SECRET_KEY: Buffer.alloc(32, 39).toString('base64'),
      AW_AGENT_PROFILES: JSON.stringify([
        {
          protocol: 'opencode',
          model: null,
          agentProfileId: '00000000-0000-4000-8000-000000000394',
        },
      ]),
    }
    const f = probeInput('claude-code')
    const detect = scopedSpies.spy(git, 'detectGitCapabilities')
    const probe = scopedSpies.spy(getRuntimeDriver('claude-code'), 'probe')
    const indexes: unknown[] = []
    const leaseTables: unknown[] = []
    const isolated = await runLeftWorking(harness.db)
    try {
      // RFC-739: the profile hands both texts about the event sources to their reader, which refuses before the database is
      // touched.
      for (const [changed, refusal] of [
        [{ AW_EVENT_SOURCES: '{' }, 'JSON'],
        [
          { AW_EVENT_TYPE_IDS: '["01900000-0000-7000-8000-000000000394"]' },
          'AW_EVENT_SOURCES does not match the manifest event subscriptions',
        ],
      ] as const)
        await expect(composeCrewStationProfile({ ...env, ...changed })).rejects.toThrow(refusal)
      expect(order).toEqual([])
      for (const factory of [
        composeCrewStationProfile,
        (environment: typeof env) => selectDeployment(environment).profile(),
      ]) {
        order.length = 0
        const profile = await factory(env)
        // RFC-709: each composed profile builds its own host state (the call-graph index cache); RFC-710: and the
        // materialization leases, which the hosted workspace binding's maintenance predicate reads.
        expect(Object.keys(profile.selections.hostState)).toEqual([
          'callGraphIndex',
          'materializingSpaces',
        ])
        indexes.push(profile.selections.hostState.callGraphIndex)
        const leases = profile.selections.hostState.materializingSpaces
        leaseTables.push(leases)
        const filesystem = profile.selections.workspaceMaintenanceFilesystem
        expect(await filesystem.isMaterializingTask('rfc710-task')).toBe(false)
        leases.set('rfc710-task', { dir: '/work', startedAt: 1 })
        expect(await filesystem.isMaterializingTask('rfc710-task')).toBe(true)
        leases.delete('rfc710-task')
        expect(order).toEqual(['verify-database', 'compose-system', 'read-capabilities'])
        // RFC-370: Source Control is told what still runs on the platform; without a word from there, the workspace of
        // that run is left as it is.
        const isolation = await profile.selections.isolationWorkspaces.bind({
          taskId: 'task',
          repositories: [
            {
              repositoryRef: repoRef('cs-workspace:task/repos/repo'),
              workspaceRef: wsRef('cs-workspace:task/worktrees/task'),
              mount: '',
              baseBranch: 'main',
            },
          ],
        })
        expect(
          await isolation.discard({
            taskId: 'task',
            key: 'run',
            dbNodeRunId: 'run',
            isolationRef: isolated,
            workspaceRef: isolated,
            passthrough: false,
            repositories: [],
          }),
        ).toEqual({ retained: true })
        expect(profile.kind).toBe('crewstation')
        expect(profile.requiredProvider).toBe('postgresql')
        expect(profile.listen).toEqual({ host: '0.0.0.0', port: 4010 })
        expect(profile.frontendMarker).toBe('crewstation')
        expect(Object.keys(profile).sort()).toEqual([
          'frontendMarker',
          'hostChecks',
          'kind',
          'listen',
          'requiredProvider',
          'selections',
        ])
        expect(Object.keys(profile.selections).sort()).toEqual([...HOSTED_SELECTION_KEYS].sort())
        // RFC-428: the shadowed portArtifactContentEffects left the hosted selections (69 → 68);
        // RFC-429: the evidence group collapsed into evidenceArtifacts (68 → 64);
        // RFC-430: three derivable selections left (64 → 61); RFC-431: graph-development artifacts (62); RFC-531: the
        // remote became the mirrors and their refresh (63); RFC-709: the host state group (64); RFC-725: the workspace git
        // operations (65).
        expect(HOSTED_SELECTION_KEYS).toHaveLength(65)
        expect(profile.selections.graphDevelopmentArtifacts).toBe(
          profile.selections.evidenceArtifacts,
        )
        // RFC-432: each session-scoped selection is a closure over the one object the profile built.
        for (const key of SESSION_FACTORY_SELECTIONS) {
          const factory = profile.selections[key] as (session: never) => unknown
          expect(typeof factory).toBe('function')
          const built = factory(undefined as never)
          expect(built).toBeDefined()
          expect(factory(undefined as never)).toBe(built)
        }
        // RFC-531: the hosted mirrors are built over the store of the session that calls the selection (the registered
        // repositories live in that session's database), so each session reads through its own store.
        expect(SESSION_BUILT_SELECTIONS).toEqual(['repositoryMirrors'])
        const looked: string[] = []
        const sessionStore = {
          findCachedRepoById: async (id: string) => {
            looked.push(id)
            return null
          },
        }
        const mirrors = profile.selections.repositoryMirrors({
          store: sessionStore as never,
          secretBox: system.secretBox,
          appHome: '/rfc394-session-home',
        })
        expect(mirrors.registration.kind).toBe('remote')
        expect(mirrors.local).toBeUndefined()
        await expect(mirrors.refs('rfc394-registered')).rejects.toThrow(
          'cached repo rfc394-registered not found',
        )
        expect(looked).toEqual(['rfc394-registered'])
        expect(profile.selections.applicationConfiguration).toBe(system.applicationConfiguration)
        // RFC-532: the hosted profile states an installation over the release's installation port (the release Job
        // installed the database, so admitting it does nothing).
        expect(profile.selections.databaseInstallation).not.toBe(system.databaseInstallation)
        expect(Object.isFrozen(profile.selections.databaseInstallation)).toBe(true)
        expect(
          await profile.selections.databaseInstallation.admit(undefined as never),
        ).toBeUndefined()
        // RFC-433: the platform's box, handed out after the startup lock by a closure over it.
        expect(typeof profile.selections.secretBox).toBe('function')
        expect(profile.selections.secretBox()).toBe(system.secretBox)
        expect(await firstRefusal(profile, f.input)).toBeNull()
        expect(f.info).toHaveBeenCalledWith(
          'execution runs on the platform; local git and runtime probes skipped',
        )
        expect(detect).not.toHaveBeenCalled()
        expect(probe).not.toHaveBeenCalled()
        await profile.selections.executionAuthority.close()
      }
      expect(indexes).toHaveLength(2)
      expect(indexes[0]).not.toBe(indexes[1])
      expect(leaseTables).toHaveLength(2)
      expect(leaseTables[0]).not.toBe(leaseTables[1])
    } finally {
      probe.mockRestore()
      detect.mockRestore()
      compose.mockRestore()
      prepare.mockRestore()
      f.restore()
    }
  })
})
