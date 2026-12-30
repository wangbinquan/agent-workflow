import * as epochBoot from '@/modules/system-operations/infrastructure/epochSwitch/bootAdmission'
// RFC-394: exercise the real startup sequence for listen precedence, profile forwarding and what the host is checked for.
import { expect, mock, test } from 'bun:test'
import { useScopedSpy } from './helpers/scopedSpy'
import { DEFAULT_CONFIG } from '@agent-workflow/shared'
import { createSecretBoxFromKey } from '@/platform/crypto/secretBox'
import { startCommand } from '@/bootstrap/daemonStart'
import { standaloneSelections } from '@/bootstrap/standalone'
import type {
  DeploymentProfile,
  DeploymentSelections,
  HostCheckInput,
} from '@/bootstrap/deploymentProfile'
import type { DevelopmentOverlay } from '@/bootstrap/developmentReload'
import * as sessionGraph from '@/bootstrap/daemonSession'
import type { ComposedDaemonProviderSession } from '@/bootstrap/daemonSessionInput'
import * as bootstrap from '@/bootstrap/daemonProviderBootstrap'
import * as operations from '@/modules/system-operations/composition'
import * as database from '@/modules/system-operations/composition/daemonDatabase'
import * as migrations from '@/platform/persistence/migration/migrationsFolder'
import * as logging from '@/platform/logging/logger'
import * as tokens from '@/platform/crypto/tokenFile'
import { composeApplicationConfigurationBinding } from '@/modules/system-operations/composition/applicationConfiguration'

const scopedSpies = useScopedSpy()

