// RFC-739 (design §3, §10): how the provider session owns what starts by itself and answers how to stop it — the scheduled
// backup, the refresh of the mirrors' submodules, the pump behind a commit, the control of webhook tasks. Eleven of its jobs
// share these factories, so a stop that is lost or repeated here is lost or repeated for all of them.
import { describe, expect, test } from 'bun:test'
import {
  createManagedWorkerRuntimeHandleFactory,
  createShutdownCloseParticipant,
  createStartStopDaemonRuntimeHandleFactory,
  createStartedDaemonRuntimeHandleFactory,
} from '@/bootstrap/daemonProviderRuntimeHandles'

const lifecycle = { provider: 'sqlite' as const, generationId: 'generation-1', operationId: 'boot' }

/** Lets everything run that only waited for promises that are settled by now. */
const settled = () => new Promise<void>((resolve) => setImmediate(resolve))

describe('a job whose start answers how to stop it', () => {
  test('starts with the session and is stopped once, however often the session asks', async () => {
    const said: string[] = []
    const factory = createStartedDaemonRuntimeHandleFactory({
      id: 'scheduled-backup',
      async start() {
        said.push('start')
        return { stop: () => void said.push('stop'), awaitIdle: null }
      },
    })
    expect(factory.id).toBe('scheduled-backup')
    expect(said).toEqual([])

    const handle = await factory.start(lifecycle)
    expect(said).toEqual(['start'])
    await Promise.all([handle.stop(), handle.stop()])
    await handle.stop()
    await handle.drain()
    expect(said).toEqual(['start', 'stop'])
  })

  for (const [how, refuse] of [
    ['answers with a failure', () => Promise.reject(new Error('the pump is still busy'))],
    [
      'throws at once',
      () => {
        throw new Error('the pump is still busy')
      },
    ],
  ] satisfies [string, () => Promise<never>][])
    test(`a stop that ${how} is made again by the next one, and only a stop that worked is the last`, async () => {
      let stops = 0
      const handle = await createStartedDaemonRuntimeHandleFactory({
        id: 'after-commit-event-pump',
        start: () => ({
          stop() {
            stops += 1
            return stops === 1 ? refuse() : undefined
          },
          awaitIdle: null,
        }),
      }).start(lifecycle)

      const [first, meanwhile] = await Promise.allSettled([handle.stop(), handle.stop()])
      expect([first.status, meanwhile.status]).toEqual(['rejected', 'rejected'])
      expect(stops).toBe(1)
      // It is still running, so there is nothing to drain yet.
      await expect(Promise.resolve(handle.drain())).rejects.toMatchObject({
        code: 'daemon-provider-runtime-handle-drain-before-stop',
      })

      await handle.stop()
      await handle.stop()
      await handle.drain()
      expect(stops).toBe(2)
    })

  test('a drain before the stop is refused with the name of the job', async () => {
    const handle = await createStartedDaemonRuntimeHandleFactory({
      id: 'batch-import-gc',
      start: () => ({ stop: () => undefined, awaitIdle: null }),
    }).start(lifecycle)
    await expect(Promise.resolve(handle.drain())).rejects.toMatchObject({
      code: 'daemon-provider-runtime-handle-drain-before-stop',
      message: 'daemon provider runtime handle batch-import-gc cannot drain before stop',
    })
  })

  test('the drain waits for the stop, then for what was still under way', async () => {
    const stopped = Promise.withResolvers<void>()
    const idle = Promise.withResolvers<void>()
    const said: string[] = []
    const handle = await createStartedDaemonRuntimeHandleFactory({
      id: 'submodule-refresh',
      start: () => ({
        stop: () => stopped.promise,
        awaitIdle() {
          said.push('asked for the work under way')
          return idle.promise
        },
      }),
    }).start(lifecycle)

    void handle.stop()
    const drained = Promise.resolve(handle.drain()).then(() => void said.push('drained'))
    await settled()
    expect(said).toEqual([])
    stopped.resolve()
    await settled()
    expect(said).toEqual(['asked for the work under way'])
    idle.resolve()
    await drained
    expect(said).toEqual(['asked for the work under way', 'drained'])
  })

  test('without work of its own the end of the stop is the end of the drain', async () => {
    const stopped = Promise.withResolvers<void>()
    let drained = false
    const handle = await createStartedDaemonRuntimeHandleFactory({
      id: 'batch-import-gc',
      start: () => ({ stop: () => stopped.promise, awaitIdle: null }),
    }).start(lifecycle)
    void handle.stop()
    const draining = Promise.resolve(handle.drain()).then(() => {
      drained = true
    })
    await settled()
    expect(drained).toBe(false)
    stopped.resolve()
    await draining
    expect(drained).toBe(true)
  })

  test('a session that resumes starts the job again, on a handle of its own', async () => {
    const running = new Set<number>()
    let started = 0
    const factory = createStartedDaemonRuntimeHandleFactory({
      id: 'webhook-terminal-control',
      start() {
        const life = ++started
        running.add(life)
        return { stop: () => running.delete(life), awaitIdle: null }
      },
    })
    const before = await factory.start(lifecycle)
    await before.stop()
    const after = await factory.start(lifecycle)
    expect([...running]).toEqual([2])
    await before.stop()
    expect([...running]).toEqual([2])
    await after.stop()
    expect([...running]).toEqual([])
  })

  test('a job that cannot start leaves no handle behind', async () => {
    const factory = createStartedDaemonRuntimeHandleFactory({
      id: 'scheduled-backup',
      start: async () => {
        throw new Error('the settings cannot be read')
      },
    })
    await expect(Promise.resolve(factory.start(lifecycle))).rejects.toThrow(
      'the settings cannot be read',
    )
  })
})

