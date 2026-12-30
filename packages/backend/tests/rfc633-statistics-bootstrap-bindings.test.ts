// RFC-633 §1 "装配" / D6 / D9 / §10 (design/RFC-633-observability-complete-live-statistics/design.md) —
// the bootstrap pieces that connect the run statistics projection and its read Workers to the daemon.
//
// Why this test exists: run observation reads every owner's facts, so it is composed after the
// owners (in the HTTP graph), yet the owners need its "facts changed" sink and its deletion and
// archive halves at their own composition. `daemonApplication.ts` breaks that cycle with lexical
// closures over `http.observationProjection` (RFC-359 W11: no nullable holder / late-bind slot).
// On SQLite, `DAEMON_SESSION_ADAPTERS` supplies the Workers' entry and the database file path and
// budgets, so the daemon spawns the two read Workers on session resume and pauses/closes them on
// freeze/shutdown. That a database only in memory is read in process is the readers' own answer
// (RFC-739; `rfc633-statistics-read-worker-readers.test.ts`). The
// projection's jobs reach the lifecycle program through `createStartStopDaemonRuntimeHandleFactory`
// (a resumable, single-use handle per session resume), and its frames reach `/ws/observation`
// through `relayObservationFrames`, which carries a job frame's watchers beside it, never on the wire.
// The durable consumers mark in a transaction of their own and wake the projection's drain loop
// after its commit; the last case reads that from the source.
import { describe, expect, test } from 'bun:test'
import { readFileSync, readdirSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import ts from 'typescript'

import { DEFAULT_CONFIG, type ObservationWsMessage } from '@agent-workflow/shared'
import { DAEMON_SESSION_ADAPTERS } from '../src/bootstrap/daemonSessionAdapters'
import { createStartStopDaemonRuntimeHandleFactory } from '../src/bootstrap/daemonProviderRuntimeHandles'
import { STATISTICS_READ_WORKER_ENTRY } from '../src/bootstrap/statisticsReadWorkerPath'
import { relayObservationFrames } from '../src/modules/run-observability/composition/runObservation'
import { createObservationRealtimeTopic } from '../src/modules/runtime-management/composition'

describe('RFC-633 D6 statistics read worker database selection', () => {
  test("SQLite says which database the read Workers open, with the read connection's budgets", () => {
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

describe('RFC-633 projection frames in the session', () => {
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

/** What one bootstrap file gives under a name: to a call of it, or as a member of an object. */
function given(file: string, name: string): string[] {
  const path = resolve(import.meta.dir, '../src/bootstrap', file)
  const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true)
  const text = (node: ts.Node) => node.getText(source).replace(/\s+/g, ' ')
  const found: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAssignment(node) && text(node.name) === name)
      found.push(text(node.initializer))
    if (ts.isCallExpression(node) && text(node.expression) === name)
      found.push(node.arguments.map(text).join(', '))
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

  // Of 275 test files that name these two files or belong to the statistics, none noticed when the four lines were gone.
  test('the writes of task execution and collaboration, a deletion and an archive reach the statistics', () => {
    const bundle = 'daemonModules/taskExecution.ts'
    expect({
      tasks: given(bundle, 'attachTaskFactChanges'),
      questions: given(bundle, 'attachCollaborationFactChanges'),
      deletion: given(bundle, 'taskDeletionObservation'),
      archive: given(bundle, 'archiveObservation'),
    }).toEqual({
      tasks: ['db, input.statistics.factChanges'],
      questions: ['db, input.statistics.factChanges'],
      deletion: ['input.statistics.deletion'],
      archive: ['input.statistics.archive'],
    })
    expect(given('daemonApplication.ts', 'statistics')).toEqual([
      '{ factChanges: statistics.factChanges, deletion: statistics.deletion, archive: statistics.archive, }',
    ])
  })

  test('run observation gets a report for its background failures and read Worker settings', () => {
    const composed = callArguments('daemonHttpComposition.ts', 'composeRunObservation')
    expect(composed).toHaveLength(1)
    expect(composed[0]!.get('report')).toBe(
      "logsFailureWithStack(observationLog, 'error', 'run observation background work failed')",
    )
    // RFC-747: and each of its jobs counts its failures under its own name.
    expect(composed[0]!.get('rounds')).toBe('(job) => jobOutcomeReporter(input.jobOutcomes, job)')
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

const BACKEND_SRC = resolve(import.meta.dir, '../src')

/** Where run observation declares and implements `markTasksInTx`; every other file is a caller. */
const MARK_DEFINITION_FILES = ['participants.ts', 'projection.ts'].map((file) =>
  resolve(BACKEND_SRC, 'modules/run-observability/application/projection', file),
)

const WAKE_RULE =
  'Keep one wake of the drain loop (`<drain job>.wake?.()`, or a call named wake… without arguments) as a ' +
  'statement after the awaited transaction, in the function that runs the transaction, and none inside the ' +
  'transaction. When you move this code, move the wake with it.'

/** The name a call calls: `f` of `f()`, `a.f()` and `a.f?.()`. */
function calledName(call: ts.CallExpression): string | null {
  if (ts.isIdentifier(call.expression)) return call.expression.text
  if (ts.isPropertyAccessExpression(call.expression)) return call.expression.name.text
  return null
}

/** Every call in `root` that `matches`, nested functions included. */
function callsIn(root: ts.Node, matches: (call: ts.CallExpression) => boolean) {
  const found: ts.CallExpression[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && matches(node)) found.push(node)
    ts.forEachChild(node, visit)
  }
  visit(root)
  return found
}

/** `job.wake?.()`, `wake()`, `deps.wakeStatistics()`; not `control.wake(effectId)`, another wake. */
const isLoopWake = (call: ts.CallExpression): boolean =>
  call.arguments.length === 0 && /^wake/.test(calledName(call) ?? '')

/** What is wrong with the wake that belongs to one call of `markTasksInTx`. */
function wakeProblems(mark: ts.CallExpression): string[] {
  // The transaction is the call that was given the function whose parameter the mark passes on.
  const handle = mark.arguments[0]
  const body = ts.findAncestor(
    mark,
    (node): node is ts.ArrowFunction | ts.FunctionExpression =>
      (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) &&
      handle !== undefined &&
      ts.isIdentifier(handle) &&
      node.parameters.some(
        ({ name }) => ts.isIdentifier(name) && name.text === (handle as ts.Identifier).text,
      ),
  )
  const transaction = body?.parent
  if (body === undefined || transaction === undefined || !ts.isCallExpression(transaction))
    return ['the mark is not written inside the callback of the transaction it is part of']

  const problems: string[] = []
  if (callsIn(body, isLoopWake).length > 0)
    problems.push('the drain loop is woken inside the transaction, before the commit')
  const owner = ts.findAncestor(transaction, ts.isFunctionLike)
  const statement = ts.findAncestor(transaction, ts.isStatement)
  if (!ts.isAwaitExpression(transaction.parent))
    problems.push('the transaction is not awaited where it is called')
  // Its own statement, in a block the transaction is in too: reached whenever the commit was.
  const wokenAfter =
    owner !== undefined &&
    callsIn(owner, isLoopWake).some(
      (wake) =>
        ts.isExpressionStatement(wake.parent) &&
        ts.findAncestor(wake, ts.isFunctionLike) === owner &&
        statement !== undefined &&
        wake.getStart() >= statement.getEnd() &&
        ts.findAncestor(statement, (node) => node === wake.parent.parent) !== undefined,
    )
  if (!wokenAfter) problems.push('the drain loop is not woken after the transaction')
  return problems
}

// Found 2026-12-25. marks.ts no longer wakes the drain loop inside the caller's transaction, so
// the caller's own wake after its commit is the only prompt one for the two durable consumers.
// Without it nothing fails: the marks wait for the loop's idle poll, about a second. The case
// states the rule for every caller, wherever the code is moved, and not for one file.
// It goes by names and by the order of statements. It does not see a `return` between the
// transaction and the wake, a wake of another job, a mark that the callback does not await, or a
// caller that reaches the function as `marks['markTasksInTx']` or through a variable.
describe('RFC-633 whoever marks inside a transaction wakes the drain loop after it (source)', () => {
  test('every call of markTasksInTx is followed by a wake after the commit, none inside the transaction', () => {
    let calls = 0
    const problems: string[] = []
    for (const entry of readdirSync(BACKEND_SRC, { recursive: true })) {
      const path = resolve(BACKEND_SRC, String(entry))
      if (!path.endsWith('.ts') || MARK_DEFINITION_FILES.includes(path)) continue
      const text = readFileSync(path, 'utf8')
      if (!text.includes('markTasksInTx')) continue
      const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
      for (const mark of callsIn(source, (call) => calledName(call) === 'markTasksInTx')) {
        calls++
        const line = source.getLineAndCharacterOfPosition(mark.getStart()).line + 1
        for (const problem of wakeProblems(mark))
          problems.push(`${relative(BACKEND_SRC, path)}:${line}: ${problem}. ${WAKE_RULE}`)
      }
    }
    // A rule that checks nothing must not pass.
    if (calls === 0)
      problems.push(
        `no call of markTasksInTx found under packages/backend/src. If it was renamed, rename it here too. ${WAKE_RULE}`,
      )
    expect(problems).toEqual([])
  }, 60_000)
})
