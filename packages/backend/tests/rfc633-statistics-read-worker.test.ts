// RFC-633 D6 / §12 (design/RFC-633-observability-complete-live-statistics/design.md) — the two halves
// of a SQLite statistics read Worker without a real thread. This file locks:
//   - the protocol: requests and events are strict envelopes of one version, with identifier port
//     and method names;
//   - the port shape: the Worker serves, and the main thread's proxy offers, exactly the methods of
//     the ports `buildStatisticsReadPorts` builds (own and inherited functions, never
//     `Object.prototype`'s), each sent by its own port and method name with its arguments;
//   - the Worker's handler: calls are answered one at a time in the order they came, by id; a
//     failing call (a plain error keeps its code, name and the messages of its causes; a domain
//     error, also under drizzle's query wrapper, its category and details) never ends the Worker;
//     unknown methods, calls before the connection is open, invalid requests
//     and results that cannot be posted are answered as errors of that call; a connection that
//     cannot be opened is told without a call id and ends the Worker; close closes the connection,
//     says closed, ends the Worker and nothing after it is answered;
//   - the supervisor (with a fake Worker and a manual clock): calls made while the Worker opens its
//     connection wait for it; answers are matched by id in any order; errors reject as the Worker
//     told them; arguments that cannot be cloned fail only their call; a Worker that ends fails its
//     unanswered calls with observation-statistics-unavailable (503), calls while there is no
//     Worker fail the same way at once, and the next Worker starts after a backoff that doubles up
//     to its cap and starts over once a Worker served for `stableMs`; an invalid event, an answer to
//     a call never sent, a Worker-level error, an error event and a missed handshake each replace
//     the Worker; a late answer of a replaced Worker reaches nobody; pause lets the Worker answer
//     what it was sent, then closes it, fails new calls at once and resolves once the Worker has
//     ended; resume starts a fresh Worker;
//     close resolves once the Worker has ended, and a Worker that does not end in time (on close or
//     when replaced) is terminated and reported; one that said closed is terminated too, without a report: left to end
//     itself, its thread stayed (2026-12-25).
import { describe, expect, test } from 'bun:test'
import { DrizzleQueryError } from 'drizzle-orm'
import type { StatisticsScope } from '@/modules/run-observability/application/statistics/ports'
import {
  STATISTICS_READ_ERRORS,
  STATISTICS_READ_PROTOCOL_VERSION,
  StatisticsReadEventSchema,
  StatisticsReadRequestSchema,
  servesMethod,
  statisticsReadPortShape,
  type StatisticsReadEvent,
  type StatisticsReadWorkerDatabase,
} from '@/modules/run-observability/infrastructure/statistics/readWorker/protocol'
import { buildStatisticsReadPorts } from '@/modules/run-observability/infrastructure/statistics/readWorker/readPorts'
import {
  startStatisticsReadSupervisor,
  type StatisticsReadSupervisorOptions,
  type StatisticsReadWorkerLike,
} from '@/modules/run-observability/infrastructure/statistics/readWorker/statisticsReadSupervisor'
import { createStatisticsReadWorkerHandler } from '@/modules/run-observability/infrastructure/statistics/readWorker/statisticsReadWorkerHandler'
import { OBSERVATION_STATISTICS_UNAVAILABLE_CODE } from '@/modules/run-observability/infrastructure/statistics/readWorker/unavailable'
import { createWorkerStatisticsReadPorts } from '@/modules/run-observability/infrastructure/statistics/readWorker/workerPorts'
import { DomainError } from '@/platform/errors/domainErrors'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'

const VERSION = STATISTICS_READ_PROTOCOL_VERSION
const DATABASE: StatisticsReadWorkerDatabase = {
  path: '/nonexistent/rfc633-read-worker.sqlite',
  busyTimeoutMs: 5_000,
  pageCacheMib: 8,
  mmapMib: 0,
}
const SCOPE: StatisticsScope = {
  from: 0,
  to: 86_400_000,
  types: ['workflow'],
  capability: null,
  unitId: null,
  attribute: null,
  revision: null,
  viewer: { userId: 'u-admin', canReadAll: true },
}
const NOTE = { units: 2, unitsWithoutUsage: 1, unitsWithoutRuntime: 1, runsWithoutCause: 3 }
/** A driver error as drizzle reports a failed query. */
const WRAPPED_DRIVER_ERROR = new DrizzleQueryError(
  'select o.missing from observation_units o',
  [],
  Object.assign(new Error('no such column: o.missing'), {
    name: 'SQLiteError',
    code: 'SQLITE_ERROR',
  }),
)
/** Building the ports opens nothing and runs nothing, so a bare handle names their methods. */
const SHAPE = statisticsReadPortShape(buildStatisticsReadPorts({} as PersistenceDb))

