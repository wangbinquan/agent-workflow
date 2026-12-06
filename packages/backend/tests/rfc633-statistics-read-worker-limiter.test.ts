// RFC-633 §8.1 (design/RFC-633-observability-complete-live-statistics/design.md) — on PostgreSQL the
// statistics are read in process and their calls are capped per purpose (the page four, the
// statistic jobs two). This file locks `limitStatisticsReadPorts`:
//   - never more than N calls run at once, and the calls over the cap start first come first
//     served, whatever order the running ones finish in;
//   - each caller gets its own call's value or error, and a failing call (also one that throws
//     before it returns a promise) frees its slot for the next;
//   - paused, the ports answer observation-statistics-unavailable (503) at once and the waiting
//     calls fail the same way while the running ones finish, and pause resolves once they have;
//     resume takes calls again;
//   - close fails the waiting calls and every later one, and resolves once the running ones have
//     ended;
//   - the limited ports offer the same methods as the ports they wrap and call them on their own
//     port; a limit below one is refused.
import { describe, expect, test } from 'bun:test'
import { limitStatisticsReadPorts } from '@/modules/run-observability/infrastructure/statistics/readLimiter'
import type { StatisticsReadPorts } from '@/modules/run-observability/infrastructure/statistics/readWorker/readPorts'
import {
  OBSERVATION_STATISTICS_UNAVAILABLE_CODE,
  isStatisticsUnavailable,
} from '@/modules/run-observability/infrastructure/statistics/readWorker/unavailable'
import { DomainError } from '@/platform/errors/domainErrors'

async function flush(): Promise<void> {
  for (let index = 0; index < 10; index += 1) await Promise.resolve()
}

function track<T>(promise: Promise<T>) {
  const outcome: { done: boolean; value?: T; error?: unknown } = { done: false }
  promise.then(
    (value) => {
      outcome.done = true
      outcome.value = value
    },
    (error: unknown) => {
      outcome.done = true
      outcome.error = error
    },
  )
  return outcome
}

function expectUnavailable(error: unknown): void {
  expect(error).toBeInstanceOf(DomainError)
  expect(error).toMatchObject({
    code: OBSERVATION_STATISTICS_UNAVAILABLE_CODE,
    category: 'unavailable',
  })
  expect(isStatisticsUnavailable(error)).toBe(true)
}

/** Ports whose calls run until the test finishes them, counting how many run at once. */
function controllablePorts() {
  const started: string[] = []
  const gates = new Map<
    string,
    { readonly resolve: (value: unknown) => void; readonly reject: (error: unknown) => void }
  >()
  const load = { active: 0, peak: 0 }
  const run = (label: string) =>
    new Promise<unknown>((resolve, reject) => {
      started.push(label)
      load.active += 1
      load.peak = Math.max(load.peak, load.active)
      gates.set(label, {
        resolve: (value) => {
          load.active -= 1
          resolve(value)
        },
        reject: (error) => {
          load.active -= 1
          reject(error)
        },
      })
    })
  const ports = {
    statistics: { note: (label: string) => run(label) },
    jobs: { count: (label: string) => run(label) },
  } as unknown as StatisticsReadPorts
  return {
    ports,
    started,
    load,
    finish: (label: string, value: unknown = label.toUpperCase()) =>
      gates.get(label)!.resolve(value),
    fail: (label: string, error: unknown) => gates.get(label)!.reject(error),
  }
}

type Labelled = (label: string) => Promise<unknown>
const noteOf = (ports: StatisticsReadPorts) => ports.statistics.note as unknown as Labelled
const countOf = (ports: StatisticsReadPorts) => ports.jobs.count as unknown as Labelled

