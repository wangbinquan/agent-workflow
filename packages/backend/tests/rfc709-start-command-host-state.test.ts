// RFC-709 (RFC-294 S20) — host-scoped state across a provider switch, through the real `startCommand`.
//
// Why this test exists: RFC-698 and RFC-709 keep host-scoped state the source and candidate provider applications of one
// daemon share — RFC-698's OIDC login flow table (built once per daemon start in `startCommand`, threaded through the
// session input) and RFC-709's call-graph index cache and RFC-710's materialization leases (built once per deployment
// profile, in `hostState`), and RFC-711's script dependency builds (built once per profile in `standaloneSelections` and
// captured by its task run selection). Their guards pin
// the wiring statically (both `composeDaemonSession` calls spread one frozen session input), but nothing drove the real
// start sequence: RFC-698 design §8 recorded that as a gap, and RFC-709's implementation gate found a spread that replaces
// the group (mutation N01) getting past every committed test. This drives `startCommand` (a fixture shaped like the
// rfc394 start sequence) through the initial session composition AND the provider-switch candidate composition
// (`sessionFactory.create`) and checks: both sessions receive the profile's `hostState.callGraphIndex` and the daemon
// start's `oidcLoginFlows`; the candidate session's maintenance invalidates the source session's cache; a second daemon
// start of the same profile keeps the profile's cache but builds a new login flow table (the two host scopes: profile and
// daemon start); another profile brings its own cache.
import * as epochBoot from '@/modules/system-operations/infrastructure/epochSwitch/bootAdmission'
import { afterAll, expect, mock, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { useScopedSpy } from './helpers/scopedSpy'
import { DEFAULT_CONFIG } from '@agent-workflow/shared'
import { createSecretBoxFromKey } from '@/platform/crypto/secretBox'
import { startCommand } from '@/bootstrap/daemonStart'
import { standaloneSelections } from '@/bootstrap/standalone'
import { deploymentSelectionsOf } from '@/bootstrap/deploymentSelections'
import type { WorkspaceContentSnapshotRef } from '@/modules/source-control/public/types'
import type { DeploymentProfile, DeploymentSelections } from '@/bootstrap/deploymentProfile'
import * as sessionGraph from '@/bootstrap/daemonSession'
import type { ComposedDaemonProviderSession } from '@/bootstrap/daemonSessionInput'
import * as bootstrap from '@/bootstrap/daemonProviderBootstrap'
import * as operations from '@/modules/system-operations/composition'
import * as database from '@/modules/system-operations/composition/daemonDatabase'
import * as migrations from '@/platform/persistence/migration/migrationsFolder'
import * as logging from '@/platform/logging/logger'
import * as tokens from '@/platform/crypto/tokenFile'
import * as providerRuntime from '@/platform/persistence/databaseProviderRuntime'
import { composeApplicationConfigurationBinding } from '@/modules/system-operations/composition/applicationConfiguration'
import type {
  RepositoryClassIndex,
  RepositoryRevisionContent,
} from '@/modules/source-control/public/participants'

const scopedSpies = useScopedSpy()
const DIRS: string[] = []
afterAll(() => {
  for (const dir of DIRS) rmSync(dir, { recursive: true, force: true })
})

function standaloneProfile(appHome: string): DeploymentProfile {
  const configuration = { ...DEFAULT_CONFIG, bindHost: 'config-host', bindPort: 6100 }
  const applicationConfiguration = composeApplicationConfigurationBinding({
    kind: 'file',
    configPath: join(appHome, 'config.json'),
    queries: { read: async () => configuration },
  })
  const secretBox = createSecretBoxFromKey(Buffer.alloc(32, 43))
  return {
    kind: 'standalone',
    frontendMarker: null,
    requiredProvider: null,
    listen: {},
    selections: {
      ...standaloneSelections({ appHome }),
      applicationConfiguration,
      taskArchive: {} as NonNullable<DeploymentSelections['taskArchive']>,
      secretBox: () => secretBox,
    },
    hostChecks: [],
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function runOnce(profile: DeploymentProfile): Promise<any[]> {
  const stop = new Error('rfc709-stop-before-listening')
  const log = logging.createLogger('rfc709-start')
  const lease: operations.DaemonStartupLease = {
    diagnostics: {},
    release: mock(async () => {}),
    releaseOnExit() {},
    recoveryAuthority: ({ daemonGeneration }) => ({
      daemonGeneration,
      acquiredAt: 1,
      receiptDigest: 'fixture',
    }),
  }
  scopedSpies.spy(operations, 'composeDaemonStartupLease').mockResolvedValue(lease)
  scopedSpies.spy(logging, 'configureLogger').mockImplementation(() => {})
  scopedSpies.spy(logging, 'createLogger').mockReturnValue(log)
  scopedSpies
    .spy(migrations, 'resolveMigrationsFolder')
    .mockResolvedValue('/unused/rfc709/migrations')
  scopedSpies.spy(epochBoot, 'readEpochBootFacts').mockReturnValue({
    sourceExists: false,
    pointer: null,
    provider: 'sqlite',
    operation: null,
    rfc349Operation: null,
    activationReceiptDigest: null,
    targetState: null,
    rollbackIncomplete: false,
    schemaVersion: null,
    emptyDatabaseFile: null,
    unnamedDatabase: null,
    rollbackBegun: false,
    openRestore: null,
    restorePending: false,
  })
  scopedSpies.spy(database, 'prepareDaemonDatabaseProviderForBoot').mockResolvedValue({
    databaseConfig: { provider: 'sqlite' },
    runtime: { provider: 'sqlite', generation: { payload: { generationId: 'g1' } } },
  } as Awaited<ReturnType<typeof database.prepareDaemonDatabaseProviderForBoot>>)
  scopedSpies.spy(tokens, 'ensureTokenFile').mockReturnValue('rfc709-token')
  const nextProvider = {
    provider: 'postgresql',
    generation: { payload: { generationId: 'g2' } },
    close: async () => {},
  }
  scopedSpies
    .spy(providerRuntime, 'resolveDatabaseProviderRuntime')
    .mockReturnValue(nextProvider as never)
  scopedSpies
    .spy(providerRuntime, 'selectedDatabaseConfiguration')
    .mockReturnValue({ provider: 'postgresql' } as never)
  const session = {
    application: { core: { authRuntime: { isBootstrapRequired: async () => false } } },
    session: { resume: async () => {}, provider: 'postgresql', generationId: 'g2' },
  } as unknown as ComposedDaemonProviderSession
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const received: any[] = []
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  scopedSpies.spy(sessionGraph, 'composeDaemonSession').mockImplementation(async (input: any) => {
    received.push(input)
    return session
  })
  scopedSpies
    .spy(bootstrap, 'composeDaemonProviderBootstrap')
    .mockImplementation(
      async <Application, WebSocket>(
        options: bootstrap.ComposeDaemonProviderBootstrapInput<Application, WebSocket>,
      ) => {
        const initial = await options.composeInitial(
          {} as Parameters<typeof options.composeInitial>[0],
        )
        // The provider switch: the candidate session is composed from the same frozen session input.
        await options.sessionFactory.create(
          { operationId: 'op-1', provider: 'postgresql', generationId: 'g2' } as Parameters<
            typeof options.sessionFactory.create
          >[0],
          {} as Parameters<typeof options.sessionFactory.create>[1],
        )
        return { initial, bootstrap: {} as bootstrap.DaemonProviderBootstrap<WebSocket> }
      },
    )
  scopedSpies.spy(Bun, 'serve').mockImplementation(() => {
    throw stop
  })
  scopedSpies.spy(process, 'exit').mockImplementation((): never => {
    throw new Error('exit')
  })
  await expect(startCommand(profile, {}, undefined)).rejects.toThrow(stop.message)
  return received
}

/** RFC-730: one content snapshot identity (the worktree does not change between the reads below). */
const SNAPSHOT = 'rfc709-start-snapshot' as WorkspaceContentSnapshotRef

function countingContent() {
  let builds = 0
  const content = {
    classIndex: async (): Promise<RepositoryClassIndex> => {
      builds += 1
      return new Map()
    },
  } as unknown as RepositoryRevisionContent
  return { content, builds: () => builds }
}

test('both provider sessions receive the profile host state and the daemon start’s login flows; the candidate maintenance invalidates the source cache', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rfc709-start-'))
  DIRS.push(dir)
  const profile = standaloneProfile(dir)
  const host = profile.selections.hostState
  const received = await runOnce(profile)
  expect(received).toHaveLength(2)
  expect(received[0]!.provider).not.toBe(received[1]!.provider)
  // Identity at the session input.
  expect(received[0]!.hostState).toBe(host)
  expect(received[1]!.hostState).toBe(host)
  expect(received[0]!.hostState.callGraphIndex).toBe(host.callGraphIndex)
  expect(received[1]!.hostState.callGraphIndex).toBe(host.callGraphIndex)
  // RFC-710: the materialization leases are the profile's too — one registry for both provider sessions.
  expect(received[0]!.hostState.materializingSpaces).toBe(host.materializingSpaces)
  expect(received[1]!.hostState.materializingSpaces).toBe(host.materializingSpaces)
  // RFC-711: the script dependency builds are the profile's — both provider sessions receive its one task run selection.
  expect(received[0]!.taskRunSelection).toBe(profile.selections.taskRunSelection)
  expect(received[1]!.taskRunSelection).toBe(profile.selections.taskRunSelection)
  expect(received[1]!.workspaceMaintenanceFilesystem).toBe(
    received[0]!.workspaceMaintenanceFilesystem,
  )
  // RFC-698: one daemon start, one login flow table, the same in both provider sessions.
  expect(received[0]!.oidcLoginFlows).toBeDefined()
  expect(received[1]!.oidcLoginFlows).toBe(received[0]!.oidcLoginFlows)
  // Identity at the application input each session builds (`daemonSession.ts` spreads `deploymentSelectionsOf(input)`).
  const forwarded = received.map((input) => deploymentSelectionsOf(input))
  expect(forwarded[0]!.hostState.callGraphIndex).toBe(host.callGraphIndex)
  expect(forwarded[1]!.hostState.callGraphIndex).toBe(host.callGraphIndex)
  // Behaviour: the source session's index is reused by the candidate; the candidate's maintenance removes the worktree
  // and the source session's next read rebuilds.
  const worktree = join(dir, 'worktrees', 'w1')
  mkdirSync(worktree, { recursive: true })
  const counting = countingContent()
  // RFC-730: the cache is keyed by the content's snapshot identity as well (one unchanged identity here).
  await forwarded[0]!.hostState.callGraphIndex.classIndexFor(worktree, SNAPSHOT, counting.content)
  await forwarded[1]!.hostState.callGraphIndex.classIndexFor(worktree, SNAPSHOT, counting.content)
  expect(counting.builds()).toBe(1)
  const removed = await forwarded[1]!.workspaceMaintenanceFilesystem.removeWorkspace(
    {
      id: 'rfc709-task',
      status: 'done',
      repoPath: worktree,
      worktreePath: worktree,
      branch: 'b',
      baseBranch: 'main',
      spaceKind: 'scratch',
      startedAt: 1,
      finishedAt: 2,
      workspacePruningAt: 3,
      workspacePruneCause: null,
      workspacePrunedAt: null,
      lifecycleEventRevision: 0,
    },
    [],
  )
  expect(removed).toBe(true)
  expect(existsSync(worktree)).toBe(false)
  await forwarded[0]!.hostState.callGraphIndex.classIndexFor(worktree, SNAPSHOT, counting.content)
  expect(counting.builds()).toBe(2)
})

test('the same profile started twice keeps its cache but builds a new login flow table; another profile brings its own cache', async () => {
  const dirA = mkdtempSync(join(tmpdir(), 'rfc709-start-a-'))
  const dirB = mkdtempSync(join(tmpdir(), 'rfc709-start-b-'))
  DIRS.push(dirA, dirB)
  const profileA = standaloneProfile(dirA)
  const first = await runOnce(profileA)
  const again = await runOnce(profileA)
  const other = await runOnce(standaloneProfile(dirB))
  expect(again[0]!.hostState.callGraphIndex).toBe(first[0]!.hostState.callGraphIndex)
  expect(again[0]!.hostState.materializingSpaces).toBe(first[0]!.hostState.materializingSpaces)
  expect(again[0]!.taskRunSelection).toBe(first[0]!.taskRunSelection)
  // The login flow table is the daemon start's (RFC-698), the cache the profile's (RFC-709): a restart keeps one, not the other.
  expect(again[0]!.oidcLoginFlows).not.toBe(first[0]!.oidcLoginFlows)
  expect(again[1]!.oidcLoginFlows).toBe(again[0]!.oidcLoginFlows)
  expect(again[1]!.hostState.callGraphIndex).toBe(first[1]!.hostState.callGraphIndex)
  expect(other[0]!.hostState.callGraphIndex).not.toBe(first[0]!.hostState.callGraphIndex)
  expect(other[0]!.hostState.materializingSpaces).not.toBe(first[0]!.hostState.materializingSpaces)
  expect(other[0]!.taskRunSelection).not.toBe(first[0]!.taskRunSelection)
  expect(other[1]!.hostState.callGraphIndex).toBe(other[0]!.hostState.callGraphIndex)
})
