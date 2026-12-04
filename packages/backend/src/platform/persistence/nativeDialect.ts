import { environmentPostgresqlProfileRef, isPostgresqlProfileRef } from './postgresqlProfileRef'
import { quoteSchemaIdentifier as quote } from './schema/expressions'
import type { DatabaseProvider } from './databaseProviders'

/** Native SQL and storage capabilities shared by live persistence and offline conversion. */
interface PersistenceDialect {
  /** RFC-398 design §3.6: profile syntax is supplied by the persistence dialect. */
  isProfileRef(value: string, hostedRole?: 'source' | 'target'): boolean
  environmentProfileRef(name: string, databaseName?: string): string
  readonly sourceLocationKind: 'sqlite-file' | 'postgresql-database'
  readonly targetLocationKind: 'sqlite-file' | 'postgresql-target'
  readonly switchBackupKind: 'sqlite-vacuum' | 'postgresql-logical'
  readonly externalArchive: boolean
  readonly requiresScratchProfile: boolean
  readonly deferredForeignKeys: boolean
  readonly rowLock: string
  readonly readOnly: string
  readonly endReadOnly: readonly string[]
  readonly enforceForeignKeys: readonly string[]
  readonly suspendForeignKeys: readonly string[]
  readonly integrityCheck: { readonly sql: string; readonly result: string } | null
  readonly identityStorage: 'sequence-table' | 'native-sequence'
  /**
   * RFC-637 §3.2: how the engine orders a text key that a query sorts without naming a collation,
   * as a receipt export records it. Fixed for an engine that always compares bytes; otherwise a
   * query on the database that returns one row with a `collation` column.
   */
  readonly keyOrder: { readonly fixed: string } | { readonly query: string }
  tableName(table: string): string
  bigInteger(value: string | number | bigint): string | bigint
  real(value: number): string | number
  parameter(index: number, codec?: string): string
  boolean(value: boolean): number | boolean
  integer(value: number | bigint): number | bigint | string
  target(
    generationId: string,
    profileRef: string,
  ):
    | { readonly kind: 'sqlite-file'; readonly relativePath: string }
    | { readonly kind: 'postgresql-target'; readonly profileRef: string }
}
const dialects: Readonly<Record<DatabaseProvider, PersistenceDialect>> = {
  sqlite: {
    isProfileRef: () => false,
    environmentProfileRef: () => {
      throw new Error('sqlite-profile-reference-unsupported')
    },
    tableName: quote,
    bigInteger: (value) => BigInt(value),
    real: (value) => value,
    suspendForeignKeys: ['PRAGMA foreign_keys = OFF'],
    integrityCheck: { sql: 'PRAGMA integrity_check', result: 'integrity_check' },
    identityStorage: 'sequence-table',
    keyOrder: { fixed: 'binary' },
    sourceLocationKind: 'sqlite-file',
    targetLocationKind: 'sqlite-file',
    switchBackupKind: 'sqlite-vacuum',
    externalArchive: false,
    requiresScratchProfile: false,
    deferredForeignKeys: false,
    rowLock: '',
    readOnly: 'PRAGMA query_only = ON',
    endReadOnly: ['PRAGMA query_only = OFF'],
    enforceForeignKeys: ['PRAGMA foreign_keys = ON', 'PRAGMA foreign_keys'],
    parameter: () => '?',
    boolean: (value) => (value ? 1 : 0),
    integer: (value) => value,
    target: (generationId) => ({
      kind: 'sqlite-file',
      relativePath: `databases/${generationId}/db.sqlite`,
    }),
  },
  postgresql: {
    isProfileRef: isPostgresqlProfileRef,
    environmentProfileRef: environmentPostgresqlProfileRef,
    tableName: (table) => `${quote('agent_workflow')}.${quote(table)}`,
    bigInteger: (value) => String(value),
    real: (value) => (Object.is(value, -0) ? '-0' : value),
    suspendForeignKeys: [],
    integrityCheck: null,
    identityStorage: 'native-sequence',
    // The locale columns differ by major version (`datlocale` from 17, `daticulocale` before), so
    // they are read from the row as JSON rather than named.
    keyOrder: {
      query:
        "SELECT CASE to_jsonb(d) ->> 'datlocprovider' WHEN 'c' THEN 'libc:' || datcollate WHEN 'i' THEN 'icu:' || coalesce(to_jsonb(d) ->> 'datlocale', to_jsonb(d) ->> 'daticulocale') WHEN 'b' THEN 'builtin:' || coalesce(to_jsonb(d) ->> 'datlocale', datcollate) ELSE coalesce(to_jsonb(d) ->> 'datlocprovider', 'unknown') || ':' || datcollate END AS collation FROM pg_database d WHERE datname = current_database()",
    },
    sourceLocationKind: 'postgresql-database',
    targetLocationKind: 'postgresql-target',
    switchBackupKind: 'postgresql-logical',
    externalArchive: true,
    requiresScratchProfile: true,
    deferredForeignKeys: true,
    rowLock: ' FOR UPDATE',
    readOnly: 'SET TRANSACTION READ ONLY',
    endReadOnly: [],
    enforceForeignKeys: [],
    // Bind JSON text as text, then parse it: a bare `$n::jsonb` makes Bun encode the string as a JSON string scalar.
    parameter: (index, codec) => `$${index}${codec === 'jsonDoc' ? '::text::jsonb' : ''}`,
    boolean: (value) => value,
    integer: (value) => (typeof value === 'bigint' ? String(value) : value),
    target: (_generationId, profileRef) => ({ kind: 'postgresql-target', profileRef }),
  },
}
export function persistenceDialect(provider: DatabaseProvider): PersistenceDialect {
  return dialects[provider]
}
