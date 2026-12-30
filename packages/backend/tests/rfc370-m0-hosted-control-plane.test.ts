// RFC-370 M0 — the CrewStation-hosted control plane around the shared boot
// (design/RFC-370-crewstation-hosted-deployment/redesign-v2-20261014.md §3.1, §3.2, §3.7, §5.1).
// Locks: the deployment is chosen explicitly and the hosted inputs are all
// validated at once; a hosted standby instance serves HTTP while its background
// set waits for execution authority (standalone factories are untouched);
// leaving authority exits non-zero through the normal drain; capabilities not
// available yet are refused with their reason; the SPA learns the deployment
// from the served page; the platform probes answer without authority; and the
// Manifest is rendered from a validated profile.
import { expect, test } from 'bun:test'
import { DomainError } from '@/platform/errors/domainErrors'
import { readFileSync } from 'node:fs'
import { Hono } from 'hono'
import { parse as parseYaml } from 'yaml'
import { selectDeployment } from '@/bootstrap/deployment'
import {
  createExecutionExitRequests,
  startOnExecutionActive,
} from '@/bootstrap/executionActivation'
import type { DaemonProviderRuntimeHandleFactory } from '@/bootstrap/daemonProviderRuntimeSession'
import {
  getEmbeddedFrontendResponse,
  withDeploymentMarker,
} from '@/platform/embedded/embeddedFiles'
import {
  createPluginOperationDescriptors,
  createResourcePackageOperationDescriptors,
} from '@/modules/resource-catalog/application/catalogOperationDescriptors'
import { invokeOperation } from '@/platform/operations/invoke'
import { runDaemonHostApplication } from '@/modules/system-operations/application/daemonHostApplication'
import type { ExecutionFence } from '@/modules/system-operations/application/ports/executionAuthority'
import { crewStationDatabaseConfig } from '@/modules/system-operations/infrastructure/crewstation/deploymentDatabase'
import {
  CrewStationEnvironmentError,
  readCrewStationDatabaseEnvironment,
  readCrewStationEnvironment,
  readCrewStationObjectEnvironment,
} from '@/modules/system-operations/infrastructure/crewstation/deploymentEnvironment'
import {
  DeploymentModeError,
  readDeploymentMode,
} from '@/modules/system-operations/infrastructure/deploymentMode'
import {
  createCrewStationExecutionAuthority,
  CREWSTATION_STANDBY_REASONS,
} from '@/modules/system-operations/infrastructure/crewstation/crewStationExecutionAuthority'
import { CrewStationApiError } from '@/platform/crewstation/platformApi'
import { createLogger } from '@/platform/logging/logger'
import { mountHealthRoutes } from '@/modules/system-operations/inbound/http/healthRoutes'
import {
  parseDeploymentProfile,
  renderCrewStationManifest,
} from '../../../scripts/lib/crewstation-manifest'

const KEY = Buffer.alloc(32, 7).toString('base64')
const HOSTED_ENV = {
  CS_PROJECT: 'agent-workflow',
  CS_SERVICE: 'agent-workflow',
  CS_DATABASE_URL: 'postgres://u:p@db:5432/aw',
  CS_JWKS_URL: 'http://api.svc.cs.internal/.well-known/jwks.json',
  CS_PLATFORM_API_URL: 'http://api.svc.cs.internal',
  PORT: '3000',
  AW_SECRET_KEY: KEY,
}

test('the deployment is selected explicitly; standalone needs nothing', async () => {
  expect(readDeploymentMode({})).toBe('standalone')
  expect(readDeploymentMode({ AW_DEPLOYMENT_MODE: 'standalone' })).toBe('standalone')
  expect(readDeploymentMode({ AW_DEPLOYMENT_MODE: 'crewstation' })).toBe('crewstation')
  // Platform variables alone never switch the deployment.
  expect(readDeploymentMode(HOSTED_ENV)).toBe('standalone')
  expect(() => readDeploymentMode({ AW_DEPLOYMENT_MODE: 'cloud' })).toThrow(DeploymentModeError)
  // RFC-431: the standalone profile states its own selections (rfc394-deployment-profile locks the set).
  expect(await selectDeployment({}).profile()).toMatchObject({
    kind: 'standalone',
    requiredProvider: null,
    listen: {},
  })
})

