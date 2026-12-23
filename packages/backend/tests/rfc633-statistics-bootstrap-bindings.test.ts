// RFC-633 §1 "装配" / D6 / D9 / §10 (design/RFC-633-observability-complete-live-statistics/design.md) —
// the bootstrap pieces that connect the run statistics projection and its read Workers to the daemon.
//
// Why this test exists: run observation reads every owner's facts, so it is composed after the
// owners (in the HTTP graph), yet the owners need its "facts changed" sink and its deletion and
// archive halves at their own composition. `daemonApplication.ts` breaks that cycle with lexical
// closures over `http.observationProjection` (RFC-359 W11: no nullable holder / late-bind slot).
// On SQLite, `DAEMON_SESSION_ADAPTERS` supplies the Workers' entry and the database file path and
// budgets, so the daemon spawns the two read Workers on session resume and pauses/closes them on
// freeze/shutdown. The
// projection's jobs reach the lifecycle program through `createStartStopDaemonRuntimeHandleFactory`
// (a resumable, single-use handle per session resume), and its frames reach `/ws/observation`
// through `relayObservationFrames`, which carries a job frame's watchers beside it, never on the wire.
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import ts from 'typescript'

import { DEFAULT_CONFIG, type ObservationWsMessage } from '@agent-workflow/shared'
import { DAEMON_SESSION_ADAPTERS } from '../src/bootstrap/daemonSessionAdapters'
import { createStartStopDaemonRuntimeHandleFactory } from '../src/bootstrap/daemonProviderRuntimeHandles'
import { observationJobById, relayObservationFrames } from '../src/bootstrap/daemonSession'
import { STATISTICS_READ_WORKER_ENTRY } from '../src/bootstrap/statisticsReadWorkerPath'
import { createObservationRealtimeTopic } from '../src/modules/runtime-management/composition'

describe('RFC-633 D6 statistics read worker database selection', () => {
  test('SQLite supplies read Worker database settings for a file DB and null for in-memory/omitted DB', () => {
    const config = { ...DEFAULT_CONFIG, sqlitePageCacheMib: 64, sqliteMmapMib: 128 }
    expect(
      DAEMON_SESSION_ADAPTERS.sqlite.statisticsDatabase({
        dbPath: '/tmp/daemon/db.sqlite',
        config,
      } as never),
    ).toEqual({
      workerEntry: STATISTICS_READ_WORKER_ENTRY,
      database: {
        path: '/tmp/daemon/db.sqlite',
        busyTimeoutMs: 5_000,
        pageCacheMib: 64,
        mmapMib: 128,
      },
    })
    expect(
      DAEMON_SESSION_ADAPTERS.sqlite.statisticsDatabase({
        dbPath: ':memory:',
        config,
      } as never),
    ).toBeNull()
    expect(
      DAEMON_SESSION_ADAPTERS.sqlite.statisticsDatabase({
        dbPath: undefined,
        config,
      } as never),
    ).toBeNull()
  })

  test('PostgreSQL returns null so statistics reads run over the pool with concurrency limits', () => {
    expect(
      DAEMON_SESSION_ADAPTERS.postgresql.statisticsDatabase({
        dbPath: '/ignored/path',
        config: DEFAULT_CONFIG,
      } as never),
    ).toBeNull()
  })
})

describe('RFC-633 createStartStopDaemonRuntimeHandleFactory', () => {
  const lifecycle = { provider: 'sqlite' as const, generationId: 'g', operationId: 'boot' }

  function job(log: string[], options: { readonly failStart?: boolean } = {}) {
    return {
      id: 'observation-version-poller',
      start() {
        log.push('job-start')
        if (options.failStart === true) throw new Error('start failed')
      },
      async stop() {
        log.push('job-stop')
      },
    }
  }

  test('attach runs before the job starts; the detach after the job stopped; a resume starts it again', async () => {
    const log: string[] = []
    const factory = createStartStopDaemonRuntimeHandleFactory(job(log), {
      attach: () => {
        log.push('attach')
        return () => log.push('detach')
      },
    })
    expect(factory.id).toBe('observation-version-poller')
    const first = await factory.start(lifecycle)
    await first.stop()
    await first.stop()
    await first.drain()
    const second = await factory.start(lifecycle)
    await second.stop()
    expect(log).toEqual([
      'attach',
      'job-start',
      'job-stop',
      'detach',
      'attach',
      'job-start',
      'job-stop',
      'detach',
    ])
  })

  test('draining before stopping is refused', async () => {
    const handle = await createStartStopDaemonRuntimeHandleFactory(job([])).start(lifecycle)
    await expect(Promise.resolve(handle.drain())).rejects.toMatchObject({
      code: 'daemon-provider-runtime-handle-drain-before-stop',
    })
    await handle.stop()
  })

  test('a job that fails to start leaves nothing attached', async () => {
    const log: string[] = []
    const factory = createStartStopDaemonRuntimeHandleFactory(job(log, { failStart: true }), {
      attach: () => {
        log.push('attach')
        return () => log.push('detach')
      },
    })
    await expect(Promise.resolve().then(() => factory.start(lifecycle))).rejects.toThrow(
      'start failed',
    )
    expect(log).toEqual(['attach', 'job-start', 'detach'])
  })
})

