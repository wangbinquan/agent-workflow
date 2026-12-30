import { openMaintenanceWorkerEffectsScope } from '@/bootstrap/maintenanceWorkerEffects'
// RFC-389 — graph composition failures must retain the original close/drain event ordering.
// Execute the real runtime with a graph port; no Worker entry is imported on the main thread.
import { expect, test } from 'bun:test'
import {
  runMaintenanceWorker,
  type MaintenanceWorkerGraph,
} from '@/platform/background/maintenanceWorkerRuntime'
import { MAINTENANCE_CATALOG_DIGEST } from '@/platform/background/maintenanceCatalog'
import {
  MAINTENANCE_PROTOCOL_VERSION,
  type MaintenanceWorkerEvent,
} from '@/platform/background/maintenanceProtocol'
import type { MaintenanceJobExecutionResult } from '@/platform/contracts/maintenanceJob'

function gate() {
  let release!: () => void
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { promise, release }
}
const init = {
  type: 'init',
  version: MAINTENANCE_PROTOCOL_VERSION,
  catalogDigest: MAINTENANCE_CATALOG_DIGEST,
  appHome: '/unused-home',
  dbPath: '/unused-db',
  migrationsFolder: '/unused-migrations',
  sqlite: { synchronous: 'NORMAL', pageCacheMib: 8, mmapMib: 0, busyTimeoutMs: 50 },
}
async function withWorker(
  body: (worker: {
    send(data: unknown): void
    readonly events: MaintenanceWorkerEvent[]
    readonly drained: Promise<void>
    readonly degraded: Promise<void>
  }) => Promise<void>,
): Promise<void> {
  const original = Object.getOwnPropertyDescriptors(globalThis)
  const events: MaintenanceWorkerEvent[] = []
  const drained = gate(),
    degraded = gate()
  const target = {
    onmessage: null as ((event: { data: unknown }) => void) | null,
    addEventListener() {},
  }
  Object.defineProperty(globalThis, 'self', { configurable: true, value: target })
  Object.defineProperty(globalThis, 'postMessage', {
    configurable: true,
    value: (event: MaintenanceWorkerEvent) => {
      events.push(event)
      if (event.type === 'drained') drained.release()
      if (event.type === 'degraded') degraded.release()
    },
  })
  try {
    await body({
      send: (data) => target.onmessage!({ data }),
      events,
      drained: drained.promise,
      degraded: degraded.promise,
    })
  } finally {
    for (const key of ['self', 'postMessage']) {
      const descriptor = original[key]
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  }
}

test('an opened connection survives failed composition until close ACK, then degraded and deferred drain arrive', async () => {
  await withWorker(async (worker) => {
    const closing = gate(),
      closeAck = gate()
    let closed = 0
    runMaintenanceWorker({
      openEffectsScope: openMaintenanceWorkerEffectsScope,
      composeGraph: async ({ registerConnectionClose }) => {
        registerConnectionClose(async () => {
          closed++
          closing.release()
          await closeAck.promise
        })
        await Promise.resolve()
        throw new Error('graph-composition-failed', { cause: new Error('original-cause') })
      },
    })
    worker.send(init)
    worker.send({ type: 'drain', version: MAINTENANCE_PROTOCOL_VERSION })
    await closing.promise
    expect(closed).toBe(1)
    expect(worker.events).toEqual([])
    closeAck.release()
    await worker.drained
    expect(worker.events.map((event) => event.type)).toEqual(['degraded', 'drained'])
    expect(worker.events[0]).toMatchObject({ error: 'graph-composition-failed <- original-cause' })
    expect(closed).toBe(1)
  })
})

test('catalog mismatch rejects before opening a graph', async () => {
  await withWorker(async (worker) => {
    let constructed = 0
    runMaintenanceWorker({
      openEffectsScope: openMaintenanceWorkerEffectsScope,
      composeGraph: async () => {
        constructed++
        throw new Error('must not compose')
      },
    })
    worker.send({ ...init, catalogDigest: '0'.repeat(64) })
    await worker.degraded
    expect(constructed).toBe(0)
    expect(worker.events).toHaveLength(1)
    expect(worker.events[0]).toMatchObject({
      type: 'degraded',
      error: 'maintenance-worker-catalog-digest-mismatch',
    })
  })
})

// RFC-747: a run can take several slices, and only the last one settles it. It is recorded as failed with the first piece that
// could not be done, whatever the slices after that one met (gate, small findings 9 and 10).
const sliceWithout = (piece: string): MaintenanceJobExecutionResult => ({
  counters: {},
  delta: { kind: 'none' },
  failure: { piece, code: 'EACCES', message: 'permission denied' },
})
for (const [what, last] of [
  ['could not do another piece', async () => sliceWithout('the second piece')],
  [
    'threw',
    async () => {
      throw new Error('the last slice broke')
    },
  ],
] as const)
  test(`RFC-747: a run whose first slice left a piece and whose last one ${what} names the first piece`, async () => {
    const slices: readonly (() => Promise<MaintenanceJobExecutionResult>)[] = [
      async () => ({
        ...sliceWithout('the first piece'),
        continuation: { cursor: {}, resumeAfterMs: 0 },
      }),
      last,
    ]
    const settled: unknown[] = []
    const settledAll = gate()
    const run = {
      id: 'run',
      jobKey: 'worktreeGc',
      jobClass: 'recovery',
      payloadJson: '{}',
      cursorJson: null,
      countersJson: '{}',
      sliceNo: 0,
      attempt: 0,
      startedAt: null,
    }
    const graph = {
      busyDeferralCounter: 'sqliteBusyDeferrals',
      handlers: { worktreeGc: async () => await slices[settled.length]!() },
      store: {
        recoverRunning: async () => 0,
        claimNext: async () => (settled.length < slices.length ? { row: run } : null),
        async settle(settlement: unknown) {
          settled.push(settlement)
          if (settled.length === slices.length) settledAll.release()
          return true
        },
      },
      close: async () => undefined,
    } as unknown as MaintenanceWorkerGraph
    await withWorker(async (worker) => {
      runMaintenanceWorker({
        openEffectsScope: openMaintenanceWorkerEffectsScope,
        composeGraph: async () => graph,
      })
      worker.send(init)
      await settledAll.promise
      worker.send({ type: 'drain', version: MAINTENANCE_PROTOCOL_VERSION })
      await worker.drained
    })
    expect(settled).toMatchObject([
      { outcome: 'deferred' },
      {
        outcome: 'failed',
        errorCode: 'EACCES',
        errorMessage: 'the first piece: permission denied',
      },
    ])
  })