// RFC-370 acceptance (2026-10-17): with the standalone default of 16, the two
// release slots of one service exhausted the platform's shared PostgreSQL.
test('a hosted pool is small by default and sized by AW_DATABASE_POOL_MAX', () => {
  expect(crewStationDatabaseConfig({})).toMatchObject({
    provider: 'postgresql',
    urlEnv: 'CS_DATABASE_URL',
    poolMax: 8,
  })
  expect(crewStationDatabaseConfig({ AW_DATABASE_POOL_MAX: ' 24 ' })).toMatchObject({ poolMax: 24 })
  for (const bad of ['0', '257', '4.5', 'many'])
    expect(() => crewStationDatabaseConfig({ AW_DATABASE_POOL_MAX: bad })).toThrow(
      'AW_DATABASE_POOL_MAX must be an integer from 1 to 256',
    )
})

test('hosted inputs are validated at once and parsed', () => {
  const environment = readCrewStationEnvironment({
    ...HOSTED_ENV,
    AW_ADMIN_SUBJECTS: ' user:a, b  user:a ',
    CS_OBJECTS_URL: 'http://objects/v3/objects',
    CS_SERVICE_DOMAIN: ' svc.cs.internal ',
  })
  expect(environment).toMatchObject({
    project: 'agent-workflow',
    service: 'agent-workflow',
    port: 3000,
    objectsUrl: 'http://objects/v3/objects',
    objectSpaceId: null,
    serviceDomain: 'svc.cs.internal',
    adminSubjects: ['user:a', 'user:b'],
  })
  expect(environment.secretKey.equals(Buffer.alloc(32, 7))).toBe(true)
  expect(readCrewStationEnvironment(HOSTED_ENV).objectsUrl).toBeNull()
  expect(readCrewStationEnvironment(HOSTED_ENV).serviceDomain).toBeNull()

  let error: unknown
  try {
    readCrewStationEnvironment({
      PORT: '99999',
      AW_SECRET_KEY: 'c2hvcnQ=',
      CS_JWKS_URL: 'relative',
    })
  } catch (caught) {
    error = caught
  }
  expect(error).toBeInstanceOf(CrewStationEnvironmentError)
  expect((error as CrewStationEnvironmentError).problems).toEqual([
    'CS_PROJECT is required',
    'CS_SERVICE is required',
    'CS_DATABASE_URL is required',
    'CS_PLATFORM_API_URL is required',
    'PORT must be a TCP port number, got "99999"',
    'CS_JWKS_URL must be an absolute URL',
    'AW_SECRET_KEY must be 32 random bytes encoded as base64 (for example `openssl rand -base64 32`)',
  ])
  expect(readCrewStationDatabaseEnvironment(HOSTED_ENV)).toEqual({
    project: 'agent-workflow',
    service: 'agent-workflow',
  })
  expect(() => readCrewStationDatabaseEnvironment({ CS_PROJECT: 'p' })).toThrow(
    CrewStationEnvironmentError,
  )
})

// RFC-739: the hosted daemon and its maintenance thread both keep content in the platform's object storage; the reader says so
// for both, naming who asked.
for (const purpose of ['hosted artifacts', 'hosted maintenance'] as const)
  test(`${purpose} need the object storage of the platform`, () => {
    const objects = { CS_OBJECTS_URL: 'http://objects/v3/objects', CS_OBJECT_SPACE_ID: 'space' }
    expect(readCrewStationObjectEnvironment({ ...HOSTED_ENV, ...objects }, purpose)).toMatchObject({
      project: 'agent-workflow',
      objectsUrl: 'http://objects/v3/objects',
      objectSpaceId: 'space',
    })
    const missing = `CS_OBJECTS_URL and CS_OBJECT_SPACE_ID are required for ${purpose}`
    for (const given of [
      {},
      { CS_OBJECTS_URL: objects.CS_OBJECTS_URL },
      { CS_OBJECT_SPACE_ID: objects.CS_OBJECT_SPACE_ID },
    ])
      expect(() => readCrewStationObjectEnvironment({ ...HOSTED_ENV, ...given }, purpose)).toThrow(
        missing,
      )
    // Everything else that is wrong is said first, and all of it at once.
    expect(() => readCrewStationObjectEnvironment({ PORT: '3000' }, purpose)).toThrow(
      CrewStationEnvironmentError,
    )
  })

