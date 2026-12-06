// RFC-633 D6 — what a statistics read Worker does with each message, apart from the Worker itself:
// its entry (`statisticsReadWorker.ts`) hands over the connection opener, `postMessage` and the
// Worker's own end, so the handling runs in process too.
//
// - `init` opens the read connection and builds the ports, once. When the connection cannot be
//   opened the Worker says so (an error without a call id) and ends; the supervisor starts another.
// - `call`s are answered one at a time, in the order they came, each by its id: with the method's
//   value, or with the error the method threw. A failing call never ends the Worker.
// - `close` closes the connection, says `closed` and ends the Worker; later messages are ignored.
//
// An error is told the way the daemon's HTTP error handler reads it in process: a domain error,
// found also under drizzle's query-error wrapper, keeps its code, message, category and details; any
// other error keeps its code and name and the messages of its causes, and stays an internal error.

import { DrizzleQueryError } from 'drizzle-orm'
import { DomainError } from '@/platform/errors/domainErrors'
import {
  STATISTICS_READ_ERRORS,
  STATISTICS_READ_PROTOCOL_VERSION,
  StatisticsReadRequestSchema,
  servesMethod,
  statisticsReadPortShape,
  type StatisticsReadErrorEvent,
  type StatisticsReadEvent,
  type StatisticsReadPortShape,
  type StatisticsReadWorkerDatabase,
} from './protocol'

/** An open read connection: the ports built over it, and how to close it. */
export interface StatisticsReadConnection {
  /** What `buildStatisticsReadPorts` built over the connection. */
  readonly ports: object
  close(): void
}

export interface StatisticsReadWorkerIo {
  /** Opens the read connection and builds the ports over it; throws when it cannot. */
  readonly open: (database: StatisticsReadWorkerDatabase) => StatisticsReadConnection
  /** Posts an event to the main thread; throws when the event cannot be cloned. */
  readonly emit: (event: StatisticsReadEvent) => void
  /** Ends the Worker. */
  readonly exit: () => void
}

export interface StatisticsReadWorkerHandler {
  /** Handles one message; resolves once it, and every message before it, has been handled. */
  receive(data: unknown): Promise<void>
  /** An error nothing else caught: told once, so the supervisor replaces this Worker. */
  fatal(error: unknown): void
}

type Method = (...args: unknown[]) => unknown

const VERSION = STATISTICS_READ_PROTOCOL_VERSION
const CODE_MAX = 128
const MESSAGE_MAX = 2_000

/** The messages of an error and of its causes, outermost first. */
function messageOf(error: unknown): string {
  const parts: string[] = []
  const seen = new Set<unknown>()
  let current: unknown = error
  while (current !== undefined && current !== null && !seen.has(current) && parts.length < 8) {
    seen.add(current)
    parts.push(
      current instanceof Error
        ? current.message
        : typeof current === 'string'
          ? current
          : String(current),
    )
    current = current instanceof Error ? current.cause : undefined
  }
  return parts.join(' <- ').slice(0, MESSAGE_MAX)
}

/** The error drizzle wrapped a query failure around, as the HTTP error handler unwraps it. */
function unwrapQueryError(error: unknown): unknown {
  const seen = new Set<unknown>()
  let current = error
  while (
    current instanceof DrizzleQueryError &&
    current.cause instanceof Error &&
    !seen.has(current)
  ) {
    seen.add(current)
    current = current.cause
  }
  return current
}

function nameOf(error: unknown): string {
  const name = error instanceof Error ? error.name : ''
  return (name === '' ? 'Error' : name).slice(0, CODE_MAX)
}

/** A string `code` of the error (domain errors, SQLite errors), else its name. */
function codeOf(error: unknown): string {
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? (error as { readonly code: unknown }).code
      : undefined
  if (typeof code === 'string' && code !== '') return code.slice(0, CODE_MAX)
  if (error instanceof Error && error.name !== '') return error.name.slice(0, CODE_MAX)
  return STATISTICS_READ_ERRORS.failed
}

/** The call id of a message that is not a valid request, when it has one. */
function idOf(data: unknown): number | null {
  const id =
    typeof data === 'object' && data !== null ? (data as { readonly id?: unknown }).id : undefined
  return typeof id === 'number' && Number.isSafeInteger(id) && id >= 1 ? id : null
}