test('a projection job whose stop failed is stopped again too', async () => {
  let stops = 0
  const handle = await createStartStopDaemonRuntimeHandleFactory({
    id: 'observation-backfill',
    start: () => undefined,
    async stop() {
      stops += 1
      if (stops === 1) throw new Error('the merger still writes')
    },
  }).start(lifecycle)
  await expect(Promise.resolve(handle.stop())).rejects.toThrow('the merger still writes')
  await handle.stop()
  await handle.drain()
  expect(stops).toBe(2)
})

describe('what only the end of the daemon closes', () => {
  const end = { reason: 'daemon-shutdown' as const, provider: 'sqlite' as const, generationId: 'g' }

  test('goes on through a provider switch, for the session that takes over', async () => {
    let closed = 0
    const participant = createShutdownCloseParticipant(
      'task-execution-graceful-shutdown',
      async () => {
        closed += 1
      },
    )
    expect(participant.id).toBe('task-execution-graceful-shutdown')
    await participant.close({ ...end, reason: 'provider-switch' })
    expect(closed).toBe(0)
    await participant.close(end)
    expect(closed).toBe(1)
  })

  test('is waited for, and its failure is the failure of the close', async () => {
    const running = Promise.withResolvers<void>()
    let closed = false
    const closing = Promise.resolve(
      createShutdownCloseParticipant('tasks', () => running.promise).close(end),
    ).then(() => {
      closed = true
    })
    await settled()
    expect(closed).toBe(false)
    running.resolve()
    await closing
    await expect(
      Promise.resolve(
        createShutdownCloseParticipant('tasks', () =>
          Promise.reject(new Error('a task would not stop')),
        ).close(end),
      ),
    ).rejects.toThrow('a task would not stop')
  })
})

describe('the end of a managed worker', () => {
  function worker() {
    const ended = Promise.withResolvers<void>()
    const heard: unknown[] = []
    const factory = createManagedWorkerRuntimeHandleFactory({
      id: 'committed-events',
      stopReason: 'provider-session-paused',
      start: () => ({ stop: async () => ended.resolve(), done: ended.promise }),
      onUnexpectedEnd: (error) => void heard.push(error),
    })
    return { ended, heard, factory }
  }

  test('one that ended by itself with an error is heard at once, long before the session stops it', async () => {
    const { ended, heard, factory } = worker()
    const handle = await factory.start(lifecycle)
    const failure = new Error('the dispatcher lost its database')
    ended.reject(failure)
    await settled()
    expect(heard).toEqual([failure])
    // The stop of the session reports it once more.
    await expect(Promise.resolve(handle.drain())).rejects.toBe(failure)
  })

  test('one that ended because it was stopped is nothing to hear of', async () => {
    const { heard, factory } = worker()
    const handle = await factory.start(lifecycle)
    await handle.stop()
    await handle.drain()
    await settled()
    expect(heard).toEqual([])
  })
})