// RFC-733: until then this case tested the M0 double (`standbyExecutionAuthority.ts`, no production caller since M1).
test('a hosted instance whose lease another instance holds stays on standby with its reason', async () => {
  const claimed = Promise.withResolvers<void>()
  const refuse = (): never => {
    claimed.resolve()
    throw new CrewStationApiError(409, 'conflict', 'held by another instance', {
      code: 'execution_lease_busy',
    })
  }
  const authority = createCrewStationExecutionAuthority({
    platform: {
      get: async () => refuse(),
      post: async () => refuse(),
      stream: () => refuse(),
    },
    control: { read: async () => null, write: async () => {} },
    acceptedTaskContractVersions: ['aw-task-v1'],
    log: createLogger('rfc370-m0-standby'),
    tickMs: 1,
  })
  try {
    // RFC-425: the authority answers whether this instance may execute; the deployment kind is the profile's.
    expect(authority).not.toHaveProperty('mode')
    expect(authority.current()).toEqual({
      kind: 'standby',
      reason: CREWSTATION_STANDBY_REASONS.claiming,
    })
    authority.start()
    await claimed.promise
    const outcome = await Promise.race([
      authority.whenActive().then(() => 'active'),
      new Promise((resolve) => setTimeout(() => resolve('still-standby'), 20)),
    ])
    expect(outcome).toBe('still-standby')
    expect(authority.current()).toEqual({
      kind: 'standby',
      reason: CREWSTATION_STANDBY_REASONS.busy,
    })
    expect(typeof authority.onLost(() => {})).toBe('function')
  } finally {
    await authority.close()
  }
})

function controllableAuthority(kind: 'active' | 'standby') {
  let activate!: (fence: ExecutionFence) => void
  const active = new Promise<ExecutionFence>((resolve) => {
    activate = resolve
  })
  return {
    authority: {
      current: () =>
        kind === 'active'
          ? ({ kind: 'active', fence: { epoch: 1, token: 't' } } as const)
          : ({ kind: 'standby', reason: null } as const),
      whenActive: () => active,
    },
    activate: () => activate({ epoch: 2, token: 'lease' }),
  }
}

function recordingFactory(log: string[], fail = false): DaemonProviderRuntimeHandleFactory {
  return {
    id: 'worker',
    start() {
      if (fail) throw new Error('start failed')
      log.push('start')
      return { stop: () => void log.push('stop'), drain: () => void log.push('drain') }
    },
  }
}

const lifecycle = { operationId: 'op', provider: 'postgresql', generationId: 'g' } as never

test('a standalone authority keeps the background factory unchanged', () => {
  const factory = recordingFactory([])
  expect(startOnExecutionActive(controllableAuthority('active').authority, factory, () => {})).toBe(
    factory,
  )
})

test('a standby instance starts its background set on activation only', async () => {
  const log: string[] = []
  const gate = controllableAuthority('standby')
  const handle = await startOnExecutionActive(
    gate.authority,
    recordingFactory(log),
    () => {},
  ).start(lifecycle)
  await Promise.resolve()
  expect(log).toEqual([])
  gate.activate()
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(log).toEqual(['start'])
  await handle.drain()
  await handle.stop()
  expect(log).toEqual(['start', 'drain', 'stop'])

  const never: string[] = []
  const stopped = controllableAuthority('standby')
  const waiting = await startOnExecutionActive(
    stopped.authority,
    recordingFactory(never),
    () => {},
  ).start(lifecycle)
  await waiting.stop()
  stopped.activate()
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(never).toEqual([])

  const failures: unknown[] = []
  const failing = controllableAuthority('standby')
  await startOnExecutionActive(failing.authority, recordingFactory([], true), (error) =>
    failures.push(error),
  ).start(lifecycle)
  failing.activate()
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(failures).toHaveLength(1)
})

test('exit requests made before the host subscribes are delivered once it does', () => {
  const exits = createExecutionExitRequests()
  const seen: string[] = []
  exits.request('execution-authority-frozen')
  exits.subscribe((reason) => seen.push(reason))
  exits.request('execution-activation-failed')
  expect(seen).toEqual(['execution-authority-frozen', 'execution-activation-failed'])
})