describe('RFC-633 statistics read limiter', () => {
  test('never more than the limit at once; the rest start first come first served', async () => {
    const fake = controllablePorts()
    const limited = limitStatisticsReadPorts(fake.ports, 3)
    const note = noteOf(limited.ports)
    const labels = ['a', 'b', 'c', 'd', 'e', 'f', 'g']
    const outcomes = labels.map((label) => track(note(label)))
    expect(fake.started).toEqual(['a', 'b', 'c'])
    expect(limited.load()).toEqual({ running: 3, waiting: 4 })

    fake.finish('b')
    await flush()
    expect(fake.started).toEqual(['a', 'b', 'c', 'd'])
    fake.finish('d')
    fake.finish('a')
    await flush()
    expect(fake.started).toEqual(['a', 'b', 'c', 'd', 'e', 'f'])
    for (const label of ['c', 'f', 'e', 'g']) {
      await flush()
      fake.finish(label)
    }
    await flush()
    expect(fake.started).toEqual(labels)
    expect(outcomes.map((outcome) => outcome.value)).toEqual(
      labels.map((label) => label.toUpperCase()),
    )
    expect(fake.load.peak).toBe(3)
    expect(limited.load()).toEqual({ running: 0, waiting: 0 })
  })

  test('under a long stream of calls the cap holds and the start order is the call order', async () => {
    const fake = controllablePorts()
    const limited = limitStatisticsReadPorts(fake.ports, 4)
    const count = countOf(limited.ports)
    const labels = Array.from({ length: 50 }, (_, index) => `call-${index}`)
    const outcomes = labels.map((label) => track(count(label)))
    // Always finish the newest running call: the oldest waiting one must still start next.
    for (let finished = 0; finished < labels.length; finished += 1) {
      await flush()
      const running = fake.started.filter((label) => !outcomes[labels.indexOf(label)]!.done)
      expect(running.length).toBeGreaterThan(0)
      expect(running.length).toBeLessThanOrEqual(4)
      fake.finish(running[running.length - 1]!)
    }
    await flush()
    expect(fake.started).toEqual(labels)
    expect(fake.load.peak).toBe(4)
    expect(outcomes.every((outcome, index) => outcome.value === labels[index]!.toUpperCase())).toBe(
      true,
    )
  })

  test('a failing call fails only its caller and frees its slot', async () => {
    const fake = controllablePorts()
    const throwing = {
      statistics: {
        note: () => {
          throw new Error('thrown before a promise')
        },
      },
      jobs: fake.ports.jobs,
    } as unknown as StatisticsReadPorts
    const limited = limitStatisticsReadPorts(fake.ports, 1)
    const count = countOf(limited.ports)
    const first = track(count('first'))
    const second = track(count('second'))
    expect(fake.started).toEqual(['first'])
    fake.fail('first', new Error('no such table'))
    await flush()
    expect(first.error).toMatchObject({ message: 'no such table' })
    expect(fake.started).toEqual(['first', 'second'])
    fake.finish('second')
    await flush()
    expect(second.value).toBe('SECOND')

    const strict = limitStatisticsReadPorts(throwing, 1)
    const thrown = track(noteOf(strict.ports)('x'))
    const after = track(countOf(strict.ports)('after'))
    await flush()
    expect(thrown.error).toMatchObject({ message: 'thrown before a promise' })
    expect(fake.started).toEqual(['first', 'second', 'after'])
    fake.finish('after')
    await flush()
    expect(after.value).toBe('AFTER')
  })

  test('paused, calls fail at once and the waiting ones fail; the running ones finish; resume takes calls again', async () => {
    const fake = controllablePorts()
    const limited = limitStatisticsReadPorts(fake.ports, 1)
    const note = noteOf(limited.ports)
    const running = track(note('running'))
    const waiting = track(note('waiting'))
    const pausing = track(limited.pause())
    expect(limited.state()).toBe('paused')
    const refused = track(note('refused'))
    await flush()
    expectUnavailable(waiting.error)
    expectUnavailable(refused.error)
    expect(running.done).toBe(false)
    // Pausing resolves once the running call has ended.
    expect(pausing.done).toBe(false)
    fake.finish('running')
    await flush()
    expect(running.value).toBe('RUNNING')
    expect(pausing.done).toBe(true)
    expect(fake.started).toEqual(['running'])

    limited.resume()
    expect(limited.state()).toBe('ready')
    const resumed = track(note('resumed'))
    expect(fake.started).toEqual(['running', 'resumed'])
    fake.finish('resumed')
    await flush()
    expect(resumed.value).toBe('RESUMED')
  })

  test('close fails the waiting calls and every later one, and resolves once the running ones ended', async () => {
    const fake = controllablePorts()
    const limited = limitStatisticsReadPorts(fake.ports, 1)
    const count = countOf(limited.ports)
    const running = track(count('running'))
    const waiting = track(count('waiting'))
    const closing = track(limited.close())
    expect(limited.state()).toBe('closed')
    await flush()
    expectUnavailable(waiting.error)
    expect(closing.done).toBe(false)
    fake.finish('running')
    await flush()
    expect(running.value).toBe('RUNNING')
    expect(closing.done).toBe(true)
    const late = track(count('late'))
    await flush()
    expectUnavailable(late.error)
    limited.resume()
    expect(limited.state()).toBe('closed')
    expect(fake.started).toEqual(['running'])
  })

  test('the limited ports offer the same methods and call them on their own port', async () => {
    const ports = {
      statistics: {
        base: 10,
        async add(this: { base: number }, value: number) {
          return this.base + value
        },
        async note() {
          return 'note'
        },
      },
      jobs: { count: async () => 3 },
    } as unknown as StatisticsReadPorts
    const limited = limitStatisticsReadPorts(ports, 2)
    expect(Object.keys(limited.ports).sort()).toEqual(['jobs', 'statistics'])
    expect(Object.keys(limited.ports.statistics).sort()).toEqual(['add', 'note'])
    const add = (limited.ports.statistics as unknown as { add(value: number): Promise<number> }).add
    expect(await add(5)).toBe(15)
    expect(await limited.ports.jobs.count(undefined as never)).toBe(3)
  })

  test('a limit below one is refused', () => {
    const { ports } = controllablePorts()
    for (const limit of [0, -1, 1.5, Number.NaN])
      expect(() => limitStatisticsReadPorts(ports, limit)).toThrow(RangeError)
  })
})
