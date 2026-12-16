// RFC-395 II-pre：生产启动 / 延续依赖及工作区租约改接线，保留既有断言。
// RFC-391: both engines use one passive graph; cold restore, selection admission and
// maintenance materialization protection retain their explicit behavior contracts.
import { createFileSnapshotTracker } from '@/platform/persistence/fileSnapshots'
import { getLogicalSchemaContract, persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import { ALWAYS_WRITABLE_DATABASE_SOURCE } from '@/modules/identity-access/application/ports/authPersistence'
import { composeApplicationConfigurationBinding } from '@/modules/system-operations/composition/applicationConfiguration'
import { composeTaskLaunchConfiguration } from '@/modules/task-execution/composition/launchConfiguration'
import { createLogger } from '@/platform/logging/logger'
import { expect, test } from 'bun:test'
import { useScopedSpy } from './helpers/scopedSpy'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_CONFIG } from '@agent-workflow/shared'
import { createSecretBoxFromKey } from '@/platform/crypto/secretBox'
import { createOidcLoginFlows } from '@/modules/identity-access/composition/routes'
import {
  composeDaemonApplication,
  type DaemonApplicationInput,
  type DaemonApplicationPhase,
} from '@/bootstrap/daemonApplication'
import {
  DAEMON_SESSION_ADAPTERS,
  type DaemonSessionAdapter,
} from '@/bootstrap/daemonSessionAdapters'
import { snapshotMaintenanceTaskIds } from '@/bootstrap/daemonSession'
import {
  DAEMON_BOOT_STEPS,
  NotApplicable,
  type DaemonBootStepDeclaration,
} from '@/bootstrap/daemonLifecycleProgram'
import * as resourceCatalog from '@/bootstrap/daemonModules/resourceCatalog'
import {
  composeDatabaseMigrationModule,
  createFileDatabaseConfiguration,
} from '@/modules/system-operations/composition/databaseMigration'
import { createFileDaemonRuntimeQueries } from '@/modules/system-operations/infrastructure/local/fileDaemonRuntimeQueries'
import { DAEMON_GENERATION } from '@/platform/execution/daemonGeneration'
import { describeEachProvider, type ProviderDatabaseHarness } from './helpers/eachProvider'
import { composeUnstartedApplication } from './helpers/providerHttpApplication'
import { standaloneSelections } from '@/bootstrap/standalone'
import { attachTestTaskRuntime } from './helpers/taskRuntimeRegistry'

const scopedSpies = useScopedSpy()

function fixture(harness: ProviderDatabaseHarness) {
  const appHome = mkdtempSync(join(tmpdir(), 'rfc391-'))
  const configPath = join(appHome, 'config.json')
  const unexpected = async (): Promise<never> => {
    throw new Error('migration not started by application fixture')
  }
  const databaseMigration = composeDatabaseMigrationModule({
    schemaHistory: persistenceSchemaBinding.history,
    fileSnapshots: createFileSnapshotTracker(),
    contract: getLogicalSchemaContract(),
    admission: {
      freezeAndDrain: unexpected,
      reopenSqlite: unexpected,
      activatePostgresql: unexpected,
      openPostgresqlAdmission: unexpected,
    },
    sqlitePath: join(appHome, 'db.sqlite'),
    operationsRoot: join(appHome, 'database-migrations'),
    generationPointerPath: join(appHome, 'database-generation.json'),
    configuration: createFileDatabaseConfiguration(configPath),
    executionMode: 'inline',
  })
  const binding = harness.applicationBinding
  const applicationConfiguration = composeApplicationConfigurationBinding({
    kind: 'file',
    configPath,
  })
  const input: DaemonApplicationInput = {
    // RFC-431: the application graph receives the standalone profile's selections.
    ...standaloneSelections({ appHome }),
    requiredProvider: null,
    deploymentKind: 'standalone',
    frontendMarker: null,
    log: createLogger('rfc391-test'),
    sourceWriteWindow: ALWAYS_WRITABLE_DATABASE_SOURCE,
    applicationConfiguration,
    taskLaunchConfiguration: composeTaskLaunchConfiguration({
      kind: 'selected',
      queries: applicationConfiguration.queries,
    }),
    db: binding.db,
    provider:
      binding.provider === 'sqlite'
        ? {
            provider: 'sqlite',
            telemetry: () => ({ version: 1, provider: 'sqlite', poolWait: null }),
          }
        : {
            provider: 'postgresql',
            runtime: binding.runtime,
            telemetry: binding.runtime.telemetry,
          },
    config: {
      ...DEFAULT_CONFIG,
      database: binding.provider === 'sqlite' ? { provider: 'sqlite' } : binding.databaseConfig,
    },
    token: 'rfc391-token',
    oidcLoginFlows: createOidcLoginFlows(),
    appHome,
    configPath,
    daemonRuntime: createFileDaemonRuntimeQueries({ infoPath: join(appHome, '.daemon.info') }),
    lockPath: join(appHome, '.daemon.lock'),
    secretBox: createSecretBoxFromKey(Buffer.alloc(32, 39)),
    databaseMigration,
    dbVersion: 1,
  }
  return {
    input,
    compose: (phase: DaemonApplicationPhase, selections: Partial<DaemonApplicationInput> = {}) =>
      composeDaemonApplication({ ...input, ...selections }, phase),
    remove: () => rmSync(appHome, { recursive: true, force: true }),
  }
}