test('leaving execution authority drains and exits non-zero', async () => {
  const steps: string[] = []
  let requestExit!: (reason: string) => void
  let terminated!: (code: number) => void
  const exitCode = new Promise<number>((resolve) => {
    terminated = resolve
  })
  void runDaemonHostApplication({
    host: {
      readCurrent: () => null,
      publishReady: () => void steps.push('ready'),
      withdrawReady: () => void steps.push('withdraw'),
      subscribeShutdown: () => ({ close: () => void steps.push('control-closed') }),
      announceReady: () => {},
      terminate: (code) => {
        terminated(code)
        return new Promise<never>(() => {})
      },
    },
    databaseProvider: 'postgresql',
    readyInfo: () => ({ host: '0.0.0.0', port: 3000, url: 'http://x/', startedAt: 'now' }),
    readBootstrapRequired: () => false,
    readyBrowserUrl: () => 'http://x/',
    stopListener: () => void steps.push('listener'),
    stopApplication: () => void steps.push('application'),
    releaseAuthority: () => void steps.push('release'),
    releaseAuthorityOnExit: () => {},
    describeFailure: String,
    log: { info: () => {}, warn: () => {} },
    exitRequests: (request) => {
      requestExit = request
    },
  })
  await new Promise((resolve) => setTimeout(resolve, 0))
  requestExit('execution-authority-frozen')
  expect(await exitCode).toBe(1)
  expect(steps).toEqual(expect.arrayContaining(['withdraw', 'listener', 'application', 'release']))
})

test('an exit request whose drain fails still exits non-zero', async () => {
  const warnings: string[] = []
  let requestExit!: (reason: string) => void
  let terminated!: (code: number) => void
  const exitCode = new Promise<number>((resolve) => {
    terminated = resolve
  })
  void runDaemonHostApplication({
    host: {
      readCurrent: () => null,
      publishReady: () => {},
      withdrawReady: () => {},
      subscribeShutdown: () => ({ close: () => {} }),
      announceReady: () => {},
      terminate: (code) => {
        terminated(code)
        return new Promise<never>(() => {})
      },
    },
    databaseProvider: 'postgresql',
    readyInfo: () => ({ host: '0.0.0.0', port: 3000, url: 'http://x/', startedAt: 'now' }),
    readBootstrapRequired: () => false,
    readyBrowserUrl: () => 'http://x/',
    stopListener: () => {},
    stopApplication: () => {},
    releaseAuthority: () => {
      throw new Error('lease release failed')
    },
    releaseAuthorityOnExit: () => {},
    describeFailure: String,
    log: { info: () => {}, warn: (message) => void warnings.push(message) },
    exitRequests: (request) => {
      requestExit = request
    },
  })
  await new Promise((resolve) => setTimeout(resolve, 0))
  requestExit('execution-activation-failed')
  // The platform restarts the instance only after it exits.
  expect(await exitCode).toBe(1)
  expect(warnings).toContain('daemon exit request drain error')
})

// Regression (found by the local hosted smoke): the operation layer rethrows only
// declared public error categories, so an undeclared 503 surfaced as a 500
// operation contract violation instead of the hosted reason.
test('hosted refusals reach the caller as 503 through the operation contracts', async () => {
  // M2 implements plugin installation on CrewStation; the contract still
  // carries a declared 503 refusal (e.g. a capability the platform lacks).
  const refusal = new DomainError(
    'hosted-capability-unavailable',
    'not available on this CrewStation-hosted deployment',
    'unavailable',
    { capability: 'plugin-install' },
  )
  const plugins = createPluginOperationDescriptors(
    {
      create: async () => {
        throw refusal
      },
    } as never,
    {} as never,
    {} as never,
    {} as never,
  )
  await expect(
    invokeOperation(plugins.create, {} as never, { name: 'hosted-plugin', spec: 'plugin@1.0.0' }),
  ).rejects.toBe(refusal)
  for (const operation of [
    plugins.create,
    plugins.update,
    plugins.checkUpdate,
    plugins.upgrade,
    plugins.reinstall,
  ]) {
    expect(operation.publicErrors).toContain('unavailable')
  }
  const packages = createResourcePackageOperationDescriptors({} as never, {} as never)
  expect(packages.apply.publicErrors).toContain('unavailable')
})