/** Microtasks run, nothing else. */
async function flush(): Promise<void> {
  for (let index = 0; index < 10; index += 1) await Promise.resolve()
}

/** Watches a promise from the start, so its rejection is never unhandled. */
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
}

// --- a fake Worker and a manual clock ----------------------------------------------------------

interface PostedCall {
  readonly type: 'call'
  readonly version: number
  readonly id: number
  readonly port: string
  readonly method: string
  readonly args: readonly unknown[]
}

class FakeWorker implements StatisticsReadWorkerLike {
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null
  onerror: ((event: ErrorEvent) => unknown) | null = null
  readonly posted: Record<string, unknown>[] = []
  terminated = false
  private readonly closeListeners: ((event: { readonly code?: number }) => void)[] = []

  addEventListener(_type: 'close', listener: (event: { readonly code?: number }) => void): void {
    this.closeListeners.push(listener)
  }
  postMessage(message: unknown): void {
    const posted = message as Record<string, unknown>
    // Like structured clone: a function cannot be posted.
    if (
      posted.type === 'call' &&
      (posted.args as unknown[]).some((arg) => typeof arg === 'function')
    )
      throw Object.assign(new Error('The object can not be cloned.'), { name: 'DataCloneError' })
    this.posted.push(posted)
  }
  terminate(): void {
    this.terminated = true
  }
  send(event: Record<string, unknown>): void {
    this.onmessage?.({ data: { version: VERSION, ...event } } as MessageEvent<unknown>)
  }
  ready(): void {
    this.send({ type: 'ready' })
  }
  answer(id: number, value: unknown): void {
    this.send({ type: 'result', id, value })
  }
  refuse(id: number | null, fields: Record<string, unknown>): void {
    this.send({ type: 'error', id, name: 'Error', message: '', category: null, ...fields })
  }
  closed(): void {
    this.send({ type: 'closed' })
  }
  exit(code?: number): void {
    for (const listener of this.closeListeners) listener(code === undefined ? {} : { code })
  }
  types(): string[] {
    return this.posted.map((message) => String(message.type))
  }
  calls(): PostedCall[] {
    return this.posted.filter((message) => message.type === 'call') as unknown as PostedCall[]
  }
  lastCall(): PostedCall {
    const calls = this.calls()
    return calls[calls.length - 1]!
  }
}

function manualClock() {
  let time = 0
  const timers: { at: number; fn: () => void; cleared: boolean }[] = []
  return {
    now: () => time,
    setTimer: (fn: () => void, ms: number): unknown => {
      const timer = { at: time + ms, fn, cleared: false }
      timers.push(timer)
      return timer
    },
    clearTimer: (handle: unknown): void => {
      ;(handle as { cleared: boolean }).cleared = true
    },
    /** Moves time forward, firing every timer that falls due, in order. */
    advance(ms: number): void {
      const target = time + ms
      for (;;) {
        const due = timers
          .filter((timer) => !timer.cleared && timer.at <= target)
          .sort((a, b) => a.at - b.at)[0]
        if (due === undefined) break
        due.cleared = true
        time = due.at
        due.fn()
      }
      time = target
    },
    /** The delays of the timers still to fire. */
    pending: () => timers.filter((timer) => !timer.cleared).map((timer) => timer.at - time),
  }
}

function supervised(overrides: Partial<StatisticsReadSupervisorOptions> = {}) {
  const clock = manualClock()
  const workers: FakeWorker[] = []
  const reports: string[] = []
  const supervisor = startStatisticsReadSupervisor({
    name: 'page',
    workerEntry: './unused.ts',
    database: DATABASE,
    workerFactory: () => {
      const worker = new FakeWorker()
      workers.push(worker)
      return worker
    },
    report: (error) => reports.push(error instanceof Error ? error.message : String(error)),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    ...overrides,
  })
  const ports = createWorkerStatisticsReadPorts(supervisor, SHAPE)
  return { clock, workers, reports, supervisor, ports, worker: (index: number) => workers[index]! }
}

// --- protocol and port shape -----------------------------------------------------------------------

