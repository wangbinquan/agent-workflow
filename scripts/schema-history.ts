// RFC-395: the live registry is the default; synthetic/frozen tooling can supply --registry.
import { readFileSync } from 'node:fs'
import { EPOCH2_META_TABLES } from '../packages/backend/src/modules/system-operations/composition/schema'
import { HISTORY_META_TABLES } from '../packages/backend/src/platform/persistence/schema/history/meta'
import { SQL } from 'bun'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { SchemaRegistry } from '../packages/backend/src/platform/persistence/schema/registry'
import {
  SchemaHistoryError,
  type SchemaEdge,
} from '../packages/backend/src/platform/persistence/schema/history/types'
import {
  runSchemaHistoryCommand,
  generatePostgresqlCatalogArtifacts,
  SCHEMA_HISTORY_USAGE,
} from '../packages/backend/src/platform/persistence/schema/history/artifacts'

import { compilePostgresqlHistoryCatalog } from '../packages/backend/src/platform/persistence/schema/history/catalog'
import { SUPPORTED_POSTGRESQL_MAJORS } from '../packages/backend/src/platform/persistence/postgresqlPreflight'
import type { PostgresqlPool } from '../packages/backend/src/platform/persistence/postgresqlRuntime'
import { appendSchemaHistoryBatch, planSchemaHistoryBatch } from './lib/schemaHistoryBatch'

/** RFC-745: what a written batch still needs. None of it is generated: the expected values are for a person to state. */
const AFTER_BATCH = `still to do for these versions:
  - PostgreSQL catalogs: --catalog --postgresql-url-env <variable>, once each against major ${SUPPORTED_POSTGRESQL_MAJORS.join(', ')}
  - prettier --write on the new *.contract.json files
  - one upgrade seed per version: packages/backend/tests/fixtures/release-upgrade/seeds/epoch2/<version>.json
  - per new table: its entry in packages/backend/tests/fixtures/release-upgrade/mapping-oracle.json and in packages/backend/src/bootstrap/targetSchemaRoster.json, and the table counts in packages/backend/tests/backup.test.ts and packages/backend/tests/rfc349-postgresql-provider-backup.test.ts
  - per new column, index or owner change: the recorded edges in packages/backend/tests/rfc401-epoch2-history-bridge.test.ts
  - per new column on a table whose sources in packages/backend/src/bootstrap/targetSchemaRoster.json name a table of epoch 1: its value in the rule that converts those rows (a row that lacks a column is refused); the same value as a projection of the table in packages/backend/tests/fixtures/release-upgrade/mapping-oracle.json, with its check in packages/backend/tests/helpers/releaseUpgrade/projections.ts (no test turns red without them); if the table is under targetColumns in packages/backend/tests/fixtures/rfc395-column-destinations.json, also its entry there
  - per new column or index on a table whose definition in packages/backend/src/bootstrap/targetSchemaRoster.json is "reused": make it "target", enter every column the table had before in packages/backend/src/bootstrap/targetColumnDestinations.json, correct the number of reused tables in packages/backend/tests/rfc395-v2-generic-copy.test.ts, and settle its disposition in packages/backend/tests/architecture/rfc395-v1-frozen-source.test.ts
  - per owner change: the table's owner in packages/backend/src/bootstrap/targetSchemaRoster.json and, if it has a row there, in design/RFC-395-database-target-schema-rebuild/table-mapping.md; if the roster marks its definition "reused", also its epoch-1 owner in ownerCorrections in packages/backend/tests/rfc395-r1-target-contract.test.ts
  - --check`

/** `--append-batch <slugPrefix> [--dry-run]`, or null for every other command. */
function parseBatch(
  args: readonly string[],
  edgePath: string | undefined,
): { readonly slugPrefix: string; readonly dryRun: boolean } | null {
  if (args[0] !== '--append-batch') return null
  const words = args.slice(1).filter((word) => word !== '--dry-run')
  const slugPrefix = words[0]
  if (
    slugPrefix === undefined ||
    words.length !== 1 ||
    slugPrefix.startsWith('--') ||
    edgePath !== undefined
  )
    throw new SchemaHistoryError('usage', SCHEMA_HISTORY_USAGE)
  return { slugPrefix, dryRun: args.includes('--dry-run') }
}

