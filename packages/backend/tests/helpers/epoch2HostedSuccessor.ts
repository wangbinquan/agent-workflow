import { postgresqlHistorySession } from '@/platform/persistence/postgresql/historySession'
import { createRestoreSuccessor } from './rfc395V3/successor'
// Build a real expand-only successor and its server-derived catalog for hosted admission tests.
import { SQL } from 'bun'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { persistenceHead } from '@/bootstrap/persistenceHead'
import { EPOCH2_META_TABLES } from '@/modules/system-operations/infrastructure/persistence/migrationMetaTables'
import { digestSchemaContract } from '@/platform/persistence/schema/canonical'
import {
  compilePostgresqlHistoryCatalog,
  verifyPostgresqlCatalogArtifact,
  type PostgresqlCatalogArtifact,
} from '@/platform/persistence/schema/history/catalog'
import { applyHistoryVersions } from '@/platform/persistence/schema/history/apply'
import { withOpSourceCatalogBuildLock } from '@/platform/persistence/migration/freeze/sourceManifest'
import type {
  PostgresqlDatabaseRuntime,
  PostgresqlPool,
} from '@/platform/persistence/postgresqlRuntime'
import { TEST_FIXTURE_CACHE_ENV } from './testFixtureCache'

const EPOCH2_META_DIGEST = digestSchemaContract(EPOCH2_META_TABLES)

function resolveJobLocalSuccessorCatalogFile(
  planDigest: string,
  postgresqlMajor: number,
): string | null {
  const root = process.env[TEST_FIXTURE_CACHE_ENV]?.trim()
  if (!root || !isAbsolute(root)) return null
  return join(
    root,
    'r2-history-catalogs',
    `successor-catalog-${planDigest.replace(/^sha256:/, '')}-${EPOCH2_META_DIGEST.replace(/^sha256:/, '')}-pg${postgresqlMajor}.json`,
  )
}

export async function appendHostedSuccessor(runtime: PostgresqlDatabaseRuntime, url: string) {
  const version = createRestoreSuccessor(
    persistenceHead(),
    'rfc370_successor_probe',
    'hosted-successor',
  )
  const compileFresh = async (): Promise<PostgresqlCatalogArtifact> => {
    const databaseName = `mc_catalog_${randomUUID().replaceAll('-', '')}`
    const admin = new SQL(url, { max: 1 })
    let reference: SQL | undefined
    try {
      await admin.unsafe(`CREATE DATABASE "${databaseName}"`)
      const referenceUrl = new URL(url)
      referenceUrl.pathname = `/${databaseName}`
      reference = new SQL(referenceUrl.toString(), { max: 1 })
      const connection = await (reference as unknown as PostgresqlPool).reserve()
      try {
        return await compilePostgresqlHistoryCatalog(
          connection,
          version.postgresql,
          EPOCH2_META_TABLES,
        )
      } finally {
        connection.release()
      }
    } finally {
      await reference?.close()
      await admin.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`)
      await admin.close()
    }
  }

  const versionRows = await runtime
    .providerPool()
    .unsafe("SELECT current_setting('server_version_num') AS version")
  const serverVersion = Number(versionRows[0]?.version)
  const postgresqlMajor = Number.isSafeInteger(serverVersion)
    ? Math.floor(serverVersion / 10_000)
    : 0
  const cacheFile =
    postgresqlMajor > 0
      ? resolveJobLocalSuccessorCatalogFile(version.postgresql.digest, postgresqlMajor)
      : null

  let postgresqlCatalog: PostgresqlCatalogArtifact
  if (!cacheFile) {
    postgresqlCatalog = await compileFresh()
  } else {
    const tryRead = (): PostgresqlCatalogArtifact | null => {
      try {
        const parsed = JSON.parse(
          readFileSync(cacheFile, 'utf8'),
        ) as PostgresqlCatalogArtifact | null
        if (!parsed) return null
        verifyPostgresqlCatalogArtifact(
          parsed,
          version.postgresql,
          EPOCH2_META_TABLES,
          postgresqlMajor,
        )
        return parsed
      } catch {
        return null
      }
    }
    postgresqlCatalog = await withOpSourceCatalogBuildLock(cacheFile, tryRead, async () => {
      const compiled = await compileFresh()
      const tmpPath = `${cacheFile}.${process.pid}.${randomUUID()}.tmp`
      try {
        mkdirSync(dirname(cacheFile), { recursive: true })
        writeFileSync(tmpPath, JSON.stringify(compiled), 'utf8')
        renameSync(tmpPath, cacheFile)
      } catch {
        // best-effort write
      } finally {
        try {
          rmSync(tmpPath, { force: true })
        } catch {
          // ignore
        }
      }
      return compiled
    })
  }

  const complete = { ...version, postgresqlCatalog }
  await applyHistoryVersions(postgresqlHistorySession(runtime.providerPool()), {
    versions: [complete],
    metaTables: EPOCH2_META_TABLES,
  })
  await runtime
    .providerPool()
    .unsafe(
      "UPDATE agent_workflow_meta.generations SET contract_digest=$1,plan_digest=$2 WHERE state='active'",
      [complete.contract.contract.digest, complete.postgresql.digest],
    )
  return complete
}