describe('RFC-633 statistics read Worker protocol', () => {
  test('requests and events are strict envelopes of one version', () => {
    const call = {
      type: 'call',
      version: VERSION,
      id: 1,
      port: 'statistics',
      method: 'note',
      args: [],
    }
    expect(StatisticsReadRequestSchema.safeParse(call).success).toBe(true)
    expect(StatisticsReadRequestSchema.safeParse({ ...call, version: 2 }).success).toBe(false)
    expect(StatisticsReadRequestSchema.safeParse({ ...call, extra: true }).success).toBe(false)
    expect(StatisticsReadRequestSchema.safeParse({ ...call, id: 0 }).success).toBe(false)
    for (const name of ['__proto__', 'a.b', '', 'x'.repeat(65)])
      expect(StatisticsReadRequestSchema.safeParse({ ...call, method: name }).success).toBe(false)
    expect(
      StatisticsReadRequestSchema.safeParse({ type: 'init', version: VERSION, database: DATABASE })
        .success,
    ).toBe(true)
    expect(
      StatisticsReadRequestSchema.safeParse({
        type: 'init',
        version: VERSION,
        database: { ...DATABASE, pageCacheMib: 1 },
      }).success,
    ).toBe(false)
    expect(StatisticsReadEventSchema.safeParse({ type: 'result', version: VERSION }).success).toBe(
      false,
    )
    const error = {
      type: 'error',
      version: VERSION,
      id: null,
      code: 'x',
      name: 'Error',
      message: '',
      category: null,
    }
    expect(StatisticsReadEventSchema.safeParse(error).success).toBe(true)
    expect(StatisticsReadEventSchema.safeParse({ ...error, category: 'teapot' }).success).toBe(
      false,
    )
    expect(StatisticsReadEventSchema.safeParse({ ...error, status: null }).success).toBe(false)
    expect(StatisticsReadEventSchema.safeParse({ ...error, code: '' }).success).toBe(false)
  })

  test('the shape is every function of each port, own or inherited, never Object.prototype’s', () => {
    class Base {
      async inherited(): Promise<number> {
        return 1
      }
    }
    class Port extends Base {
      async own(): Promise<number> {
        return 2
      }
    }
    const shape = statisticsReadPortShape({
      classy: new Port(),
      plain: { b: async () => 1, a: () => 2, value: 3 },
      notAPort: 5,
      nothing: null,
    })
    expect(shape).toEqual({ classy: ['inherited', 'own'], plain: ['a', 'b'] })
    expect(servesMethod(shape, 'plain', 'a')).toBe(true)
    for (const [port, method] of [
      ['plain', 'value'],
      ['plain', 'toString'],
      ['plain', 'constructor'],
      ['classy', 'hasOwnProperty'],
      ['toString', 'call'],
      ['notAPort', 'a'],
    ] as const)
      expect(servesMethod(shape, port, method)).toBe(false)
  })

  test('the proxy offers exactly the methods buildStatisticsReadPorts builds, each sent by its own name', async () => {
    const built = buildStatisticsReadPorts({} as PersistenceDb)
    const expectedPorts = [
      'employee',
      'jobs',
      'listActual',
      'listCalls',
      'listDefinitions',
      'listLive',
      'listScopes',
      'listUnits',
      'statistics',
      'workgroup',
    ]
    expect(Object.keys(SHAPE).sort()).toEqual(expectedPorts)
    expect(SHAPE.statistics).toEqual(Object.keys(built.statistics).sort())
    expect(SHAPE.jobs).toEqual(Object.keys(built.jobs).sort())
    expect(SHAPE.statistics).toEqual(
      expect.arrayContaining(['definitions', 'note', 'samples', 'stageTotals']),
    )
    expect(SHAPE.jobs).toEqual(expect.arrayContaining(['changedSince', 'count']))

    const sent: (readonly [string, string, readonly unknown[]])[] = []
    const proxy = createWorkerStatisticsReadPorts(
      {
        call: async (port, method, args) => {
          sent.push([port, method, args])
          return `${port}.${method}`
        },
      },
      SHAPE,
    ) as unknown as Record<string, Record<string, (...args: unknown[]) => Promise<unknown>>>
    expect(Object.keys(proxy).sort()).toEqual(expectedPorts)
    const expected: (readonly [string, string, readonly unknown[]])[] = []
    for (const [port, methods] of Object.entries(SHAPE)) {
      expect(Object.keys(proxy[port]!).sort()).toEqual([...methods])
      for (const method of methods) {
        expect(await proxy[port]![method]!(SCOPE, 'two', new Map([['k', 1]]))).toBe(
          `${port}.${method}`,
        )
        expected.push([port, method, [SCOPE, 'two', new Map([['k', 1]])]])
      }
    }
    expect(sent).toEqual(expected)
  })
})

// --- the Worker's handler --------------------------------------------------------------------------