describe('RFC-633 projection jobs and frames in the session', () => {
  test('a job is found by its declared id, and a missing one fails the composition', () => {
    const jobs = [
      { id: 'observation-projection', start() {}, stop: async () => {} },
      { id: 'observation-backfill', start() {}, stop: async () => {} },
    ]
    expect(observationJobById(jobs, 'observation-backfill')).toBe(jobs[1]!)
    expect(() => observationJobById(jobs, 'observation-retention')).toThrow(
      'observation-projection-job-missing:observation-retention',
    )
  })

  test('the relay broadcasts every frame, a job frame with its watchers beside it, until detached', () => {
    type FrameListener = (
      frame: ObservationWsMessage,
      audience: { readonly jobWatchers?: readonly string[] },
    ) => void
    const slot: { listener: FrameListener | null } = { listener: null }
    const frames = {
      subscribe(next: FrameListener) {
        slot.listener = next
        return () => {
          slot.listener = null
        }
      },
    }
    const received: Array<{ frame: ObservationWsMessage; context: unknown }> = []
    // RFC-668: the relay publishes on the application's observation topic it is handed.
    const observation = createObservationRealtimeTopic()
    const unsubscribe = observation.subscribe(observation.key, (frame, context) =>
      received.push({ frame, context }),
    )
    try {
      const detach = relayObservationFrames(frames, observation)
      const changed: ObservationWsMessage = {
        type: 'observation.changed',
        changed: [{ scope: 'all', version: 3 }],
        at: 10,
      }
      const progress: ObservationWsMessage = {
        type: 'observation.job',
        id: 'job-1',
        state: 'running',
        done: 1,
        total: 4,
        step: null,
      }
      slot.listener!(changed, {})
      slot.listener!(progress, { jobWatchers: ['u-1', 'u-2'] })
      expect(received).toEqual([
        { frame: changed, context: undefined },
        {
          frame: progress,
          context: { kind: 'observation.job-watchers', userIds: new Set(['u-1', 'u-2']) },
        },
      ])
      detach()
      expect(slot.listener).toBeNull()
    } finally {
      unsubscribe()
    }
  })
})

/**
 * The object-literal arguments of every call to `callee` in one bootstrap file, as
 * property name → initializer text.
 */
function callArguments(file: string, callee: string): Array<ReadonlyMap<string, string>> {
  const path = resolve(import.meta.dir, '../src/bootstrap', file)
  const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true)
  const found: Array<ReadonlyMap<string, string>> = []
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === callee
    ) {
      const properties = new Map<string, string>()
      for (const argument of node.arguments) {
        if (!ts.isObjectLiteralExpression(argument)) continue
        for (const property of argument.properties) {
          if (ts.isPropertyAssignment(property) && ts.isIdentifier(property.name))
            properties.set(property.name.text, property.initializer.getText(source))
          if (ts.isShorthandPropertyAssignment(property))
            properties.set(property.name.text, property.name.text)
        }
      }
      found.push(properties)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

// The call recorder (accepted / ended calls, usage, the startup repair of interrupted calls) and
// the projection's background error report are bound by bootstrap alone; without these bindings
// the statistics silently miss every call change, and a failing projection step is never logged.
describe('RFC-633 the call recorder and the background error report are bound (source)', () => {
  test('the daemon observation modules hand the late-bound sink to the call recorder', () => {
    const observation = readFileSync(
      resolve(import.meta.dir, '../src/bootstrap/daemonModules/observation.ts'),
      'utf8',
    )
    expect(observation).toContain(
      'composeRunObservationCalls(input.db, Date.now, input.processFactChanges)',
    )
    const composed = callArguments('daemonApplication.ts', 'composeDaemonObservationModules')
    expect(composed).toHaveLength(1)
    expect(composed[0]!.get('processFactChanges')).toBe('statistics.factChanges')
  })

  test('run observation gets a report for its background failures and read Worker settings', () => {
    const composed = callArguments('daemonHttpComposition.ts', 'composeRunObservation')
    expect(composed).toHaveLength(1)
    expect(composed[0]!.get('report')).toContain('observationLog.error(')
    expect(composed[0]!.get('statisticsDatabase')).toBe('input.statisticsDatabase')
    expect(composed[0]!.get('statisticsReadersPaused')).toBe('input.statisticsReadersPaused')
    const httpCalls = callArguments('daemonApplication.ts', 'composeProviderAppComposition')
    expect(httpCalls).toHaveLength(1)
    expect(httpCalls[0]!.get('statisticsDatabase')).toBe(
      "phase.kind === 'daemon' ? adapter.statisticsDatabase(input) : null",
    )
    expect(httpCalls[0]!.get('statisticsReadersPaused')).toBe("phase.kind === 'daemon'")
    const resourceLimitCalls = callArguments(
      'daemonApplication.ts',
      'composeResourceLimitOperations',
    )
    expect(resourceLimitCalls).toHaveLength(1)
    expect(resourceLimitCalls[0]!.get('processFactChanges')).toBe('statistics.factChanges')
  })
})