test('a hosted page states its deployment; standalone pages are unchanged', async () => {
  const html = '<!doctype html><html><head><title>aw</title></head><body></body></html>'
  const asset = {
    body: new TextEncoder().encode(html).buffer as ArrayBuffer,
    contentType: 'text/html',
  }
  // RFC-425: the marker is the profile's (null for standalone); the embed only injects it.
  expect(withDeploymentMarker(asset, null)).toBe(asset)
  const hosted = new TextDecoder().decode(withDeploymentMarker(asset, 'crewstation').body)
  expect(hosted).toContain('<meta name="agent-workflow-deployment" content="crewstation"></head>')
  const lookup = async (path: string) =>
    path === 'index.html'
      ? asset
      : path === 'assets/app.js'
        ? { ...asset, contentType: 'text/javascript' }
        : null
  for (const path of ['/', '/tasks/1', '/index.html']) {
    const response = await getEmbeddedFrontendResponse(path, lookup, 'crewstation')
    expect(await response!.text()).toContain('agent-workflow-deployment')
  }
  const script = await getEmbeddedFrontendResponse('/assets/app.js', lookup, 'crewstation')
  expect(await script!.text()).not.toContain('agent-workflow-deployment')
  const standalone = await getEmbeddedFrontendResponse('/', lookup)
  expect(await standalone!.text()).toBe(html)
})

test('platform probes answer without execution authority', async () => {
  let fail = false
  const app = new Hono()
  mountHealthRoutes(
    app,
    {
      opencodeVersion: null,
      dbVersion: 1,
      databaseIdentity: async () => ({ provider: 'sqlite', databaseName: null }),
    },
    {
      snapshot: () => ({
        accessUpdate: { success: 0, noOp: 0, conflict: 0, rejected: 0 },
        authorityReresolution: 0,
        invalidStoredGrant: 0,
        wsTargetedRefreshFailure: 0,
      }),
    },
    {
      async countRunningTasks() {
        if (fail) throw new Error('database down')
        return 0
      },
    },
  )
  const live = await app.request('/live')
  expect(live.status).toBe(200)
  expect(await live.json()).toEqual({ alive: true })
  expect(await (await app.request('/ready')).json()).toEqual({ ready: true })
  fail = true
  const unready = await app.request('/ready')
  expect(unready.status).toBe(503)
  expect(await unready.json()).toEqual({ ready: false, reason: 'database-unavailable' })
  expect((await app.request('/live')).status).toBe(200)
})

