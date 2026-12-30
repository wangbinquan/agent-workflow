// RFC-389 — exercise the one passive Worker graph on both real database providers.
// Locks owner keys, selected storage/archive operations, observers and connection lifetime.
// RFC-747: the hosted object job's receipt has more counters, so it is compared as a whole.
import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { composeMaintenanceWorkerGraph } from '@/bootstrap/maintenanceWorkerGraph'
import { MAINTENANCE_CATALOG_DIGEST } from '@/platform/background/maintenanceCatalog'
import { MAINTENANCE_PROTOCOL_VERSION } from '@/platform/background/maintenanceProtocol'
import type { MaintenanceWorkerEffectsSelections } from '@/bootstrap/maintenanceWorkerEffects'
import type { MaintenanceWorkerGraphFactory } from '@/platform/background/maintenanceWorkerRuntime'
import { createMaintenanceRunStore } from '@/modules/system-operations/infrastructure/maintenanceRunStore'
import { describeEachProvider, type ProviderDatabaseHarness } from './helpers/eachProvider'
import { openProviderMaintenanceWorkerDatabase } from './helpers/providerMaintenanceWorker'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import {
  createContentStore,
  createObjectContentTransport,
} from '@/platform/content/infrastructure/contentStore'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import { sha256Hex } from '@/platform/contracts/hash'
import { objectFixture } from './helpers/rfc370Objects'
import { existsSync, mkdirSync } from 'node:fs'
import { nodeRunFixture, readTaskFixtures, taskFixture, workflowFixture } from './helpers/model'
import { runMaintenanceJob } from '@/platform/background/maintenanceJobRunner'
import { readMaintenanceRun, hostedObjectReceipt } from './helpers/maintenanceRuns'
import { scriptRunParametersJson } from '@/modules/task-execution/domain/scriptRunParameters'
import { DEFAULT_LIMITS, scriptEnvironmentHome } from './helpers/scriptEnvironments'

type MaintenanceWorkerGraph = Awaited<ReturnType<typeof composeMaintenanceWorkerGraph>>

type GraphInput = Parameters<MaintenanceWorkerGraphFactory<MaintenanceWorkerEffectsSelections>>[0]
async function fixture(
  harness: ProviderDatabaseHarness,
  body: (input: {
    readonly db: PersistenceDb
    compose(effects?: MaintenanceWorkerEffectsSelections): Promise<MaintenanceWorkerGraph>
    close(): Promise<void>
    readonly mainStore: ReturnType<typeof createMaintenanceRunStore>
    readonly statements: Array<{ ms: number; sql: string | undefined; cpuMs: number | undefined }>
    readonly transactions: number[]
    readonly request: GraphInput['request']
  }) => Promise<void>,
): Promise<void> {
  const appHome = mkdtempSync(join(tmpdir(), 'rfc389-worker-graph-'))
  const database = openProviderMaintenanceWorkerDatabase(harness, appHome)
  const statements: Array<{ ms: number; sql: string | undefined; cpuMs: number | undefined }> = []
  const transactions: number[] = []
  const closes: Array<() => Promise<void>> = []
  const request: GraphInput['request'] = {
    ...database.databaseInit,
    type: 'init',
    version: MAINTENANCE_PROTOCOL_VERSION,
    catalogDigest: MAINTENANCE_CATALOG_DIGEST,
    appHome,
  }
  try {
    await body({
      db: database.db,
      async compose(effects) {
        const graph = await composeMaintenanceWorkerGraph({
          request,
          appHome,
          effects,
          observe: {
            statement: (ms, sql, cpuMs) => {
              statements.push({ ms, sql, cpuMs })
            },
            transaction: (ms) => {
              transactions.push(ms)
            },
          },
          registerConnectionClose: (close) => {
            closes.push(close)
          },
        })
        expect(closes).toHaveLength(1)
        expect(graph.close).toBe(closes[0]!)
        return graph
      },
      async close() {
        await closes.shift()!()
      },
      mainStore: createMaintenanceRunStore(database.db),
      statements,
      transactions,
      request,
    })
  } finally {
    for (const close of closes) await close()
    await database.dispose()
    rmSync(appHome, { recursive: true, force: true })
  }
}

