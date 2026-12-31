// RFC-294 AC-16 / AC-17 — transaction faults for a business entry, on both engines.
//
// Why this file exists: the acceptance rows "rollback and replay" and "unknown commit outcome" (RFC-294 plan §7.1) ask
// what a *business entry* does when its transaction is refused at a late write, keeps being refused, or commits without
// the caller hearing about it. The faults here sit at the engine boundary, so the entry, its session, its retry policy
// and its driver run as in production:
//
//   refuseWrite          the first N attempts that reach one named write are refused with the engine's own retryable
//                        error. PostgreSQL: a real trigger raises 40001; its counter is a sequence, which a rollback does
//                        not undo. SQLite: inside BEGIN IMMEDIATE no other writer can make a statement fail, so the
//                        statement is refused at the native driver with SQLITE_BUSY, the code the retry policy reads.
//                        `refusals()` proves that each attempt got as far as that write, not merely to its BEGIN.
//   openFaultedDatabase  a client of the same database whose COMMIT acknowledgement can be lost. PostgreSQL: a TCP proxy
//                        hands COMMIT to the server, waits for its answer and then drops the connection (or drops it
//                        before the server hears COMMIT). SQLite commits in process, so the loss is the driver raising
//                        SQLITE_IOERR after (or instead of) the COMMIT it ran.
//
// PostgreSQL keeps DDL between the cases of a file: always `end()` / `close()` in a `finally`.
import type { Database } from 'bun:sqlite'
import { persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { createPostgresqlDatabaseClient } from '@/platform/persistence/postgresqlDatabaseClient'
import {
  createPostgresqlDatabaseRuntime,
  type InstrumentedPostgresqlDatabaseRuntime,
  type PostgresqlReservedConnection,
  type PostgresqlTransactionConnection,
  type SqlRows,
} from '@/platform/persistence/postgresqlRuntime'
import {
  recordPostgresqlStatements,
  type ProviderApplicationBinding,
  type ProviderDatabaseHarness,
} from './eachProvider'
import { startPostgresqlProxy } from './postgresqlWireProxy'
import { recordStatements, type DispatchedStatement } from './statementRecorder'

export interface WriteTarget {
  readonly table: string
  readonly verb: 'insert' | 'update'
}

const flat = (statement: string): string => statement.replace(/\s+/g, ' ').trim()
/** Whether a statement, in either engine's words, makes this write. */
export const makesWrite = (statement: string, target: WriteTarget): boolean =>
  new RegExp(
    `^${target.verb === 'insert' ? 'insert into' : 'update'} (?:"agent_workflow"\\.)?"?${target.table}"?\\b`,
    'i',
  ).test(flat(statement))
const reads = (statement: string, table: string): boolean =>
  /^(?:select|with)\b/i.test(flat(statement)) &&
  new RegExp(`\\b(?:from|join) (?:"agent_workflow"\\.)?"${table}"`, 'i').test(flat(statement))

function sqliteError(code: 'SQLITE_BUSY' | 'SQLITE_IOERR'): Error {
  return Object.assign(
    new Error(code === 'SQLITE_BUSY' ? 'database is locked' : 'disk I/O error'),
    { code, errno: code === 'SQLITE_BUSY' ? 5 : 10 },
  )
}

/** Every execution of a statement on a native SQLite connection goes through `run`; the returned function undoes it. */
function interceptSqlite(
  native: Database,
  run: (statement: string, execute: () => unknown) => unknown,
): () => void {
  const holder = native as unknown as { prepare: (...args: unknown[]) => object }
  const own = Object.getOwnPropertyDescriptor(native, 'prepare')
  const original = holder.prepare.bind(native)
  holder.prepare = (...args) =>
    new Proxy(original(...args), {
      get(target, property) {
        const value = Reflect.get(target, property) as unknown
        if (typeof value !== 'function') return value
        const bound = (value as (...parameters: unknown[]) => unknown).bind(target)
        if (!['run', 'all', 'get', 'values'].includes(String(property))) return bound
        return (...parameters: unknown[]) => run(String(args[0]), () => bound(...parameters))
      },
    })
  return () => {
    if (own === undefined) delete (native as unknown as { prepare?: unknown }).prepare
    else Object.defineProperty(native, 'prepare', own)
  }
}

export interface RefusedWrite {
  /** How many attempts reached the write and were refused there. */
  refusals(): Promise<number>
  end(): Promise<void>
}

let faultSequence = 0

/** The first `times` statements that make this write are refused with a retryable engine error. */
export async function refuseWrite(
  harness: ProviderDatabaseHarness,
  target: WriteTarget,
  times: number,
): Promise<RefusedWrite> {
  const binding = harness.applicationBinding
  if (binding.provider === 'sqlite') {
    let refused = 0
    const restore = interceptSqlite(binding.db.$client, (statement, execute) => {
      if (refused < times && makesWrite(statement, target)) {
        refused += 1
        throw sqliteError('SQLITE_BUSY')
      }
      return execute()
    })
    return { refusals: async () => refused, end: async () => restore() }
  }
  const name = `aw_refused_write_${(faultSequence += 1)}`
  await harness.executeFixtureDdl(`CREATE SEQUENCE public.${name}`)
  await harness.executeFixtureDdl(
    `CREATE FUNCTION public.${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ` +
      `IF nextval('public.${name}') <= ${times} THEN ` +
      `RAISE EXCEPTION 'injected write conflict' USING ERRCODE = '40001'; END IF; RETURN NULL; END $$`,
  )
  await harness.executeFixtureDdl(
    `CREATE TRIGGER ${name} BEFORE ${target.verb.toUpperCase()} ON ${target.table} ` +
      `FOR EACH STATEMENT EXECUTE FUNCTION public.${name}()`,
  )
  return {
    async refusals() {
      const [row] = await binding.runtime
        .providerPool()
        .unsafe(
          `SELECT least(${times}, CASE WHEN is_called THEN last_value ELSE 0 END)::int AS n FROM public.${name}`,
        )
      return Number(row!['n'])
    },
    async end() {
      await harness.executeFixtureDdl(`DROP TRIGGER IF EXISTS ${name} ON ${target.table}`)
      await harness.executeFixtureDdl(`DROP FUNCTION IF EXISTS public.${name}()`)
      await harness.executeFixtureDdl(`DROP SEQUENCE IF EXISTS public.${name}`)
    },
  }
}

export type LostCommit = 'committed, acknowledgement lost' | 'connection lost before COMMIT'

export interface FaultedDatabase {
  /** What an application is composed over. */
  readonly binding: ProviderApplicationBinding
  readonly db: PersistenceDb
  /** Every statement dispatched through `db`, transaction boundaries included. */
  readonly dispatched: readonly DispatchedStatement[]
  /** The COMMIT of the next transaction that makes this write is lost. */
  loseCommitOf(target: WriteTarget, how: LostCommit): void
  /** How many commits were lost so far. */
  lost(): number
  /** Reads of the table fail with a connection error until the returned function is called; writes stay possible. */
  failReadsOf(table: string): () => void
  /**
   * `statement` is committed on another connection once an attempt has been rolled back, right before the next BEGIN:
   * whatever a replay (or a repeated request) judges, it must judge on this state. Never runs without a rollback.
   */
  commitElsewhereBeforeReplay(statement: string): void
  close(): Promise<void>
}

interface Faults {
  lostCommit: { target: WriteTarget; how: LostCommit } | null
  unreadable: Set<string>
  elsewhere: string | null
  rolledBack: boolean
  lost: number
}

/** The statement another connection commits now: only after a rolled-back attempt, and once. */
function dueElsewhere(faults: Faults): string | null {
  const statement = faults.rolledBack ? faults.elsewhere : null
  if (statement !== null) faults.elsewhere = null
  faults.rolledBack = false
  return statement
}

export async function openFaultedDatabase(
  harness: ProviderDatabaseHarness,
): Promise<FaultedDatabase> {
  const faults: Faults = {
    lostCommit: null,
    unreadable: new Set(),
    elsewhere: null,
    rolledBack: false,
    lost: 0,
  }
  const opened =
    harness.applicationBinding.provider === 'sqlite'
      ? faultedSqlite(harness.applicationBinding, faults)
      : await faultedPostgresql(harness.applicationBinding, faults)
  return {
    ...opened,
    db: opened.binding.db,
    loseCommitOf(target, how) {
      faults.lostCommit = { target, how }
    },
    lost: () => faults.lost,
    failReadsOf(table) {
      faults.unreadable.add(table)
      return () => void faults.unreadable.delete(table)
    },
    commitElsewhereBeforeReplay(statement) {
      faults.elsewhere = statement
    },
  }
}

type Opened = Pick<FaultedDatabase, 'binding' | 'dispatched' | 'close'>

function faultedSqlite(
  binding: Extract<ProviderApplicationBinding, { provider: 'sqlite' }>,
  faults: Faults,
): Opened {
  const native = binding.db.$client
  // The fault sits below the recorder: a failed statement is recorded with its code.
  let losing: LostCommit | null = null
  const restore = interceptSqlite(native, (statement, execute) => {
    if (/^begin\b/i.test(flat(statement))) {
      losing = null
      const elsewhere = dueElsewhere(faults)
      if (elsewhere !== null) native.exec(elsewhere)
    }
    if (/^rollback\b/i.test(flat(statement))) faults.rolledBack = true
    for (const table of faults.unreadable)
      if (reads(statement, table)) throw sqliteError('SQLITE_IOERR')
    if (faults.lostCommit !== null && makesWrite(statement, faults.lostCommit.target)) {
      losing = faults.lostCommit.how
      faults.lostCommit = null
    }
    if (losing !== null && /^commit\b/i.test(flat(statement))) {
      const how = losing
      losing = null
      faults.lost += 1
      if (how === 'committed, acknowledgement lost') execute()
      // SQLite rolls the transaction back itself when COMMIT fails with an I/O error.
      else native.exec('ROLLBACK')
      throw sqliteError('SQLITE_IOERR')
    }
    return execute()
  })
  const recording = recordStatements(native)
  return {
    binding,
    dispatched: recording.dispatched,
    async close() {
      recording.stop()
      restore()
    },
  }
}

const unreadableRows = (): SqlRows => {
  const failed = Promise.reject(
    Object.assign(new Error('Connection closed'), { code: 'ERR_POSTGRES_CONNECTION_CLOSED' }),
  )
  failed.catch(() => {})
  return {
    then: (onFulfilled, onRejected) => failed.then(onFulfilled, onRejected),
    values: () => failed,
  } as SqlRows
}

const COMMIT = Buffer.from('COMMIT\0')

async function faultedPostgresql(
  binding: Extract<ProviderApplicationBinding, { provider: 'postgresql' }>,
  faults: Faults,
): Promise<Opened> {
  const direct = binding.runtime.providerPool()
  const [row] = await direct.unsafe('SELECT current_database() AS name')
  const url = new URL(process.env[binding.databaseConfig.urlEnv]!)
  url.pathname = `/${String(row!['name'])}`
  let armed: LostCommit | null = null
  // An armed COMMIT is cut before the server hears it, or delivered and its answer dropped.
  const proxy = await startPostgresqlProxy({ host: url.hostname, port: Number(url.port) }, () => {
    let answerLost = false
    return {
      toServer(chunk, cut) {
        if (armed === null || !chunk.includes(COMMIT)) return true
        answerLost = armed === 'committed, acknowledgement lost'
        armed = null
        if (answerLost) return true
        faults.lost += 1
        cut()
        return false
      },
      toClient(chunk, cut) {
        if (!answerLost) return true
        // The server's `CommandComplete` for COMMIT: the transaction is durable, the driver never learns it.
        if (chunk.includes(COMMIT)) {
          faults.lost += 1
          cut()
        }
        return false
      },
    }
  })
  const proxied = createPostgresqlDatabaseRuntime({
    config: binding.databaseConfig,
    generationId: binding.runtime.generationId,
    env: { [binding.databaseConfig.urlEnv]: proxy.through(url) },
  })
  const { runtime, recording } = recordPostgresqlStatements(faultedRuntime(proxied))
  function faultedRuntime(
    inner: InstrumentedPostgresqlDatabaseRuntime,
  ): InstrumentedPostgresqlDatabaseRuntime {
    const pool = inner.providerPool()
    const guard =
      (
        unsafe: (query: string, parameters?: readonly unknown[]) => SqlRows,
        inTransaction = false,
      ) =>
      (query: string, parameters?: readonly unknown[]): SqlRows => {
        for (const table of faults.unreadable) if (reads(query, table)) return unreadableRows()
        if (
          inTransaction &&
          faults.lostCommit !== null &&
          makesWrite(query, faults.lostCommit.target)
        ) {
          armed = faults.lostCommit.how
          faults.lostCommit = null
        }
        return unsafe(query, parameters)
      }
    const transaction = (
      connection: PostgresqlTransactionConnection,
    ): PostgresqlTransactionConnection => ({
      unsafe: guard(connection.unsafe.bind(connection), true),
      savepoint: (body) => connection.savepoint((nested) => body(transaction(nested))),
    })
    const reserved = (connection: PostgresqlReservedConnection): PostgresqlReservedConnection => ({
      unsafe: guard(connection.unsafe.bind(connection)),
      release: () => connection.release(),
      async begin(body) {
        const elsewhere = dueElsewhere(faults)
        if (elsewhere !== null) await direct.unsafe(elsewhere)
        try {
          return await connection.begin((inner) => body(transaction(inner)))
        } catch (error) {
          faults.rolledBack = true
          throw error
        }
      },
    })
    return {
      ...inner,
      providerPool: () => ({
        unsafe: guard(pool.unsafe.bind(pool)),
        reserve: async (options) => reserved(await pool.reserve(options)),
        close: pool.close.bind(pool),
      }),
    }
  }
  return {
    binding: {
      ...binding,
      runtime,
      db: createPostgresqlDatabaseClient(runtime, { liveSchema: persistenceSchemaBinding }),
    },
    dispatched: recording.dispatched,
    async close() {
      recording.stop()
      await proxied.close()
      await proxy.close()
    },
  }
}