test('the Manifest is rendered from a validated deployment profile', () => {
  const profile = parseDeploymentProfile({
    project: 'agent-workflow',
    repository: 'http://gitlab/aw/agent-workflow.git',
    branch: 'main',
    servicePlanId: '01a0bf5d-8f4b-7000-9e4b-b54e91ee9d10',
    secretKeyDefinitionId: '01a0bf5d-8f4b-7100-8000-000000000001',
    adminSubjectsDefinitionId: '01a0bf5d-8f4b-7100-8000-000000000002',
    agentProfilesDefinitionId: '01a0bf5d-8f4b-7100-8000-000000000003',
    taskProfileId: '01a0bf5d-8f4b-7100-8000-000000000004',
    taskRuntimeImageVersionId: '01a0bf5d-8f4b-7100-8000-000000000005',
    objectStoragePlanId: '01a0bf5d-8f4b-7100-8000-000000000006',
    agentProfiles: [
      {
        id: '01a0bf5d-8f4b-7100-8000-000000000007',
        name: 'OpenCode',
        compute: { kind: 'profile', profileId: '01a0bf5d-8f4b-7100-8000-000000000008' },
      },
    ],
  })
  expect(
    renderCrewStationManifest(
      'plan: {{SERVICE_PLAN_ID}}\nkey: {{SECRET_KEY_DEFINITION_ID}}\nadmins: {{ADMIN_SUBJECTS_DEFINITION_ID}}\n',
      profile,
    ),
  ).toBe(
    'plan: 01a0bf5d-8f4b-7000-9e4b-b54e91ee9d10\nkey: 01a0bf5d-8f4b-7100-8000-000000000001\nadmins: 01a0bf5d-8f4b-7100-8000-000000000002\n',
  )
  expect(profile.agentProfiles[0]?.businessConfig.nativeConfig).toEqual({
    agentDefinitions: true,
    inlineRemoteMcp: true,
    inlineLocalMcp: true,
    plugins: true,
  })
  expect(renderCrewStationManifest('{ { AGENT_PROFILES_JSON } }', profile)).toBe(
    JSON.stringify(profile.agentProfiles),
  )
  const eventsProfile = parseDeploymentProfile({
    ...profile,
    eventSourcesDefinitionId: '01a0bf5d-8f4b-7100-8000-000000000009',
    eventTypeIds: ['01a0bf5d-8f4b-7100-8000-000000000010'],
  })
  expect(
    parseYaml(
      renderCrewStationManifest('subscriptions: {{EVENT_SUBSCRIPTIONS_JSON}}', eventsProfile),
    ),
  ).toEqual({
    subscriptions: [
      {
        eventTypeId: eventsProfile.eventTypeIds![0],
        handlerPath: '/integrations/crewstation/events',
      },
    ],
  })
  expect(renderCrewStationManifest('{{ENV_JSON}}', eventsProfile)).toContain('AW_EVENT_SOURCES')
  expect(JSON.parse(renderCrewStationManifest('{{SERVICE_COMMAND_JSON}}', eventsProfile))).toEqual([
    '/usr/bin/env',
    `AW_EVENT_TYPE_IDS=${JSON.stringify(eventsProfile.eventTypeIds)}`,
    'agent-workflow',
    'start',
  ])
  // RFC-370 v3 V5: database restores come from the platform restore operation
  // (CS_DATABASE_RESTORE_REFERENCE); the release Job takes no AW restore input.
  expect(() =>
    parseDeploymentProfile({
      ...profile,
      restoreObjectDefinitionId: profile.adminSubjectsDefinitionId,
    }),
  ).toThrow('no longer supported')
  expect(renderCrewStationManifest('{{ENV_JSON}}', profile)).not.toContain('AW_RESTORE_OBJECT')
  // RFC-370 v3 V4: every hosted service declares the two parent-level recovery
  // actions; node retry/resume stay AW's own task commands, and a recovery
  // request acts as its requesting platform user (no service identity).
  expect(parseYaml(renderCrewStationManifest('{{RECOVERY_DECLARATION}}', profile))).toEqual({
    recovery: { actions: ['resume-task', 'rebuild-workspace'] },
  })
  expect(renderCrewStationManifest('{{ENV_JSON}}', profile)).not.toContain('AW_RECOVERY_IDENTITY')
  expect(() =>
    parseDeploymentProfile({
      ...profile,
      recoveryIdentityDefinitionId: profile.adminSubjectsDefinitionId,
    }),
  ).toThrow('no longer supported')
  const gitProfile = parseDeploymentProfile({
    ...profile,
    gitCredentialsDefinitionId: profile.adminSubjectsDefinitionId,
  })
  expect(JSON.parse(renderCrewStationManifest('{{ENV_JSON}}', gitProfile))).toContainEqual({
    name: 'AW_GIT_CREDENTIAL_BINDINGS',
    from: 'config',
    configDefinitionId: profile.adminSubjectsDefinitionId,
  })
  expect(gitProfile.agentProfiles[0]!.businessConfig.allowedEnvNames).toContain(
    'GIT_CONFIG_PARAMETERS',
  )
  expect(gitProfile.agentProfiles[0]!.businessConfig.allowedEnvNames).toContain('AW_GIT_AUTH_31')
  // Commands and Agents receive the runtime form under its own name; the
  // deployment variable reaches task containers as project configuration.
  expect(gitProfile.agentProfiles[0]!.businessConfig.allowedEnvNames).toContain(
    'AW_GIT_RUNTIME_BINDINGS',
  )
  expect(gitProfile.agentProfiles[0]!.businessConfig.allowedEnvNames).not.toContain(
    'AW_GIT_CREDENTIAL_BINDINGS',
  )
  expect(gitProfile.agentProfiles[0]!.businessConfig.allowedEnvNames.length).toBeLessThanOrEqual(
    128,
  )
  expect(profile.agentProfiles[0]!.businessConfig.allowedEnvNames).toEqual([
    'GIT_CONFIG_PARAMETERS',
  ])
  expect(
    JSON.parse(renderCrewStationManifest('{{COMMAND_BUSINESS_CONFIG_JSON}}', gitProfile)),
  ).toEqual({
    allowedEnvNames: [
      'AW_GIT_RUNTIME_BINDINGS',
      ...Array.from({ length: 32 }, (_, index) => `AW_GIT_AUTH_${index}`),
    ],
  })
  expect(
    JSON.parse(renderCrewStationManifest('{{COMMAND_BUSINESS_CONFIG_JSON}}', profile)),
  ).toEqual({ allowedEnvNames: [] })
  expect(() =>
    parseDeploymentProfile({ ...profile, gitCredentialsDefinitionId: 'plaintext-token' }),
  ).toThrow('resource UUID')
  // RFC-370 hosted acceptance (2026-10-18): the platform injects only declared
  // env entries into the service slot, so AW_DATABASE_POOL_MAX reached a hosted
  // instance only through a declaration; an unset value keeps the default of 8.
  const poolProfile = parseDeploymentProfile({
    ...profile,
    databasePoolMaxDefinitionId: profile.adminSubjectsDefinitionId,
  })
  expect(JSON.parse(renderCrewStationManifest('{{ENV_JSON}}', poolProfile))).toContainEqual({
    name: 'AW_DATABASE_POOL_MAX',
    from: 'config',
    configDefinitionId: profile.adminSubjectsDefinitionId,
    default: '',
  })
  expect(renderCrewStationManifest('{{ENV_JSON}}', profile)).not.toContain('AW_DATABASE_POOL_MAX')
  expect(() => parseDeploymentProfile({ ...profile, databasePoolMaxDefinitionId: '2' })).toThrow(
    'resource UUID',
  )
  // CrewStation RFC-044 T9 acceptance (2026-10-28): migration Jobs on the service plan (250m/512Mi)
  // spent the run in GC at the memory limit; a profile may give them their own plan.
  const migrationPlan = '01a0bf5d-8f4b-7100-8000-00000000000a'
  expect(
    parseYaml(
      renderCrewStationManifest(
        '{{DATABASE_MIGRATION_DECLARATION}}',
        parseDeploymentProfile({ ...profile, migrationServicePlanId: migrationPlan }),
      ),
    ),
  ).toEqual({
    databaseMigration: {
      command: ['agent-workflow', 'migrate'],
      verifyCommand: ['agent-workflow', 'verify-database-migration'],
      sourceKeyConfig: 'AW_SECRET_KEY',
      servicePlanId: migrationPlan,
    },
  })
  expect(renderCrewStationManifest('{{DATABASE_MIGRATION_DECLARATION}}', profile)).not.toContain(
    'servicePlanId',
  )
  expect(() => parseDeploymentProfile({ ...profile, migrationServicePlanId: 'large' })).toThrow(
    'resource UUID',
  )
  expect(crewStationDatabaseConfig({ AW_DATABASE_POOL_MAX: '' })).toMatchObject({ poolMax: 8 })
  expect(() =>
    parseDeploymentProfile({ ...profile, restoreObjectDefinitionId: 'arbitrary-url' }),
  ).toThrow('restoreObjectDefinitionId')
  expect(() =>
    parseDeploymentProfile({ ...profile, eventTypeIds: eventsProfile.eventTypeIds }),
  ).toThrow('require both')
  expect(() => renderCrewStationManifest('{{UNKNOWN}}', profile)).toThrow(
    'unknown manifest placeholder',
  )
  expect(() => parseDeploymentProfile({ ...profile, servicePlanId: 'small' })).toThrow(
    'must be a resource UUID',
  )
  expect(() => parseDeploymentProfile({ ...profile, branch: '' })).toThrow(
    'profile.branch is required',
  )
})

