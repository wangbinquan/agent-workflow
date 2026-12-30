// RFC-379: dependency ordering, readiness and shutdown-only stop budgets. A stopped job's receipt is its log line.
import { uncheckedOutcomes } from './helpers/jobOutcomes'
import { expect, test } from 'bun:test'
import { startOnExecutionActive } from '../src/bootstrap/executionActivation'
import type { ExecutionFence } from '../src/modules/system-operations/public/participants'
import { createPollingDaemonRuntimeHandleFactory } from '../src/bootstrap/daemonProviderRuntimeHandles'
import { deferred, runtimeSession, lifecycle } from './helpers/daemonLifecycle'
import { withLogLines } from './helpers/logLines'

const stoppedJobs = async (run: () => Promise<void>) =>
  (await withLogLines('lifecycle job stopped', run)).lines

const factory = (id: string, dependsOn?: readonly string[]) => ({
  id,
  dependsOn,
  start: () => ({ stop() {}, drain() {} }),
})
for (const dependencies of [['missing'], ['second'], ['first']])
  test(`rejects non-earlier dependencies: ${dependencies}`, async () => {
    await expect(
      runtimeSession({ runtimeFactories: [factory('first', dependencies), factory('second')] }),
    ).rejects.toThrow('non-earlier')
  })
test('dependencies cross the runtime/background boundary, a resume waits for ready, and every stopped job leaves a receipt', async () => {
  const ready = deferred(),
    started = deferred()
  let serving = false
  const session = await runtimeSession({
    admission: {
      closeWriterAdmission() {},
      openWriterAdmission() {
        serving = true
      },
      closeWebSocketAdmission() {},
      openWebSocketAdmission() {},
    },
    runtimeFactories: [
      {
        id: 'first',
        start: () => {
          return {
            get ready() {
              started.resolve()
              return ready.promise
            },
            stop() {},
            drain() {},
          }
        },
      },
    ],
    backgroundWriterFactories: [factory('second', ['first'])],
  })
  const resume = session.resume(lifecycle)
  await started.promise
  const waitedUntil = Date.now()
  await new Promise((resolve) => setTimeout(resolve, 5))
  expect(serving).toBe(false)
  ready.resolve()
  await resume
  expect(serving).toBe(true)
  const jobs = await stoppedJobs(() => session.close({ reason: 'daemon-shutdown' }))
  expect(jobs.map(({ id }) => id)).toEqual(['second', 'first'])
  for (const job of jobs) {
    expect(job['startedAt']).toBeGreaterThan(0)
    expect(job['readyAt']).toBeGreaterThan(waitedUntil)
    expect(job['stopOutcome']).toBe('stopped')
    expect(job['stopDurationMs']).toBeGreaterThanOrEqual(0)
  }
})
test('ready rejection rolls back the admitted handle', async () => {
  let stopped = false
  const session = await runtimeSession({
    runtimeFactories: [
      {
        id: 'bad',
        start: () => ({
          ready: Promise.reject(new Error('not ready')),
          stop() {
            stopped = true
          },
          drain() {},
        }),
      },
    ],
  })
  await expect(session.resume(lifecycle)).rejects.toThrow('not ready')
  expect(stopped).toBe(true)
})
for (const operation of ['stop', 'drain'] as const)
  test(`daemon shutdown bounds ${operation} and continues other closes`, async () => {
    const stuck = deferred()
    let closed = false
    const session = await runtimeSession({
      runtimeFactories: [
        {
          id: 'stuck',
          stopTimeoutMs: 15,
          start: () => ({
            stop: () => (operation === 'stop' ? stuck.promise : undefined),
            drain: () => (operation === 'drain' ? stuck.promise : undefined),
          }),
        },
      ],
      closeProvider() {
        closed = true
      },
    })
    await session.resume(lifecycle)
    const jobs = await stoppedJobs(() => session.close({ reason: 'daemon-shutdown' }))
    expect(closed).toBe(true)
    expect(jobs).toMatchObject([{ id: 'stuck', stopOutcome: 'timeout' }])
    stuck.resolve()
  })
for (const operation of ['pause', 'switch'] as const)
  test(`${operation} waits beyond the shutdown budget`, async () => {
    const stuck = deferred(),
      stopping = deferred()
    let completed = false
    const session = await runtimeSession({
      runtimeFactories: [
        {
          id: 'slow',
          stopTimeoutMs: 1,
          start: () => ({
            stop: () => {
              stopping.resolve()
              return stuck.promise
            },
            drain() {},
          }),
        },
      ],
    })
    await session.resume(lifecycle)
    const jobs = stoppedJobs(async () => {
      if (operation === 'pause') await session.pause(lifecycle)
      else await session.close({ reason: 'provider-switch' })
      completed = true
    })
    await stopping.promise
    await new Promise((resolve) => setTimeout(resolve, 15))
    expect(completed).toBe(false)
    stuck.resolve()
    expect(await jobs).toMatchObject([{ id: 'slow', stopOutcome: 'stopped' }])
  })
test('stop errors remain retryable and retain the provider', async () => {
  let closed = false
  let failures = 1
  const session = await runtimeSession({
    runtimeFactories: [
      {
        id: 'bad',
        start: () => ({
          stop() {
            if (failures-- > 0) throw new Error('stop failed')
          },
          drain() {},
        }),
      },
    ],
    closeProvider() {
      closed = true
    },
  })
  await session.resume(lifecycle)
  await expect(session.close({ reason: 'daemon-shutdown' })).rejects.toThrow('stop failed')
  expect(closed).toBe(false)
  const jobs = await stoppedJobs(() => session.close({ reason: 'daemon-shutdown' }))
  expect(closed).toBe(true)
  expect(jobs).toMatchObject([{ id: 'bad', stopOutcome: 'error', error: 'Error: stop failed' }])
})
test('a failed tick is reported and the polling loop goes on', async () => {
  const recovered = deferred()
  const reported: unknown[] = []
  let runs = 0
  const handle = await createPollingDaemonRuntimeHandleFactory({
    id: 'poll',
    intervalMs: 1,
    outcomes: uncheckedOutcomes(),
    runImmediately: true,
    async run() {
      if (++runs === 1) throw new Error('tick failed')
      recovered.resolve()
    },
    onError(error) {
      reported.push(error)
    },
  }).start(lifecycle)
  await recovered.promise
  await handle.stop()
  await handle.drain()
  expect(reported).toEqual([new Error('tick failed')])
})

// An activation wrapper must observe the real handle's readiness rejection.
test('deferred activation waits for ready and reports its failure', async () => {
  const active = deferred<ExecutionFence>(),
    failed = deferred<unknown>(),
    ready = deferred()
  let stopped = false
  const gated = startOnExecutionActive(
    { current: () => ({ kind: 'standby', reason: 'test' }), whenActive: () => active.promise },
    {
      id: 'deferred',
      start: () => ({
        ready: ready.promise,
        stop() {
          stopped = true
        },
        drain() {},
      }),
    },
    failed.resolve,
  )
  const handle = await gated.start(lifecycle)
  active.resolve({ epoch: 1 } as ExecutionFence)
  const error = new Error('activation readiness failed')
  ready.reject(error)
  expect(await failed.promise).toBe(error)
  await handle.stop('daemon-shutdown')
  await handle.drain()
  expect(stopped).toBe(true)
})