function handled(ports: object, options: { readonly openFails?: unknown } = {}) {
  const events: StatisticsReadEvent[] = []
  const opened: StatisticsReadWorkerDatabase[] = []
  const state = { exits: 0, connectionsClosed: 0 }
  let cannotClone: (event: StatisticsReadEvent) => boolean = () => false
  const handler = createStatisticsReadWorkerHandler({
    open: (database) => {
      opened.push(database)
      if (options.openFails !== undefined) throw options.openFails
      return {
        ports,
        close: () => {
          state.connectionsClosed += 1
        },
      }
    },
    emit: (event) => {
      if (cannotClone(event))
        throw Object.assign(new Error('The object can not be cloned.'), { name: 'DataCloneError' })
      events.push(event)
    },
    exit: () => {
      state.exits += 1
    },
  })
  const call = (id: number, port: string, method: string, args: unknown[] = []) =>
    handler.receive({ type: 'call', version: VERSION, id, port, method, args })
  return {
    handler,
    events,
    opened,
    state,
    call,
    init: () => handler.receive({ type: 'init', version: VERSION, database: DATABASE }),
    close: () => handler.receive({ type: 'close', version: VERSION }),
    refuseToClone: (predicate: (event: StatisticsReadEvent) => boolean) => {
      cannotClone = predicate
    },
  }
}