test('the shipped Manifest template and image start the hosted control plane', () => {
  const root = new URL('../../../deploy/crewstation/', import.meta.url)
  const manifest = parseYaml(
    renderCrewStationManifest(
      readFileSync(new URL('crewstation.template.yaml', root), 'utf8'),
      parseDeploymentProfile({
        project: 'agent-workflow',
        repository: 'http://gitlab/aw/agent-workflow.git',
        branch: 'main',
        servicePlanId: '01a0bf5d-8f4b-7000-9e4b-b54e91ee9d10',
        secretKeyDefinitionId: '01a0bf5d-8f4b-7100-8000-000000000001',
        adminSubjectsDefinitionId: '01a0bf5d-8f4b-7100-8000-000000000002',
        agentProfilesDefinitionId: '01a0bf5d-8f4b-7100-8000-000000000003',
        taskProfileId: '01a0bf5d-8f4b-7100-8000-000000000004',
        taskRuntimeImageVersionId: '01a0bf5d-8f4b-7100-8000-000000000005',
        objectStoragePlanId: '01a0bf5d-8f4b-7100-8000-000000000006',
        agentProfiles: [
          {
            id: '01a0bf5d-8f4b-7100-8000-000000000007',
            name: 'OpenCode',
            compute: { kind: 'profile', profileId: '01a0bf5d-8f4b-7100-8000-000000000008' },
          },
        ],
      }),
    ),
  ) as {
    apiVersion: string
    kind: string
    spec: {
      service: {
        command: string[]
        port: number
        databaseMigration: { command: string[]; verifyCommand: string[]; sourceKeyConfig: string }
        probes: Record<
          string,
          { path: string; periodSeconds: number; timeoutSeconds: number; failureThreshold: number }
        >
      }
      env: { name: string; from: string }[]
      release: { migrationCommand: string[] }
    }
  }
  expect(manifest).toMatchObject({ apiVersion: 'crewstation/v3', kind: 'DigitalWorker' })
  expect(manifest.spec.service.command).toEqual(['agent-workflow', 'start'])
  expect(manifest.spec.service.port).toBe(3000)
  expect(manifest.spec.service.probes.liveness!.path).toBe('/live')
  expect(manifest.spec.service.probes.readiness!.path).toBe('/ready')
  // CrewStation's probe contract (packages/contracts/manifest/serviceProbes.ts in the
  // CrewStation repository) bounds every probe; the first local publish was refused
  // for a startup failureThreshold of 150.
  for (const probe of Object.values(manifest.spec.service.probes)) {
    expect(probe.failureThreshold).toBeLessThanOrEqual(120)
    expect(probe.periodSeconds).toBeLessThanOrEqual(300)
    expect(probe.timeoutSeconds).toBeLessThanOrEqual(60)
  }
  // The startup budget still covers a cold boot on a small service plan.
  const startup = manifest.spec.service.probes.startup!
  expect(startup.periodSeconds * startup.failureThreshold).toBeGreaterThanOrEqual(300)
  expect(manifest.spec.release.migrationCommand).toEqual(['agent-workflow', 'migrate'])
  // RFC-395 T19 runs through CrewStation RFC-044's migration operation: the platform starts these
  // commands with CS_DATABASE_MIGRATION_* and hands the named config value over as the source key.
  expect(manifest.spec.service.databaseMigration).toEqual({
    command: ['agent-workflow', 'migrate'],
    verifyCommand: ['agent-workflow', 'verify-database-migration'],
    sourceKeyConfig: 'AW_SECRET_KEY',
  })
  expect(manifest.spec.env).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ name: 'AW_SECRET_KEY', from: 'secret' }),
      expect.objectContaining({ name: 'AW_ADMIN_SUBJECTS', from: 'config' }),
    ]),
  )
  const dockerfile = readFileSync(new URL('Dockerfile', root), 'utf8')
  expect(dockerfile).toContain('AW_DEPLOYMENT_MODE=crewstation')
  expect(dockerfile).toContain('CMD ["agent-workflow", "start"]')
  expect(dockerfile).toMatch(/^USER agent-workflow$/m)
  expect(dockerfile).toContain('bun run build:binary')
  // A plain Bun image builds successfully but cannot join the CS session:
  // task images must keep the platform's digest-pinned Runner and entrypoint.
  const taskDockerfile = readFileSync(new URL('task.Dockerfile', root), 'utf8')
  expect(taskDockerfile).toMatch(/^ARG CS_BASE_IMAGE$/m)
  expect(taskDockerfile.match(/^FROM .+$/gm)?.at(-1)).toBe('FROM ${CS_BASE_IMAGE}')
  expect(taskDockerfile).not.toMatch(/^(ENTRYPOINT|CMD)\s/m)
  expect(taskDockerfile).toContain('/usr/local/bin/agent-workflow')
  // Both images are built from a pinned commit (the service image by the
  // platform, the task image by the operator); a dropped mirror connection or an
  // HTTP 500 EOF, which Acquire::Retries does not retry, must not fail the build
  // (2026-10-17 acceptance: repeated apt exit 100 in both builds).
  for (const text of [dockerfile, taskDockerfile]) {
    const aptLines = text
      .split('\n')
      .filter((entry) => /\bapt-get\b/.test(entry) && /\b(update|install)\b/.test(entry))
    expect(aptLines.length, 'precondition: both images still install packages').toBe(2)
    for (const line of aptLines) expect(line).toContain('apt-get -o Acquire::Retries=')
    // The whole step is retried, and the packages are verified afterwards so an
    // exhausted retry loop still fails the build instead of shipping without them.
    expect(text).toMatch(
      /for attempt in 1 2 3 4 5; do[\s\S]*&& break;[\s\S]*done[\s\S]*&& dpkg -s /,
    )
  }
})