describeEachProvider('RFC-389 neutral maintenance Worker graph', (harness) => {
  test('AF-D14 the hosted graph leaves uncommitted object publications for the hosted sweep', async () => {
    await fixture(harness, async ({ compose, db }) => {
      const objects = objectFixture()
      const content = createContentStore({
        db,
        objectPublicationEpoch: () => 1,
        policy: { inlineMaxBytes: 0, externalKind: 'object' },
        transports: { object: createObjectContentTransport(objects.objects) },
      })
      const bytes = Buffer.from('hosted failed owner')
      const publication = {
        owner: 'task-execution',
        logicalKey: 'hosted-upload',
        scope: null,
        attempt: 'attempt-1',
        epoch: 1,
        sha256: sha256Hex(bytes),
        size: bytes.length,
      }
      await expect(
        content.put(
          {
            publication,
            source: { kind: 'bytes', bytes },
            contentVersion: 1,
            mediaType: null,
            references: 'single',
          },
          async () => {
            throw new Error('owner-commit-failed')
          },
        ),
      ).rejects.toThrow('owner-commit-failed')
      await databaseSessionFor(db).transaction((tx) =>
        content.publications.release(
          tx,
          { owner: publication.owner, keys: [publication.logicalKey] },
          1,
        ),
      )
      const before = await content.publications.find(publication)
      expect(before).toMatchObject({ state: 'releasing', contentId: null })
      const graph = await compose({ contentStore: content })
      await graph.ownerCommands.system.storage.run()
      expect(await content.publications.find(publication)).toEqual(before)
    })
  })
  test('one passive graph preserves owner keys and does not recover/admit jobs during construction', async () => {
    await fixture(harness, async ({ db, compose, mainStore, request }) => {
      await mainStore.enqueue({
        id: 'passive',
        jobKey: 'walCheckpoint',
        jobClass: 'checkpoint',
        slotKey: 'passive',
        payload: {},
        scheduledAt: 1,
        now: 1,
      })
      await mainStore.claimNext({ leaseToken: 'original-lease', now: 2, leaseMs: 100 })
      const graph = await compose()
      expect(Object.keys(graph.ownerCommands).sort()).toEqual([
        'atomicApply',
        'developmentAutomation',
        'digitalEmployee',
        'integration',
        'intent',
        'pluginGenerationGc',
        // RFC-746: the last phase of `worktreeGc`.
        'scriptEnvironments',
        'system',
        'taskArchive',
        'taskRecovery',
        // RFC-724: Task Execution's workspace reclamation (the worktree / iso phases and recovery).
        'taskWorkspace',
        'tokenAudit',
        'workspace',
      ])
      expect(await readMaintenanceRun(db, 'passive')).toMatchObject({
        state: 'running',
        leaseToken: 'original-lease',
        attempt: 1,
      })
      expect(graph.busyDeferralCounter).toBe(
        'database' in request ? 'postgresqlTransientDeferrals' : 'sqliteBusyDeferrals',
      )
      expect(graph.ownerCommands.system.objectPublications).toBeUndefined()
      expect(graph.ownerCommands.system.databaseBackups).toBeUndefined()
    })
  })

  // RFC-724: the worktree / iso phases and the recovery job run Task Execution's reclamation through the graph's job
  // table; the three task-independent phases still run Source Control's command.
  test('worktreeGc and workspaceRecovery reach the reclamation the graph composes', async () => {
    await fixture(harness, async ({ compose, db, request }) => {
      const appHome = request.appHome
      const workspace = join(appHome, 'scratch', '01JR724WG0000000000000000T')
      mkdirSync(workspace, { recursive: true })
      await workflowFixture(db, {
        id: '01JR724WG0000000000000000W',
        name: 'rfc724 worker graph',
        definition: '{}',
        createdAt: 1,
        updatedAt: 1,
      })
      await taskFixture(db, {
        id: '01JR724WG0000000000000000T',
        workflowId: '01JR724WG0000000000000000W',
        workflowSnapshot: '{}',
        repoPath: workspace,
        worktreePath: workspace,
        baseBranch: 'main',
        branch: 'agent-workflow/rfc724',
        status: 'done',
        inputs: '{}',
        spaceKind: 'scratch',
        startedAt: 1,
        finishedAt: 2,
      })
      const graph = await compose()
      const job = (key: 'worktreeGc' | 'workspaceRecovery', payload: unknown, cursor?: unknown) =>
        runMaintenanceJob({
          handlers: graph.handlers,
          appHome,
          job: key,
          payload,
          ...(cursor === undefined ? {} : { cursor }),
        })
      const worktree = await job('worktreeGc', { worktreeAutoGc: { enabled: true } })
      expect(worktree).toMatchObject({
        counters: { scanned: 1, removed: 1, skipped: 0 },
        continuation: { cursor: { version: 1, phase: 'iso' } },
      })
      expect(existsSync(workspace)).toBe(false)
      const [row] = await readTaskFixtures(db, { id: '01JR724WG0000000000000000T' })
      expect(row?.workspacePrunedAt).toEqual(expect.any(Number))
      expect(
        await job(
          'worktreeGc',
          { worktreeAutoGc: { enabled: true } },
          worktree.continuation?.cursor,
        ),
      ).toMatchObject({ counters: { scanned: 0, removed: 0, skipped: 0 } })
      expect(await job('workspaceRecovery', { activeTaskIds: [] })).toEqual({
        counters: { completed: 0, failed: 0, skipped: 0, healed: 0 },
        delta: { kind: 'none' },
      })
    })
  })
  // RFC-746: the job goes on after its five workspace phases and cleans up the environments of script nodes, below the
  // worker's own home and by the runs in its own database. The switch for deleting workspaces is off here: it is not theirs.
  test('worktreeGc reaches the script environments as its last phase, with the workspace cleanup switched off', async () => {
    await fixture(harness, async ({ compose, db, request }) => {
      const { appHome } = request
      const home = scriptEnvironmentHome(appHome)
      const unused = await home.use(['unused==1.0'])
      const used = await home.use(['used==1.0'])
      for (const { hash } of [unused, used]) home.setLastUsed(hash, 0)
      const workflowId = '01JR746SE0000000000000000W'
      const taskId = '01JR746SE0000000000000000T'
      await workflowFixture(db, { id: workflowId, name: 'rfc746 worker graph', definition: '{}' })
      await taskFixture(db, {
        id: taskId,
        workflowId,
        workflowSnapshot: '{}',
        repoPath: appHome,
        worktreePath: appHome,
        baseBranch: 'main',
        branch: 'agent-workflow/rfc746',
        status: 'running',
        inputs: '{}',
        startedAt: 1,
      })
      await nodeRunFixture(db, {
        id: '01JR746SE0000000000000000R',
        taskId,
        nodeId: 'script',
        status: 'running',
        runtimeParamsJson: scriptRunParametersJson({
          interpreter: home.interpreter,
          interpreterVersion: 'Python 3.12.0',
          depsHash: used.hash,
        }),
      })
      const { handlers } = await compose()
      const phases: unknown[] = []
      const counters: unknown[] = []
      let cursor: unknown
      do {
        const result = await runMaintenanceJob({
          handlers,
          appHome,
          job: 'worktreeGc',
          payload: { worktreeAutoGc: { enabled: false }, scriptEnvironments: DEFAULT_LIMITS },
          ...(cursor === undefined ? {} : { cursor }),
        })
        counters.push(result.counters)
        cursor = result.continuation?.cursor
        phases.push((cursor as { phase: string } | undefined)?.phase)
      } while (cursor !== undefined)
      const nothing = { scanned: 0, removed: 0, skipped: 0 }
      expect(phases).toEqual([
        'iso',
        'scratch',
        'orphan',
        'partial',
        'script-environments',
        'script-environments',
        undefined,
      ])
      expect(counters).toEqual([
        ...Array.from({ length: 5 }, () => nothing),
        { scriptEnvironmentsRemoved: 1 },
        { scriptEnvironmentsRemoved: 0 },
      ])
      expect(home.entries()).toEqual([used.hash])
      expect(home.isWhole(used)).toBe(true)
    })
  })

  test('worktreeGc leaves the script environments of its own disk alone when the deployment says it keeps none', async () => {
    await fixture(harness, async ({ compose, request }) => {
      const { appHome } = request
      const home = scriptEnvironmentHome(appHome)
      const { hash } = await home.use(['pkg==1.0'])
      home.setLastUsed(hash, 0)
      const { handlers } = await compose({ scriptEnvironments: { list: async () => [] } })
      expect(
        await runMaintenanceJob({
          handlers,
          appHome,
          job: 'worktreeGc',
          payload: { worktreeAutoGc: { enabled: true }, scriptEnvironments: DEFAULT_LIMITS },
          cursor: { version: 1, phase: 'script-environments' },
        }),
      ).toEqual({ counters: { scriptEnvironmentsRemoved: 0 }, delta: { kind: 'none' } })
      expect(home.entries()).toEqual([hash])
    })
  })

  test('selected archive, retention and storage commands retain their provider receipts', async () => {
    await fixture(harness, async ({ compose, request }) => {
      const graph = await compose()
      expect(
        await graph.ownerCommands.system.eventsArchive.runSlice({
          thresholds: {
            perNodeRunRows: 100,
            globalRows: 100,
            perNodeRunBytes: 100_000,
            globalBytes: 100_000,
          },
        }),
      ).toEqual({
        counters: { perGroupArchived: 0, globalArchived: 0, files: 0 },
        delta: { kind: 'none' },
      })
      expect(
        await graph.ownerCommands.system.retention.runSlice({
          eventStreamRetentionDays: 0,
          webhookTriggerFiresRetentionDays: 0,
        }),
      ).toEqual({
        counters: {
          distillEvents: 0,
          intentTurnEvents: 0,
          mcpRuntimeTestEvents: 0,
          webhookTriggerFires: 0,
          userAccessAudit: 0,
        },
        delta: { kind: 'none' },
      })
      const storage = await graph.ownerCommands.system.storage.run()
      if ('database' in request) {
        expect(Object.keys(storage).sort()).toEqual([
          'autoanalyzeRuns',
          'autovacuumRuns',
          'deadRows',
          'protected',
          'purged',
          'released',
        ])
        for (const value of Object.values(storage)) expect(value).toBeGreaterThanOrEqual(0)
      } else expect(storage).toEqual({ checkpointed: 1, released: 0, purged: 0, protected: 0 })
    })
  })

  test('both providers pass selected backup/publication commands unchanged without calling them', async () => {
    await fixture(harness, async ({ compose }) => {
      const calls: string[] = []
      const receipt = hostedObjectReceipt({ released: 4 })
      const databaseBackups = {
        async prune() {
          calls.push('backup')
          return { deleted: 2, kept: 3 }
        },
      }
      const objectPublications = {
        async run() {
          calls.push('publication')
          return receipt
        },
      }
      const graph = await compose({ databaseBackups, objectPublications })
      expect(calls).toEqual([])
      expect(graph.ownerCommands.system.databaseBackups).toBe(databaseBackups)
      expect(graph.ownerCommands.system.objectPublications).toBe(objectPublications)
      expect(
        await graph.ownerCommands.system.databaseBackups!.prune({
          retentionCount: 3,
          retentionDays: 1,
        }),
      ).toEqual({ deleted: 2, kept: 3 })
      expect(await graph.ownerCommands.system.objectPublications!.run()).toBe(receipt)
      expect(calls).toEqual(['backup', 'publication'])
    })
  })

  test('SQLite observers receive real statement/transaction timings and close releases only the Worker connection', async () => {
    await fixture(harness, async ({ db, compose, close, request, statements, transactions }) => {
      const graph = await compose()
      statements.length = 0
      transactions.length = 0
      await graph.store.enqueue({
        id: 'observed',
        jobKey: 'walCheckpoint',
        jobClass: 'checkpoint',
        slotKey: 'observed',
        payload: {},
        scheduledAt: 1,
        now: 1,
      })
      if ('database' in request) {
        expect(statements).toEqual([])
        expect(transactions).toEqual([])
      } else {
        expect(statements.length).toBeGreaterThan(0)
        expect(statements.some(({ sql }) => sql?.includes('maintenance_runs'))).toBe(true)
        expect(statements.every(({ ms }) => Number.isFinite(ms) && ms >= 0)).toBe(true)
        expect(transactions.length).toBeGreaterThan(0)
        expect(transactions.every((ms) => Number.isFinite(ms) && ms >= 0)).toBe(true)
      }
      await close()
      await expect(graph.store.readProjection()).rejects.toThrow()
      expect(await readMaintenanceRun(db, 'observed')).toMatchObject({
        state: 'pending',
        attempt: 0,
      })
    })
  })
})