describe('RFC-633 statistics read Worker handler', () => {
  test('opens once, then answers each call by id with the method’s value', async () => {
    const seen: unknown[][] = []
    const w = handled({
      statistics: {
        note: async (...args: unknown[]) => {
          seen.push(args)
          return NOTE
        },
      },
      jobs: { count: async () => 7 },
    })
    await w.init()
    expect(w.opened).toEqual([DATABASE])
    expect(w.events).toEqual([{ type: 'ready', version: VERSION }])
    await w.call(4, 'statistics', 'note', [SCOPE, 3])
    await w.call(5, 'jobs', 'count', [SCOPE])
    expect(seen).toEqual([[SCOPE, 3]])
    expect(w.events.slice(1)).toEqual([
      { type: 'result', version: VERSION, id: 4, value: NOTE },
      { type: 'result', version: VERSION, id: 5, value: 7 },
    ])
    expect(w.state.exits).toBe(0)
  })

  test('calls are answered one at a time in the order they came, even when a method yields', async () => {
    const order: string[] = []
    let release: () => void = () => {}
    const w = handled({
      statistics: {
        slow: async () => {
          order.push('slow:start')
          await new Promise<void>((resolve) => {
            release = resolve
          })
          order.push('slow:end')
          return 'slow'
        },
        fast: async () => {
          order.push('fast')
          return 'fast'
        },
      },
    })
    await w.init()
    const first = w.call(1, 'statistics', 'slow')
    const second = w.call(2, 'statistics', 'fast')
    await flush()
    expect(order).toEqual(['slow:start'])
    release()
    await Promise.all([first, second])
    expect(order).toEqual(['slow:start', 'slow:end', 'fast'])
    expect(w.events.slice(1).map((event) => (event.type === 'result' ? event.id : null))).toEqual([
      1, 2,
    ])
  })

  test('a failing call is answered as an error and the Worker serves on', async () => {
    const w = handled({
      statistics: {
        sqlite: async () => {
          throw Object.assign(new Error('no such table: observation_units'), {
            name: 'SQLiteError',
            code: 'SQLITE_ERROR',
          })
        },
        nameless: async () => {
          throw new RangeError('not an integer: NaN')
        },
        domain: async () => {
          throw new DomainError(
            'observation-unsupported',
            'no actual spend for one unit',
            'invalid-request',
            {
              scope: 'unit',
            },
          )
        },
        unclonableDetails: async () => {
          throw new DomainError(
            'observation-unsupported',
            'details stay behind',
            'invalid-request',
            {
              f: () => 1,
            },
          )
        },
        thrownText: async () => {
          throw 'plain text'
        },
        wrappedDomain: async () => {
          throw new DrizzleQueryError(
            'select 1',
            [],
            new DomainError('observation-unsupported', 'refused inside a query', 'conflict'),
          )
        },
        wrappedDriver: async () => {
          throw WRAPPED_DRIVER_ERROR
        },
        fine: async () => 'still here',
      },
    })
    w.refuseToClone(
      (event) =>
        event.type === 'error' &&
        typeof (event.details as { f?: unknown } | undefined)?.f === 'function',
    )
    await w.init()
    for (const [id, method] of [
      [1, 'sqlite'],
      [2, 'nameless'],
      [3, 'domain'],
      [4, 'unclonableDetails'],
      [5, 'thrownText'],
      [6, 'wrappedDomain'],
      [7, 'wrappedDriver'],
      [8, 'fine'],
    ] as const)
      await w.call(id, 'statistics', method)
    expect(w.events.slice(1)).toEqual([
      {
        type: 'error',
        version: VERSION,
        id: 1,
        code: 'SQLITE_ERROR',
        name: 'SQLiteError',
        message: 'no such table: observation_units',
        category: null,
      },
      {
        type: 'error',
        version: VERSION,
        id: 2,
        code: 'RangeError',
        name: 'RangeError',
        message: 'not an integer: NaN',
        category: null,
      },
      {
        type: 'error',
        version: VERSION,
        id: 3,
        code: 'observation-unsupported',
        name: 'DomainError',
        message: 'no actual spend for one unit',
        category: 'invalid-request',
        details: { scope: 'unit' },
      },
      {
        type: 'error',
        version: VERSION,
        id: 4,
        code: 'observation-unsupported',
        name: 'DomainError',
        message: 'details stay behind',
        category: 'invalid-request',
      },
      {
        type: 'error',
        version: VERSION,
        id: 5,
        code: STATISTICS_READ_ERRORS.failed,
        name: 'Error',
        message: 'plain text',
        category: null,
      },
      // A domain error under drizzle's query wrapper is found as the HTTP error handler finds it.
      {
        type: 'error',
        version: VERSION,
        id: 6,
        code: 'observation-unsupported',
        name: 'DomainError',
        message: 'refused inside a query',
        category: 'conflict',
      },
      // Any other wrapped error keeps the driver's code and name, and every message of the chain.
      {
        type: 'error',
        version: VERSION,
        id: 7,
        code: 'SQLITE_ERROR',
        name: 'SQLiteError',
        message: `${WRAPPED_DRIVER_ERROR.message} <- no such column: o.missing`,
        category: null,
      },
      { type: 'result', version: VERSION, id: 8, value: 'still here' },
    ])
    expect(w.state.exits).toBe(0)
  })

  test('unknown methods, calls before the connection, invalid requests and unclonable results are errors of their call', async () => {
    const w = handled({
      statistics: { note: async () => NOTE, unclonable: async () => ({ f: () => 1 }) },
    })
    await w.call(1, 'statistics', 'note')
    await w.init()
    await w.call(2, 'statistics', 'missing')
    await w.call(3, 'statistics', 'toString')
    await w.call(4, 'statistics', 'constructor')
    await w.call(5, 'nowhere', 'note')
    await w.handler.receive({ type: 'call', version: VERSION, id: 6, port: 'statistics' })
    await w.handler.receive('not a message')
    w.refuseToClone(
      (event) =>
        event.type === 'result' && typeof (event.value as { f?: unknown } | null)?.f === 'function',
    )
    await w.call(7, 'statistics', 'unclonable')
    await w.call(8, 'statistics', 'note')
    const answers = w.events.map((event) =>
      event.type === 'error' ? [event.id, event.code] : [event.type],
    )
    expect(answers).toEqual([
      [1, STATISTICS_READ_ERRORS.notReady],
      ['ready'],
      [2, STATISTICS_READ_ERRORS.unknownMethod],
      [3, STATISTICS_READ_ERRORS.unknownMethod],
      [4, STATISTICS_READ_ERRORS.unknownMethod],
      [5, STATISTICS_READ_ERRORS.unknownMethod],
      [6, STATISTICS_READ_ERRORS.protocol],
      [null, STATISTICS_READ_ERRORS.protocol],
      [7, STATISTICS_READ_ERRORS.unclonable],
      ['result'],
    ])
    expect(w.state.exits).toBe(0)
  })

  test('a connection that cannot be opened is told without a call id and ends the Worker', async () => {
    const w = handled({}, { openFails: new Error('unable to open database file') })
    await w.init()
    expect(w.events).toEqual([
      {
        type: 'error',
        version: VERSION,
        id: null,
        code: STATISTICS_READ_ERRORS.openFailed,
        name: 'Error',
        message: 'unable to open database file',
        category: null,
      },
      { type: 'closed', version: VERSION },
    ])
    expect(w.state.exits).toBe(1)
    await w.call(1, 'statistics', 'note')
    expect(w.events).toHaveLength(2)
  })

  test('a second init is a protocol failure of the Worker itself', async () => {
    const w = handled({ statistics: { note: async () => NOTE } })
    await w.init()
    await w.init()
    expect(w.opened).toHaveLength(1)
    expect(w.events[1]).toMatchObject({
      type: 'error',
      id: null,
      code: STATISTICS_READ_ERRORS.protocol,
    })
  })

  test('close closes the connection, says closed and ends the Worker; nothing after it is answered', async () => {
    const w = handled({ statistics: { note: async () => NOTE } })
    await w.init()
    const pending = w.call(1, 'statistics', 'note')
    const closing = w.close()
    const after = w.call(2, 'statistics', 'note')
    await Promise.all([pending, closing, after])
    expect(w.events).toEqual([
      { type: 'ready', version: VERSION },
      { type: 'result', version: VERSION, id: 1, value: NOTE },
      { type: 'closed', version: VERSION },
    ])
    expect(w.state).toEqual({ exits: 1, connectionsClosed: 1 })
    await w.close()
    expect(w.state).toEqual({ exits: 1, connectionsClosed: 1 })
  })

  test('an error nothing caught is told once, without a call id', async () => {
    const w = handled({ statistics: { note: async () => NOTE } })
    await w.init()
    w.handler.fatal(new Error('uncaught'))
    w.handler.fatal(new Error('again'))
    expect(w.events.slice(1)).toEqual([
      {
        type: 'error',
        version: VERSION,
        id: null,
        code: STATISTICS_READ_ERRORS.fatal,
        name: 'Error',
        message: 'uncaught',
        category: null,
      },
    ])
  })
})