function fixture(input: {
  launch?: { host?: string; port?: number }
  listen?: DeploymentProfile['listen']
  /** What the deployment's host checks answer, in order. */
  refusals?: readonly (string | null)[]
  development?: DevelopmentOverlay
  deployment?: Pick<DeploymentProfile, 'kind' | 'frontendMarker'>
}) {
  const events: string[] = []
  const stop = new Error('rfc394-stop-before-listening')
  const exit = new Error('rfc394-process-exit')
  const log = logging.createLogger('rfc394-start')
  const configuration = { ...DEFAULT_CONFIG, bindHost: 'config-host', bindPort: 6100 }
  const release = mock(async () => {
    await Promise.resolve()
    events.push('release')
  })
  const lease: operations.DaemonStartupLease = {
    diagnostics: {},
    release,
    releaseOnExit() {},
    recoveryAuthority: ({ daemonGeneration }) => ({
      daemonGeneration,
      acquiredAt: 1,
      receiptDigest: 'fixture',
    }),
  }
  const applicationConfiguration = composeApplicationConfigurationBinding({
    kind: 'file',
    configPath: '/unused/rfc394/config.json',
    queries: { read: async () => configuration },
  })
  const taskArchive = {} as NonNullable<DeploymentSelections['taskArchive']>
  const secretBox = createSecretBoxFromKey(Buffer.alloc(32, 39))
  const profile: DeploymentProfile = {
    kind: input.deployment?.kind ?? 'standalone',
    frontendMarker: input.deployment === undefined ? null : input.deployment.frontendMarker,
    requiredProvider: null,
    listen: input.listen ?? {},
    // RFC-431: a standalone profile states its selections; the fixture replaces three of them.
    selections: {
      ...standaloneSelections({ appHome: '/unused/rfc394' }),
      applicationConfiguration,
      taskArchive,
      // RFC-433: the secret box is opened after the startup lock; the fixture's factory hands out one box.
      secretBox: () => secretBox,
    },
    hostChecks: (input.refusals ?? [null]).map(
      (refusal, index) => async (facts: HostCheckInput) => {
        expect(Object.keys(facts).sort()).toEqual(['config', 'log'])
        expect(facts.config).toBe(configuration)
        expect(facts.log).toBe(log)
        events.push(`check ${index + 1}`)
        return refusal
      },
    ),
  }
  // RFC-428: the startup lease is no deployment selection; the fixture replaces the composed native lease.
  const startupLease = scopedSpies
    .spy(operations, 'composeDaemonStartupLease')
    .mockResolvedValue(lease)
  const configLogger = scopedSpies.spy(logging, 'configureLogger').mockImplementation(() => {})
  const createLogger = scopedSpies.spy(logging, 'createLogger').mockReturnValue(log)
  const migration = scopedSpies
    .spy(migrations, 'resolveMigrationsFolder')
    .mockResolvedValue('/unused/rfc394/migrations')
  const epochFacts = scopedSpies.spy(epochBoot, 'readEpochBootFacts').mockReturnValue({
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
  const prepared = scopedSpies
    .spy(database, 'prepareDaemonDatabaseProviderForBoot')
    .mockResolvedValue({
      databaseConfig: { provider: 'sqlite' },
      runtime: { provider: 'sqlite', generation: { payload: { generationId: 'rfc394' } } },
    } as Awaited<ReturnType<typeof database.prepareDaemonDatabaseProviderForBoot>>)
  const token = scopedSpies.spy(tokens, 'ensureTokenFile').mockReturnValue('rfc394-token')
  const session = {
    application: { core: { authRuntime: { isBootstrapRequired: async () => false } } },
    session: { resume: async () => {} },
  } as unknown as ComposedDaemonProviderSession
  const composeSession = scopedSpies
    .spy(sessionGraph, 'composeDaemonSession')
    .mockResolvedValue(session)
  const composeBootstrap = scopedSpies
    .spy(bootstrap, 'composeDaemonProviderBootstrap')
    .mockImplementation(
      async <Application, WebSocket>(
        options: bootstrap.ComposeDaemonProviderBootstrapInput<Application, WebSocket>,
      ) => {
        const initial = await options.composeInitial(
          {} as Parameters<typeof options.composeInitial>[0],
        )
        return { initial, bootstrap: {} as bootstrap.DaemonProviderBootstrap<WebSocket> }
      },
    )
  const serve = scopedSpies.spy(Bun, 'serve').mockImplementation(() => {
    throw stop
  })
  const error = scopedSpies.spy(console, 'error').mockImplementation((message) => {
    events.push('print:' + String(message))
  })
  const terminate = scopedSpies.spy(process, 'exit').mockImplementation((): never => {
    events.push('exit')
    throw exit
  })
  return {
    profile,
    lease,
    applicationConfiguration,
    taskArchive,
    secretBox,
    prepared,
    composeSession,
    serve,
    terminate,
    events,
    stop,
    exit,
    run: () => startCommand(profile, input.launch ?? {}, input.development),
    restore() {
      startupLease.mockRestore()
      terminate.mockRestore()
      error.mockRestore()
      serve.mockRestore()
      composeBootstrap.mockRestore()
      composeSession.mockRestore()
      token.mockRestore()
      prepared.mockRestore()
      epochFacts.mockRestore()
      migration.mockRestore()
      createLogger.mockRestore()
      configLogger.mockRestore()
    },
  }
}
for (const [name, launch, listen, expected] of [
  ['config fallback', {}, {}, { hostname: 'config-host', port: 6100 }],
  [
    'profile defaults',
    {},
    { host: 'profile-host', port: 6200 },
    { hostname: 'profile-host', port: 6200 },
  ],
  [
    'CLI overrides',
    { host: 'cli-host', port: 6300 },
    { host: 'profile-host', port: 6200 },
    { hostname: 'cli-host', port: 6300 },
  ],
  [
    'independent host fallback and ephemeral port',
    { port: 0 },
    { host: 'profile-host' },
    { hostname: 'profile-host', port: 0 },
  ],
] as const)
  test('listen precedence: ' + name, async () => {
    const f = fixture({ launch, listen })
    try {
      await expect(f.run()).rejects.toThrow(f.stop.message)
      expect(f.serve.mock.calls[0]![0]).toMatchObject(expected)
      expect(f.composeSession).toHaveBeenCalledTimes(1)
      const received = f.composeSession.mock.calls[0]![0]
      expect(received.requiredProvider).toBeNull()
      expect(received.deploymentKind).toBe('standalone')
      expect(received.frontendMarker).toBeNull()
      expect(received.taskArchive).toBe(f.taskArchive)
      expect(received.applicationConfiguration).toBe(f.applicationConfiguration)
      expect(received.secretBox).toBe(f.secretBox)
      expect(received).not.toHaveProperty('startupLease')
      expect(received).not.toHaveProperty('runtimeLegacyConfiguration')
      for (const key of [
        'workspaceUploads',
        'isolationWorkspaces',
        'repositoryGitWorkspaces',
        'workspaceReads',
      ] as const)
        expect(received[key]).toBeDefined()
      expect(f.terminate).not.toHaveBeenCalled()
    } finally {
      f.restore()
    }
  })
// RFC-739: a deployment states several checks. They are asked in order, and the first refusal ends the start.
for (const [name, refusals, expected] of [
  ['a refusal', ['fatal host diagnostic', null], ['check 1', 'print:fatal host diagnostic']],
  ['an empty refusal', ['', null], ['check 1', 'print:']],
  ['the refusal of a later check', [null, 'later'], ['check 1', 'check 2', 'print:later']],
] as const)
  test(
    'every non-null answer of a host check prints, awaits release and exits 1: ' + name,
    async () => {
      const f = fixture({ refusals })
      try {
        await expect(f.run()).rejects.toThrow(f.exit.message)
        expect(f.events.slice(0, expected.length + 2)).toEqual([...expected, 'release', 'exit'])
        expect(f.terminate).toHaveBeenCalledWith(1)
        expect(f.prepared).not.toHaveBeenCalled()
        expect(f.composeSession).not.toHaveBeenCalled()
        expect(f.serve).not.toHaveBeenCalled()
      } finally {
        f.restore()
      }
    },
  )
// RFC-425: the deployment kind (execution status, lifecycle) and the SPA marker are the profile's, not the authority's:
// the fixture states the standalone (local) authority, which carries no kind, so a hosted kind can only have come
// from the profile. RFC-433: the session receives that stated authority unchanged.
for (const deployment of [
  { kind: 'standalone', frontendMarker: null },
  { kind: 'crewstation', frontendMarker: 'crewstation' },
] as const)
  test(
    'the session receives the profile deployment kind and SPA marker: ' + deployment.kind,
    async () => {
      const f = fixture({ deployment })
      try {
        await expect(f.run()).rejects.toThrow(f.stop.message)
        const received = f.composeSession.mock.calls[0]![0]
        expect(received.deploymentKind).toBe(deployment.kind)
        expect(received.frontendMarker).toBe(deployment.frontendMarker)
        expect(received.executionAuthority).toBe(f.profile.selections.executionAuthority)
        expect(received.executionAuthority.current().kind).toBe('active')
      } finally {
        f.restore()
      }
    },
  )
test('the development overlay reaches host lifecycle and database integrity without entering selections', async () => {
  const daemonHost: DevelopmentOverlay['daemonHost'] = {
    readCurrent: () => null,
    publishReady() {},
    withdrawReady() {},
    subscribeShutdown: () => ({ close() {} }),
    announceReady() {},
    terminate: () => new Promise<never>(() => {}),
  }
  const development = { daemonHost, developmentIntegrity: { validatedDatabase: 'rfc394' } }
  const f = fixture({ development })
  try {
    await expect(f.run()).rejects.toThrow(f.stop.message)
    expect(f.composeSession.mock.calls[0]![0].daemonRuntime).toBe(daemonHost)
    expect(f.prepared.mock.calls[0]![0].file.sqliteOptions.developmentIntegrity).toBe(
      development.developmentIntegrity,
    )
    expect('daemonHost' in f.profile.selections).toBe(false)
    expect('developmentIntegrity' in f.profile.selections).toBe(false)
  } finally {
    f.restore()
  }
})
