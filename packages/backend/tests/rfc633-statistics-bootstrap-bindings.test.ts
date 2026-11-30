// RFC-633 §1 "装配" / D9 / §10 (design/RFC-633-observability-complete-live-statistics/design.md) —
// the bootstrap pieces that connect the run statistics projection to the rest of the daemon.
//
// Why this test exists: run observation reads every owner's facts, so it is composed after the
// owners (in the HTTP graph), yet the owners need its "facts changed" sink and its deletion and
// archive halves at their own composition. `createLateStatisticsProjection` breaks that cycle; a
// change announced before binding must not be lost, a deletion before binding must refuse rather
// than silently skip the projection, and a second binding is a wiring bug. The projection's jobs
// reach the lifecycle program through `createStartStopDaemonRuntimeHandleFactory` (a resumable,
// single-use handle per session resume), and its frames reach `/ws/observation` through
// `relayObservationFrames`, which carries a job frame's watchers beside it, never on the wire.
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import ts from 'typescript'

import type { ObservationWsMessage } from '@agent-workflow/shared'
import { createLateStatisticsProjection } from '../src/bootstrap/daemonApplication'
import { createStartStopDaemonRuntimeHandleFactory } from '../src/bootstrap/daemonProviderRuntimeHandles'
import { observationJobById, relayObservationFrames } from '../src/bootstrap/daemonSession'
import type { ProcessFactChange } from '../src/platform/contracts/processFactChanges'
import type { PersistenceTx } from '../src/platform/persistence/persistenceDb'
import { OBSERVATION_CHANNEL, observationBroadcaster } from '../src/ws/broadcaster'

type Projection = Parameters<ReturnType<typeof createLateStatisticsProjection>['bind']>[0]

function fakeProjection() {
  const told: ProcessFactChange[] = []
  const calls: string[] = []
  const projection = {
    factChanges: { changed: (change: ProcessFactChange) => void told.push(change) },
    deletion: {
      async deletedInTx(_tx: PersistenceTx, input: { readonly taskIds: readonly string[] }) {
        calls.push(`deleted:${input.taskIds.join(',')}`)
      },
      afterDeletedCommit(taskIds: readonly string[]) {
        calls.push(`after-deleted:${taskIds.join(',')}`)
      },
    },
    archive: {
      async notReadyRoots() {
        calls.push('not-ready')
        return new Set(['root-x'])
      },
      async markArchivedInTx(_tx: PersistenceTx, taskIds: readonly string[]) {
        calls.push(`archived:${taskIds.join(',')}`)
      },
    },
  } as unknown as Projection
  return { projection, told, calls }
}

const TX = {} as PersistenceTx

describe('RFC-633 createLateStatisticsProjection', () => {
  test('changes announced before binding are handed over in order; after binding they go straight through', () => {
    const late = createLateStatisticsProjection()
    late.factChanges.changed({ taskIds: ['early-1'] })
    late.factChanges.changed({ caseIds: ['case-1'], urgency: 'transition' })
    const fake = fakeProjection()
    late.bind(fake.projection)
    expect(fake.told).toEqual([
      { taskIds: ['early-1'] },
      { caseIds: ['case-1'], urgency: 'transition' },
    ])
    late.factChanges.changed({ taskIds: ['late-1'] })
    expect(fake.told).toHaveLength(3)
    expect(fake.told[2]).toEqual({ taskIds: ['late-1'] })
  })

  test('before binding a deletion and an archive refuse; the after-commit notice is a no-op', async () => {
    const late = createLateStatisticsProjection()
    await expect(
      late.deletion.deletedInTx(TX, { taskIds: ['t'], ancestorTaskIds: [] }),
    ).rejects.toThrow('statistics-projection-not-bound')
    await expect(late.archive.markArchivedInTx(TX, ['t'])).rejects.toThrow(
      'statistics-projection-not-bound',
    )
    expect(() => late.deletion.afterDeletedCommit(['t'])).not.toThrow()
  })

  test('after binding the deletion and archive halves forward to the projection', async () => {
    const late = createLateStatisticsProjection()
    const fake = fakeProjection()
    late.bind(fake.projection)
    await late.deletion.deletedInTx(TX, { taskIds: ['a', 'b'], ancestorTaskIds: ['p'] })
    late.deletion.afterDeletedCommit(['a', 'b'])
    expect(await late.archive.notReadyRoots({} as never, [], { preview: true })).toEqual(
      new Set(['root-x']),
    )
    await late.archive.markArchivedInTx(TX, ['c'])
    expect(fake.calls).toEqual(['deleted:a,b', 'after-deleted:a,b', 'not-ready', 'archived:c'])
  })

  test('a second binding is a wiring bug', () => {
    const late = createLateStatisticsProjection()
    late.bind(fakeProjection().projection)
    expect(() => late.bind(fakeProjection().projection)).toThrow(
      'statistics-projection-already-bound',
    )
  })

  test('the unbound buffer is bounded', () => {
    const late = createLateStatisticsProjection()
    for (let i = 0; i < 1_500; i += 1) late.factChanges.changed({ taskIds: [`t-${i}`] })
    const fake = fakeProjection()
    late.bind(fake.projection)
    expect(fake.told).toHaveLength(1_000)
    expect(fake.told[0]).toEqual({ taskIds: ['t-0'] })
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
    const unsubscribe = observationBroadcaster.subscribe(OBSERVATION_CHANNEL, (frame, context) =>
      received.push({ frame, context }),
    )
    try {
      const detach = relayObservationFrames(frames)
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

  test('run observation gets a report for its background failures', () => {
    const composed = callArguments('daemonHttpComposition.ts', 'composeRunObservation')
    expect(composed).toHaveLength(1)
    expect(composed[0]!.get('report')).toContain('observationLog.error(')
  })
})