// --- the supervisor and the proxy ------------------------------------------------------------------

describe('RFC-633 statistics read supervisor', () => {
  test('a call made while the Worker opens waits for it and is answered by id', async () => {
    const h = supervised()
    const w = h.worker(0)
    expect(w.posted).toEqual([{ type: 'init', version: VERSION, database: DATABASE }])
    expect(h.supervisor.state()).toBe('starting')
    const note = track(h.ports.statistics.note(SCOPE))
    expect(w.calls()).toEqual([
      { type: 'call', version: VERSION, id: 1, port: 'statistics', method: 'note', args: [SCOPE] },
    ])
    w.ready()
    expect(h.supervisor.state()).toBe('ready')
    w.answer(1, NOTE)
    await flush()
    expect(note).toEqual({ done: true, value: NOTE })
    expect(h.reports).toEqual([])
  })

  test('answers are matched by id in any order', async () => {
    const h = supervised()
    const w = h.worker(0)
    w.ready()
    const counts = track(h.ports.statistics.attributeCounts(SCOPE, 'origin'))
    const revisions = track(h.ports.statistics.revisions([SCOPE]))
    const [first, second] = w.calls()
    expect(first!.args).toEqual([SCOPE, 'origin'])
    w.answer(second!.id, [{ revision: 2, units: 1 }])
    w.answer(first!.id, new Map([['manual', 2]]))
    await flush()
    expect(counts.value).toEqual(new Map([['manual', 2]]))
    expect(revisions.value).toEqual([{ revision: 2, units: 1 }])
  })

  test('an error rejects only its call: a domain error keeps code, category and details, any other stays internal', async () => {
    const h = supervised()
    const w = h.worker(0)
    w.ready()
    const domain = track(h.ports.statistics.note(SCOPE))
    const internal = track(h.ports.jobs.count(SCOPE))
    const fine = track(h.ports.jobs.count(SCOPE))
    const [a, b, c] = w.calls()
    w.refuse(a!.id, {
      code: 'observation-unsupported',
      name: 'DomainError',
      message: 'no actual spend for one unit',
      category: 'invalid-request',
      details: { scope: 'unit' },
    })
    w.refuse(b!.id, {
      code: 'SQLITE_ERROR',
      name: 'SQLiteError',
      message: 'no such table: observation_units',
    })
    w.answer(c!.id, 4)
    await flush()
    expect(domain.error).toBeInstanceOf(DomainError)
    expect(domain.error).toMatchObject({
      code: 'observation-unsupported',
      category: 'invalid-request',
      message: 'no actual spend for one unit',
      details: { scope: 'unit' },
    })
    expect(internal.error).toBeInstanceOf(Error)
    expect(internal.error).not.toBeInstanceOf(DomainError)
    expect(internal.error).toMatchObject({
      name: 'SQLiteError',
      code: 'SQLITE_ERROR',
      message: 'no such table: observation_units',
    })
    expect(fine.value).toBe(4)
    expect(h.supervisor.state()).toBe('ready')
    expect(h.reports).toEqual([])
  })

  test('arguments that cannot be cloned fail only their call', async () => {
    const h = supervised()
    const w = h.worker(0)
    w.ready()
    const bad = track(h.supervisor.call('statistics', 'note', [() => 1]))
    const good = track(h.ports.statistics.note(SCOPE))
    await flush()
    expect(bad.error).toMatchObject({ name: 'DataCloneError' })
    expect(bad.error).not.toMatchObject({ code: OBSERVATION_STATISTICS_UNAVAILABLE_CODE })
    w.answer(w.lastCall().id, NOTE)
    await flush()
    expect(good.value).toEqual(NOTE)
    expect(h.supervisor.state()).toBe('ready')
  })

  test('a Worker that ends fails its unanswered calls with 统计暂不可用 and is replaced after a backoff', async () => {
    const h = supervised()
    const first = h.worker(0)
    first.ready()
    const note = track(h.ports.statistics.note(SCOPE))
    const count = track(h.ports.jobs.count(SCOPE))
    const staleId = first.lastCall().id
    first.exit(3)
    await flush()
    expectUnavailable(note.error)
    expectUnavailable(count.error)
    expect(h.supervisor.state()).toBe('down')
    expect(h.reports).toEqual(["statistics read Worker 'page' ended unexpectedly (code 3)"])

    // While there is no Worker a call fails at once and is sent nowhere.
    const meanwhile = track(h.ports.statistics.note(SCOPE))
    await flush()
    expectUnavailable(meanwhile.error)
    expect(first.calls()).toHaveLength(2)

    h.clock.advance(249)
    expect(h.workers).toHaveLength(1)
    h.clock.advance(1)
    expect(h.workers).toHaveLength(2)
    const second = h.worker(1)
    expect(second.posted).toEqual([{ type: 'init', version: VERSION, database: DATABASE }])
    second.ready()
    const again = track(h.ports.statistics.note(SCOPE))
    expect(second.calls()).toHaveLength(1)

    // Late answers of the replaced Worker reach nobody, whatever id they carry.
    first.answer(staleId, 'stale')
    first.answer(second.lastCall().id, 'stale')
    await flush()
    expect(again.done).toBe(false)
    second.answer(second.lastCall().id, NOTE)
    await flush()
    expect(again.value).toEqual(NOTE)
    expect(h.reports).toHaveLength(1)
  })

  test('the backoff doubles up to its cap while Workers keep failing, and starts over once one served for stableMs', () => {
    const h = supervised({ restartBaseMs: 100, restartMaxMs: 1_000, stableMs: 5_000 })
    const delays: number[] = []
    for (let index = 0; index < 5; index += 1) {
      h.worker(index).exit(1)
      expect(h.supervisor.state()).toBe('down')
      const pending = h.clock.pending()
      expect(pending).toHaveLength(1)
      delays.push(pending[0]!)
      h.clock.advance(pending[0]!)
      expect(h.workers).toHaveLength(index + 2)
    }
    expect(delays).toEqual([100, 200, 400, 800, 1_000])

    // Ready, but ended before it served for stableMs: the backoff keeps growing.
    h.worker(5).ready()
    h.clock.advance(4_999)
    h.worker(5).exit(1)
    expect(h.clock.pending()).toEqual([1_000])
    h.clock.advance(1_000)

    // Served for stableMs: the next restart starts from the base again.
    h.worker(6).ready()
    h.clock.advance(5_000)
    h.worker(6).exit(1)
    expect(h.clock.pending()).toEqual([100])
  })

  const misbehaviours: readonly (readonly [
    string,
    (worker: FakeWorker, clock: ReturnType<typeof manualClock>) => void,
    string,
  ])[] = [
    [
      'an invalid event',
      (worker) =>
        worker.onmessage?.({ data: { type: 'result', version: VERSION } } as MessageEvent<unknown>),
      "statistics read Worker 'page' sent a message that is not a statistics read event",
    ],
    [
      'an answer to a call never sent',
      (worker) => worker.answer(999, 1),
      "statistics read Worker 'page' answered call 999, which it was not sent",
    ],
    [
      'a failure of the Worker itself',
      (worker) => worker.refuse(null, { code: STATISTICS_READ_ERRORS.fatal, message: 'uncaught' }),
      `statistics read Worker 'page' failed: ${STATISTICS_READ_ERRORS.fatal}: uncaught`,
    ],
    [
      'an error event',
      (worker, clock) => {
        let prevented = false
        worker.onerror?.({
          message: 'boom',
          preventDefault: () => {
            prevented = true
          },
        } as unknown as ErrorEvent)
        expect(prevented).toBe(true)
        clock.advance(0)
      },
      "statistics read Worker 'page' raised an error: boom",
    ],
  ]

  for (const [name, misbehave, report] of misbehaviours)
    test(`${name} replaces the Worker: its calls fail, it is asked to close, the next one starts`, async () => {
      const h = supervised({ closeTimeoutMs: 1_000 })
      const first = h.worker(0)
      first.ready()
      const note = track(h.ports.statistics.note(SCOPE))
      misbehave(first, h.clock)
      await flush()
      expectUnavailable(note.error)
      expect(h.supervisor.state()).toBe('down')
      expect(h.reports).toEqual([report])
      expect(first.types()).toEqual(['init', 'call', 'close'])
      expect(first.terminated).toBe(false)
      // It does not end in time: terminated.
      h.clock.advance(250)
      expect(h.workers).toHaveLength(2)
      h.clock.advance(750)
      expect(first.terminated).toBe(true)
      expect(h.worker(1).terminated).toBe(false)
      expect(h.reports).toEqual([
        report,
        "statistics read Worker 'page' did not end in time and was terminated",
      ])
    })

  test('a Worker that does not open its connection in time is terminated and replaced', async () => {
    const h = supervised({ handshakeTimeoutMs: 2_000 })
    const first = h.worker(0)
    const note = track(h.ports.statistics.note(SCOPE))
    h.clock.advance(1_999)
    expect(first.terminated).toBe(false)
    h.clock.advance(1)
    await flush()
    expect(first.terminated).toBe(true)
    expectUnavailable(note.error)
    expect(h.reports).toEqual(["statistics read Worker 'page' did not open its connection in time"])
    h.clock.advance(250)
    expect(h.workers).toHaveLength(2)
  })

  test('a Worker that cannot be constructed is retried with the backoff', () => {
    let attempts = 0
    const h = supervised({
      workerFactory: () => {
        attempts += 1
        if (attempts < 3) throw new Error('ModuleNotFound')
        return new FakeWorker()
      },
    })
    expect(h.supervisor.state()).toBe('down')
    expect(h.reports).toEqual([
      "statistics read Worker 'page' could not be started: ModuleNotFound",
    ])
    h.clock.advance(250)
    h.clock.advance(500)
    expect(attempts).toBe(3)
    expect(h.supervisor.state()).toBe('starting')
  })

  test('pause lets the Worker answer what it was sent, then closes it; calls fail at once until resume starts a fresh one', async () => {
    const h = supervised()
    const first = h.worker(0)
    first.ready()
    const answered = track(h.ports.statistics.note(SCOPE))
    const sent = first.lastCall()
    const pausing = track(h.supervisor.pause())
    expect(h.supervisor.state()).toBe('paused')
    expect(first.types()).toEqual(['init', 'call', 'close'])

    const refused = track(h.ports.jobs.count(SCOPE))
    await flush()
    expectUnavailable(refused.error)
    expect(first.calls()).toHaveLength(1)

    first.answer(sent.id, NOTE)
    await flush()
    expect(answered.value).toEqual(NOTE)
    // Pausing resolves once the Worker has closed its connection and ended.
    expect(pausing.done).toBe(false)
    expect(first.terminated).toBe(false)
    first.closed()
    expect(first.terminated).toBe(true)
    first.exit()
    await flush()
    expect(pausing.done).toBe(true)
    expect(h.reports).toEqual([])
    // Paused, nothing restarts.
    h.clock.advance(60_000)
    expect(h.workers).toHaveLength(1)

    h.supervisor.resume()
    expect(h.workers).toHaveLength(2)
    expect(h.supervisor.state()).toBe('starting')
    const second = h.worker(1)
    expect(second.posted).toEqual([{ type: 'init', version: VERSION, database: DATABASE }])
    second.ready()
    const afterResume = track(h.ports.jobs.count(SCOPE))
    second.answer(second.lastCall().id, 2)
    await flush()
    expect(afterResume.value).toBe(2)
  })

  test('pause while the Worker is down cancels the pending restart', async () => {
    const h = supervised()
    h.worker(0).exit(1)
    expect(h.clock.pending()).toEqual([250])
    await h.supervisor.pause()
    expect(h.clock.pending()).toEqual([])
    h.clock.advance(60_000)
    expect(h.workers).toHaveLength(1)
    h.supervisor.resume()
    expect(h.workers).toHaveLength(2)
  })

  test('close resolves once the Worker ended, terminates one that does not end in time, and stays closed', async () => {
    const h = supervised({ closeTimeoutMs: 1_000 })
    const first = h.worker(0)
    first.ready()
    const closing = track(h.supervisor.close())
    expect(h.supervisor.state()).toBe('closed')
    expect(first.types()).toEqual(['init', 'close'])
    await flush()
    expect(closing.done).toBe(false)
    h.clock.advance(1_000)
    await flush()
    expect(first.terminated).toBe(true)
    expect(closing.done).toBe(true)

    const late = track(h.ports.statistics.note(SCOPE))
    await flush()
    expectUnavailable(late.error)
    h.supervisor.resume()
    h.clock.advance(60_000)
    expect(h.workers).toHaveLength(1)
    // Closing is no failure; only the Worker that hung on it is told of.
    expect(h.reports).toEqual([
      "statistics read Worker 'page' did not end in time and was terminated",
    ])
  })

  test('close resolves when the Worker says closed, after answering what it was sent', async () => {
    const h = supervised()
    const first = h.worker(0)
    first.ready()
    const answered = track(h.ports.statistics.note(SCOPE))
    const closing = track(h.supervisor.close())
    first.answer(first.lastCall().id, NOTE)
    await flush()
    expect(first.terminated).toBe(false)
    first.closed()
    await flush()
    expect(answered.value).toEqual(NOTE)
    expect(closing.done).toBe(true)
    // Nothing is cut short, the connection is closed; only the thread is ended.
    expect(first.terminated).toBe(true)
    expect(h.reports).toEqual([])
  })
})