export function createStatisticsReadWorkerHandler(
  io: StatisticsReadWorkerIo,
): StatisticsReadWorkerHandler {
  let connection: StatisticsReadConnection | null = null
  let shape: StatisticsReadPortShape | null = null
  let ended = false
  let fatalTold = false
  let tail: Promise<void> = Promise.resolve()

  /** `workerCode`: the Worker's own classification, which no domain error inside overrides. */
  function emitError(id: number | null, error: unknown, workerCode?: string): void {
    const root = unwrapQueryError(error)
    const domain = workerCode === undefined && root instanceof DomainError ? root : null
    const event: StatisticsReadErrorEvent = {
      type: 'error',
      version: VERSION,
      id,
      code: (workerCode ?? codeOf(root)).slice(0, CODE_MAX),
      name: nameOf(root),
      message: domain === null ? messageOf(error) : domain.message.slice(0, MESSAGE_MAX),
      category: domain === null ? null : domain.category,
    }
    const details = domain?.details
    if (details === undefined) {
      io.emit(event)
      return
    }
    try {
      io.emit({ ...event, details })
    } catch {
      // The details cannot be cloned: the error is told without them.
      io.emit(event)
    }
  }

  function end(): void {
    if (ended) return
    ended = true
    const open = connection
    connection = null
    shape = null
    try {
      open?.close()
    } catch {
      // The Worker ends either way, and its connection with it.
    }
    io.emit({ type: 'closed', version: VERSION })
    io.exit()
  }

  async function call(id: number, port: string, method: string, args: readonly unknown[]) {
    const open = connection
    if (open === null || shape === null) {
      emitError(
        id,
        new Error('the statistics read Worker has no open connection'),
        STATISTICS_READ_ERRORS.notReady,
      )
      return
    }
    if (!servesMethod(shape, port, method)) {
      emitError(
        id,
        new Error(`the statistics read Worker serves no ${port}.${method}`),
        STATISTICS_READ_ERRORS.unknownMethod,
      )
      return
    }
    const target = (open.ports as Readonly<Record<string, Readonly<Record<string, Method>>>>)[port]!
    let value: unknown
    try {
      value = await target[method]!(...args)
    } catch (error) {
      emitError(id, error)
      return
    }
    try {
      io.emit({ type: 'result', version: VERSION, id, value })
    } catch (error) {
      emitError(id, error, STATISTICS_READ_ERRORS.unclonable)
    }
  }

  async function handle(data: unknown): Promise<void> {
    if (ended) return
    const parsed = StatisticsReadRequestSchema.safeParse(data)
    if (!parsed.success) {
      emitError(
        idOf(data),
        new Error(`not a statistics read request: ${parsed.error.message}`),
        STATISTICS_READ_ERRORS.protocol,
      )
      return
    }
    const request = parsed.data
    switch (request.type) {
      case 'init': {
        if (connection !== null) {
          emitError(
            null,
            new Error('the statistics read Worker was initialized twice'),
            STATISTICS_READ_ERRORS.protocol,
          )
          return
        }
        try {
          const opened = io.open(request.database)
          connection = opened
          shape = statisticsReadPortShape(opened.ports)
        } catch (error) {
          emitError(null, error, STATISTICS_READ_ERRORS.openFailed)
          end()
          return
        }
        io.emit({ type: 'ready', version: VERSION })
        return
      }
      case 'call':
        await call(request.id, request.port, request.method, request.args)
        return
      case 'close':
        end()
    }
  }

  function fatal(error: unknown): void {
    if (fatalTold || ended) return
    fatalTold = true
    try {
      emitError(null, error, STATISTICS_READ_ERRORS.fatal)
    } catch {
      // Nothing more can be told; the supervisor still sees the Worker end.
    }
  }

  return Object.freeze({
    receive(data: unknown): Promise<void> {
      // One message at a time, in the order they came: a call never starts before the one before
      // it has been answered, even when a method awaits more than the database.
      tail = tail.then(() => handle(data)).catch((error: unknown) => fatal(error))
      return tail
    },
    fatal,
  })
}