export async function schemaHistoryMain(argv: readonly string[]): Promise<void> {
  const args = [...argv]
  const option = (name: string): string | undefined => {
    const index = args.indexOf(name)
    if (index < 0) return undefined
    const value = args[index + 1]
    if (!value) throw new Error(`missing ${name} value`)
    args.splice(index, 2)
    return value
  }
  const registryPath = option('--registry')
  const exportName = option('--export') ?? (registryPath ? 'schemaRegistry' : 'persistenceSchema')
  const directory =
    option('--directory') ??
    resolve(import.meta.dir, '../packages/backend/db/schema-history/epoch2')
  const edgePath = option('--edge')
  const postgresqlUrlEnv = option('--postgresql-url-env')
  const batch = parseBatch(args, edgePath)
  const liveRegistryPath = resolve(
    import.meta.dir,
    '../packages/backend/src/bootstrap/persistenceSchema.ts',
  )
  const resolvedRegistryPath = registryPath ? resolve(registryPath) : liveRegistryPath
  const module = (await import(pathToFileURL(resolvedRegistryPath).href)) as Record<string, unknown>
  const registry = module[exportName] as SchemaRegistry | undefined
  if (!registry) throw new Error(`registry export missing: ${exportName}`)
  if (batch?.dryRun) {
    // The list is the whole output: no file is written and no PostgreSQL address is read.
    const { changes } = planSchemaHistoryBatch({
      directory,
      registry,
      slugPrefix: batch.slugPrefix,
    })
    console.info(JSON.stringify(changes, null, 2))
    return
  }
  const postgresqlUrl = postgresqlUrlEnv
    ? process.env[postgresqlUrlEnv]
    : (process.env.AW_TEST_POSTGRESQL_URL ?? process.env.RFC357_DATABASE_URL)
  if (postgresqlUrlEnv && !postgresqlUrl) throw new Error(`missing ${postgresqlUrlEnv}`)
  const metaTables =
    resolvedRegistryPath === liveRegistryPath ? EPOCH2_META_TABLES : HISTORY_META_TABLES
  const written = batch
    ? appendSchemaHistoryBatch({ directory, registry, slugPrefix: batch.slugPrefix })
    : runSchemaHistoryCommand(args[0] === '--catalog' ? ['--check'] : args, {
        registry,
        directory,
        metaTables,
        ...(edgePath
          ? { explicitEdge: JSON.parse(readFileSync(edgePath, 'utf8')) as SchemaEdge }
          : {}),
      })
  if (args[0] === '--catalog' && (args.length !== 1 || !postgresqlUrl))
    throw new Error('--catalog requires a PostgreSQL URL (--postgresql-url-env <name>)')
  // Before PostgreSQL is asked for anything: when that fails, these files are there all the same.
  if (written.length) console.info(written.join('\n'))
  if (batch) console.info(AFTER_BATCH)
  const catalogs: string[] = []
  if (postgresqlUrl) {
    const url = new URL(postgresqlUrl)
    const admin = new SQL(url.toString(), { max: 1 })
    const name = `schema_history_${crypto.randomUUID().replaceAll('-', '')}`
    let scratch: SQL | undefined
    let created = false
    try {
      await admin.unsafe(`CREATE DATABASE "${name}"`)
      created = true
      url.pathname = `/${name}`
      scratch = new SQL(url.toString(), { max: 1 })
      const reference = await (scratch as unknown as PostgresqlPool).reserve()
      try {
        catalogs.push(
          ...(await generatePostgresqlCatalogArtifacts({
            directory,
            check: args[0] === '--check',
            metaTables,
            compile: (plan) => compilePostgresqlHistoryCatalog(reference, plan, metaTables),
          })),
        )
      } finally {
        reference.release()
      }
    } finally {
      await scratch?.close()
      try {
        if (created) await admin.unsafe(`DROP DATABASE "${name}" WITH (FORCE)`)
      } finally {
        await admin.close()
      }
    }
  }
  if (catalogs.length) console.info(catalogs.join('\n'))
  else if (!written.length) console.info('schema-history: registry head and artifacts match')
}
if (import.meta.main) await schemaHistoryMain(process.argv.slice(2))
