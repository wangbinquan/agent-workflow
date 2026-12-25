// RFC-739: a PostgreSQL server that can say who it is and what lies in it, and nothing else. What the openers of a database
// switch promise is about pools — how many a use opens, which of them it closes, how often the source is asked who it is — and
// a real pool reports none of that. What the same openers do on a real server is in `rfc739-switch-postgresql`.
import type {
  PostgresqlPool,
  PostgresqlPoolOptions,
  PostgresqlReservedConnection,
  SqlRows,
} from '@/platform/persistence/postgresqlRuntime'

/** One database of the server, by the name in its address. */
export interface StubDatabase {
  /** `server_version_num`; 16.4 when a test does not care. */
  readonly version?: string
  /** The relations somebody put into it. */
  readonly content?: readonly string[]
  readonly bytes?: number
  /** Another session holds the lock of the operation. */
  readonly locked?: boolean
  readonly unreachable?: boolean
  /** Giving a connection back fails, as it does when the server ended it. */
  readonly releaseFails?: boolean
}

type Row = Readonly<Record<string, unknown>>

const rowsOf = (rows: readonly Row[]): SqlRows =>
  Object.assign(Promise.resolve(rows), {
    values: async () => rows.map((row) => Object.values(row)),
  })

/** What the openers ask, by the word the log uses for it. Everything they set or give back is answered in silence. */
const QUESTIONS: readonly {
  readonly name: string
  readonly asks: (sql: string) => boolean
  readonly answer: (name: string, database: StubDatabase) => readonly Row[]
}[] = [
  {
    name: 'identity',
    asks: (sql) => sql.startsWith('SELECT current_database() AS database_name'),
    answer: (name, database) => [
      {
        database_name: name,
        server_address: '192.0.2.1',
        server_port: 5432,
        server_version_num: versionOf(database),
        server_version: `PostgreSQL ${versionOf(database)}`,
      },
    ],
  },
  {
    name: 'properties',
    asks: (sql) => sql.includes('pg_encoding_to_char'),
    answer: (_name, database) => [
      {
        version: versionOf(database),
        encoding: 'UTF8',
        collation: 'C',
        has_c: true,
        can_create: true,
      },
    ],
  },
  {
    name: 'version',
    asks: (sql) => sql === "SELECT current_setting('server_version_num') AS version",
    answer: (_name, database) => [{ version: versionOf(database) }],
  },
  {
    name: 'content',
    asks: (sql) => sql.startsWith('SELECT nspname AS name FROM pg_namespace'),
    answer: (_name, database) => (database.content ?? []).map((name) => ({ name })),
  },
  {
    name: 'size',
    asks: (sql) => sql.startsWith('SELECT pg_database_size'),
    answer: (_name, database) => [{ bytes: String(database.bytes ?? 0) }],
  },
  {
    name: 'lock',
    asks: (sql) => sql.startsWith('SELECT pg_try_advisory_lock'),
    answer: (_name, database) => [{ acquired: database.locked !== true }],
  },
]
const SILENT = [
  'SELECT set_config(',
  'SET search_path TO ',
  'SELECT pg_advisory_unlock(',
  'BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY',
  'SET LOCAL search_path TO ',
  'ROLLBACK',
] as const
const versionOf = (database: StubDatabase): string => database.version ?? '160004'

export interface SwitchDatabaseServer {
  readonly poolFactory: (options: PostgresqlPoolOptions) => PostgresqlPool
  /** In order: `opened <database>`, `asked <database>: <question>`, `closed <database>`. */
  readonly log: string[]
  /** The settings of each opening, in the order of the log. */
  readonly opened: PostgresqlPoolOptions[]
  /** The databases with a pool nobody closed, once per pool. */
  openPools(): readonly string[]
  /** The databases with a connection nobody gave back, once per connection. */
  heldConnections(): readonly string[]
}

export function switchDatabaseServer(
  databases: Readonly<Record<string, StubDatabase>>,
): SwitchDatabaseServer {
  const log: string[] = []
  const opened: PostgresqlPoolOptions[] = []
  const pools: { readonly name: string; closed: boolean }[] = []
  const connections: { readonly name: string; released: boolean }[] = []
  const databaseOf = (name: string): StubDatabase => {
    const database = databases[name]
    if (!database) throw new Error(`the server of this test has no database ${name}`)
    return database
  }
  const answer = (name: string, sql: string): SqlRows => {
    if (SILENT.some((start) => sql.startsWith(start))) return rowsOf([])
    const question = QUESTIONS.find(({ asks }) => asks(sql))
    if (!question) throw new Error(`the server of this test cannot answer: ${sql}`)
    log.push(`asked ${name}: ${question.name}`)
    return rowsOf(question.answer(name, databaseOf(name)))
  }
  return {
    log,
    opened,
    openPools: () => pools.filter(({ closed }) => !closed).map(({ name }) => name),
    heldConnections: () => connections.filter(({ released }) => !released).map(({ name }) => name),
    poolFactory(options) {
      const name = new URL(options.url).pathname.slice(1)
      const database = databaseOf(name)
      // An opening is two pools, that of the questions and that of the conversion, which never idles. One line stands for both.
      const conversion = options.idleTimeout === 0
      const use = { name, closed: false }
      pools.push(use)
      if (!conversion) {
        log.push(`opened ${name}`)
        opened.push(options)
      }
      const requireOpen = () => {
        if (use.closed) throw new Error(`the pool of ${name} is closed`)
        if (database.unreachable) throw new Error(`connect ECONNREFUSED: ${name}`)
      }
      const pool: PostgresqlPool = {
        async reserve() {
          requireOpen()
          const held = { name, released: false }
          connections.push(held)
          const connection: PostgresqlReservedConnection = {
            begin: async () => {
              throw new Error('the openers of a switch begin no transaction')
            },
            unsafe: (sql) => answer(name, sql),
            release() {
              held.released = true
              if (database.releaseFails) throw new Error(`the connection to ${name} was ended`)
            },
          }
          return connection
        },
        unsafe(sql) {
          requireOpen()
          return answer(name, sql)
        },
        async close() {
          use.closed = true
          if (!conversion) log.push(`closed ${name}`)
        },
      }
      return pool
    },
  }
}