describeEachProvider('RFC-391 neutral application and session behavior', (harness) => {
  test('the same graph supplies every applicable boot step and builds no running background work', async () => {
    const f = fixture(harness)
    const application = await composeUnstartedApplication((scope) =>
      f.compose({ kind: 'unstarted', scope }),
    )
    try {
      const declarations: readonly DaemonBootStepDeclaration[] = DAEMON_BOOT_STEPS
      expect(Object.keys(application.lifecycleSteps).sort()).toEqual(
        declarations
          .filter((step) => step.id !== 'maintenance-boot-snapshot')
          .map((step) => step.id)
          .sort(),
      )
      for (const declaration of declarations) {
        if (declaration.id === 'maintenance-boot-snapshot') continue
        const implementation =
          application.lifecycleSteps[declaration.id as keyof typeof application.lifecycleSteps]
        const applies =
          declaration.providers === undefined ||
          declaration.providers.includes(harness.applicationBinding.provider)
        expect(
          applies ? typeof implementation === 'function' : implementation === NotApplicable,
        ).toBe(true)
      }
      expect(application.runtime.taskExecutionModules.activeTaskIds()).toEqual([])
      expect(
        Object.is(application.runtime.taskExecutionModules, application.runtime.taskExecution),
      ).toBe(true)
      expect(application.runtime.collaborationContext).toBe(
        application.runtime.taskExecutionModules.collaboration,
      )
    } finally {
      await application.dispose()
      application.core.identityAccess.shutdown()
      f.remove()
    }
  })

  test('cold restore runs only in the daemon phase, after core and before resource catalog', async () => {
    const f = fixture(harness)
    const provider = harness.applicationBinding.provider
    const adapter = DAEMON_SESSION_ADAPTERS[provider] as DaemonSessionAdapter
    const events: string[] = []
    const originalCore = adapter.core
    const originalAfter = adapter.afterCore
    const core = scopedSpies.spy(adapter, 'core').mockImplementation((input) => {
      events.push('core')
      const selected = originalCore(input)
      return {
        ...selected,
        systemOperations: (preparation) => {
          const operations = selected.systemOperations(preparation)
          if (!('applyPendingRestore' in operations)) return operations
          return {
            ...operations,
            applyPendingRestore: async () => {
              events.push('restore')
              await operations.applyPendingRestore()
            },
          }
        },
      }
    })
    const after = scopedSpies.spy(adapter, 'afterCore').mockImplementation(async (value) => {
      events.push('after-core')
      await originalAfter(value)
    })
    const originalResources = resourceCatalog.composeDaemonResourceCatalogModules
    const resources = scopedSpies
      .spy(resourceCatalog, 'composeDaemonResourceCatalogModules')
      .mockImplementation((input) => {
        events.push('resources')
        return originalResources(input)
      })
    try {
      const unstarted = await composeUnstartedApplication((scope) =>
        f.compose({ kind: 'unstarted', scope }),
      )
      expect(events).toEqual(['core', 'resources'])
      await unstarted.dispose()
      unstarted.core.identityAccess.shutdown()
      events.length = 0
      const daemon = await f.compose({ kind: 'daemon' })
      expect(events).toEqual(
        provider === 'postgresql'
          ? ['core', 'after-core', 'restore', 'resources']
          : ['core', 'after-core', 'resources'],
      )
      if (provider === 'postgresql') {
        expect('applyPendingRestore' in daemon.core.systemOperations).toBe(true)
      } else {
        expect('applyPendingRestore' in daemon.core.systemOperations).toBe(false)
      }
      await daemon.runtime.mcpRuntimeTests.dispose()
      daemon.core.identityAccess.shutdown()
    } finally {
      resources.mockRestore()
      after.mockRestore()
      core.mockRestore()
      f.remove()
    }
  })

  test('the graph admits the required provider before composing owners', async () => {
    const f = fixture(harness)
    try {
      const compose = () =>
        composeUnstartedApplication((scope) =>
          f.compose({ kind: 'unstarted', scope }, { requiredProvider: 'postgresql' }),
        )
      if (harness.applicationBinding.provider === 'sqlite')
        await expect(compose()).rejects.toThrow('hosted-deployment-requires-postgresql')
      else {
        const application = await compose()
        await application.runtime.mcpRuntimeTests.dispose()
        application.core.identityAccess.shutdown()
      }
    } finally {
      f.remove()
    }
  })

  test('maintenance worker database inputs preserve the original configuration sources', () => {
    const f = fixture(harness)
    try {
      const adapter = DAEMON_SESSION_ADAPTERS[
        harness.applicationBinding.provider
      ] as DaemonSessionAdapter
      const maintenance = adapter.maintenance({
        config: f.input.config,
        db: f.input.db,
        dbPath: join(f.input.appHome, 'db.sqlite'),
        migrationsFolder: 'rfc391-migrations',
        generationId: 'rfc391-generation',
      })
      const current = {
        ...f.input.config,
        database: { provider: 'sqlite' as const },
        sqlitePageCacheMib: 73,
        sqliteMmapMib: 87,
      }
      const databaseInit = maintenance.databaseInit(current)
      if (harness.applicationBinding.provider === 'sqlite') {
        expect(databaseInit).toEqual({
          dbPath: join(f.input.appHome, 'db.sqlite'),
          migrationsFolder: 'rfc391-migrations',
          sqlite: {
            synchronous: current.sqliteSynchronous,
            pageCacheMib: 73,
            mmapMib: 87,
            busyTimeoutMs: 50,
          },
        })
      } else {
        expect(databaseInit).toEqual({
          provider: 'postgresql',
          generationId: 'rfc391-generation',
          database: harness.applicationBinding.databaseConfig,
        })
      }
    } finally {
      f.remove()
    }
  })

  test('maintenance protects materializing tasks as well as this session drivers, with former wiring control', async () => {
    const f = fixture(harness)
    const application = await composeUnstartedApplication((scope) =>
      f.compose({ kind: 'unstarted', scope }),
    )
    const driver = attachTestTaskRuntime(
      application.runtime.taskExecution.executionModule,
      'rfc391-driving',
    )
    // RFC-710: the profile's lease table (the host state the application and its session read).
    const materializingSpaces = f.input.hostState.materializingSpaces
    materializingSpaces.set('rfc391-materializing', { dir: f.input.appHome, startedAt: Date.now() })
    materializingSpaces.set('rfc391-driving', { dir: f.input.appHome, startedAt: Date.now() })
    try {
      const formerWiring = application.runtime.taskExecutionModules.activeTaskIds
      expect(formerWiring()).toContain('rfc391-driving')
      expect(formerWiring()).not.toContain('rfc391-materializing')
      expect(snapshotMaintenanceTaskIds(formerWiring, materializingSpaces).sort()).toEqual([
        'rfc391-driving',
        'rfc391-materializing',
      ])
      materializingSpaces.delete('rfc391-materializing')
      expect(snapshotMaintenanceTaskIds(formerWiring, materializingSpaces)).toEqual([
        'rfc391-driving',
      ])
      const adapter = DAEMON_SESSION_ADAPTERS[harness.applicationBinding.provider]
      expect(adapter.recoveryProofGeneration(f.input.provider as never)).toBe(
        harness.applicationBinding.provider === 'sqlite'
          ? DAEMON_GENERATION
          : harness.applicationBinding.runtime.generationId,
      )
    } finally {
      driver.release()
      materializingSpaces.delete('rfc391-driving')
      materializingSpaces.delete('rfc391-materializing')
      await application.dispose()
      application.core.identityAccess.shutdown()
      f.remove()
    }
  })
})
