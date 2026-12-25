// RFC-633 D6 — the messages between the main thread and a statistics read Worker.
//
// - `init` hands the Worker the daemon's database file and the read connection's budgets; the
//   Worker answers `ready` once its connection is open and its ports are built.
// - `call` names a port and a method of the ports `buildStatisticsReadPorts` builds and carries the
//   method's arguments; the Worker answers each call by its id, one call at a time, with `result`
//   (the method's value) or `error` (a code, a name and a message, and the category of a domain
//   error, RFC-662). An `error` without an id is the Worker's own failure: the supervisor replaces it.
// - `close` closes the connection; the Worker answers `closed`, and the supervisor ends its thread.
//
// Only the envelope is validated here. Arguments and results are the ports' structured-cloneable
// data and stay as they are.

import { z } from 'zod'
import { APP_ERROR_CATEGORIES } from '@/platform/errors/errorCategory'

export const STATISTICS_READ_PROTOCOL_VERSION = 1 as const

/** The daemon's database file and the read connection's budgets; the main thread decides them. */
export const StatisticsReadWorkerDatabaseSchema = z
  .object({
    path: z.string().min(1),
    busyTimeoutMs: z.number().int().min(0).max(60_000),
    // The bounds of `sqlitePageCacheMib` / `sqliteMmapMib` in the daemon's configuration.
    pageCacheMib: z.number().int().min(2).max(4_096),
    mmapMib: z.number().int().min(0).max(16_384),
  })
  .strict()
export type StatisticsReadWorkerDatabase = z.infer<typeof StatisticsReadWorkerDatabaseSchema>

const RequestIdSchema = z.number().int().min(1)
/** Port and method names are identifiers (`statistics`, `stageTotals`). */
const NameSchema = z.string().regex(/^[A-Za-z][A-Za-z0-9]{0,63}$/)
const Envelope = { version: z.literal(STATISTICS_READ_PROTOCOL_VERSION) }

export const StatisticsReadRequestSchema = z.discriminatedUnion('type', [
  z
    .object({ ...Envelope, type: z.literal('init'), database: StatisticsReadWorkerDatabaseSchema })
    .strict(),
  z
    .object({
      ...Envelope,
      type: z.literal('call'),
      id: RequestIdSchema,
      port: NameSchema,
      method: NameSchema,
      args: z.array(z.unknown()),
    })
    .strict(),
  z.object({ ...Envelope, type: z.literal('close') }).strict(),
])
export type StatisticsReadRequest = z.infer<typeof StatisticsReadRequestSchema>

export const StatisticsReadEventSchema = z.discriminatedUnion('type', [
  z.object({ ...Envelope, type: z.literal('ready') }).strict(),
  z
    .object({ ...Envelope, type: z.literal('result'), id: RequestIdSchema, value: z.unknown() })
    .strict(),
  z
    .object({
      ...Envelope,
      type: z.literal('error'),
      /** The call that failed; null when the Worker itself failed. */
      id: RequestIdSchema.nullable(),
      code: z.string().min(1).max(128),
      name: z.string().min(1).max(128),
      message: z.string().max(2_000),
      /** The category of a domain error; null for any other error. */
      category: z.enum(APP_ERROR_CATEGORIES).nullable(),
      /** A domain error's details, when they could be cloned. */
      details: z.unknown().optional(),
    })
    .strict(),
  z.object({ ...Envelope, type: z.literal('closed') }).strict(),
])
export type StatisticsReadEvent = z.infer<typeof StatisticsReadEventSchema>
export type StatisticsReadErrorEvent = Extract<StatisticsReadEvent, { type: 'error' }>

/** The codes of the errors the Worker reports itself (a failing method keeps its own code). */
export const STATISTICS_READ_ERRORS = {
  /** A message that is not a request of this protocol. */
  protocol: 'statistics-read-protocol',
  /** A call before the connection was opened. */
  notReady: 'statistics-read-not-ready',
  /** A port or a method the Worker does not serve. */
  unknownMethod: 'statistics-read-unknown-method',
  /** The connection could not be opened; the Worker ends. */
  openFailed: 'statistics-read-open-failed',
  /** A result that cannot be posted back (not structured-cloneable). */
  unclonable: 'statistics-read-unclonable',
  /** An error nothing in the Worker caught. */
  fatal: 'statistics-read-worker-fatal',
  /** A method failed with an error that carries no code or name of its own. */
  failed: 'statistics-read-failed',
} as const

/** The ports a reader serves: each port's method names. */
export type StatisticsReadPortShape = Readonly<Record<string, readonly string[]>>

/**
 * The methods of a set of ports: every function-valued property of each port, own or inherited
 * (never `Object.prototype`'s), sorted. The Worker serves exactly these and the main thread's
 * proxy offers exactly these, both derived from what `buildStatisticsReadPorts` builds.
 */
export function statisticsReadPortShape(ports: object): StatisticsReadPortShape {
  const shape: Record<string, readonly string[]> = {}
  for (const [port, value] of Object.entries(ports)) {
    if (typeof value !== 'object' || value === null) continue
    shape[port] = Object.freeze(methodNames(value))
  }
  return Object.freeze(shape)
}

function methodNames(port: object): string[] {
  const names = new Set<string>()
  for (
    let level: object | null = port;
    level !== null && level !== Object.prototype;
    level = Object.getPrototypeOf(level) as object | null
  ) {
    for (const name of Object.getOwnPropertyNames(level)) {
      if (name === 'constructor') continue
      if (typeof Object.getOwnPropertyDescriptor(level, name)?.value === 'function') names.add(name)
    }
  }
  return [...names].sort()
}

/** Whether `shape` serves `port.method`. */
export function servesMethod(
  shape: StatisticsReadPortShape,
  port: string,
  method: string,
): boolean {
  return Object.hasOwn(shape, port) && (shape[port]?.includes(method) ?? false)
}
