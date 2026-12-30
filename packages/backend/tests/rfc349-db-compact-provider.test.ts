import { writeGenerationPointerV2 } from '@/platform/persistence/generationPointerV2'
import { persistenceHead } from '@/bootstrap/persistenceHead'
// RFC-349 T6 — `db compact` must dispatch by the verified live provider.
// A retained pre-cutover db.sqlite is recovery material after PostgreSQL
// activation; the CLI must not open, validate or rewrite it as live state.
// RFC-749: whether this release takes the installation is asked first, which may have to look into a PostgreSQL database, so the
// command answers later than it did.

import { afterEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compactDatabase } from '@/bootstrap/databaseCompaction'
import { dbCompactCommand } from '@/cli/dbCompact'
import { applyConfigPatch, loadConfig } from '@/platform/configuration/fileConfiguration'
import { digestDatabaseArtifact } from '@/platform/persistence/generationStore'
import { digestSchemaContract } from '@/platform/persistence/schema/canonical'
import { getLogicalSchemaContract, persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import {
  currentSqlitePath,
  prepareEpoch2DatabaseProviderRuntime,
} from '@/platform/persistence/databaseProviderRuntime'
import { compactInstalledDatabase } from '@/platform/persistence/offlineCompaction'
import { useScopedEnv } from './helpers/scopedEnv'
const scopedEnv = useScopedEnv()

const roots: string[] = []
const savedHome = process.env.AGENT_WORKFLOW_HOME

afterEach(() => {
  if (savedHome === undefined) scopedEnv.unset('AGENT_WORKFLOW_HOME')
  else scopedEnv.set('AGENT_WORKFLOW_HOME', savedHome)
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('RFC-349 db compact provider dispatch', () => {
  test('reports a missing SQLite database without materializing default config', async () => {
    const appHome = mkdtempSync(join(tmpdir(), 'rfc349-db-compact-no-database-'))
    roots.push(appHome)
    scopedEnv.set('AGENT_WORKFLOW_HOME', appHome)

    expect(await dbCompactCommand(compactDatabase)).toEqual({
      status: 'no-db',
      output: `no database at ${join(appHome, 'db.sqlite')}\n`,
    })
    expect(readdirSync(appHome)).toEqual([])
  })

  // RFC-734: the decision moved from the handler to platform/persistence/offlineCompaction.ts.
  test('without a database the configuration is not even read', () => {
    const appHome = mkdtempSync(join(tmpdir(), 'rfc349-db-compact-unread-config-'))
    roots.push(appHome)
    expect(
      compactInstalledDatabase({
        config: () => {
          throw new Error('the configuration was read')
        },
        sqlitePath: join(appHome, 'db.sqlite'),
        generationPointerPath: join(appHome, 'database-generation.json'),
        operationsRoot: join(appHome, 'database-migrations'),
        contract: getLogicalSchemaContract(),
      }),
    ).toEqual({ kind: 'no-database', path: join(appHome, 'db.sqlite') })
  })

  test('a published generation whose file is gone is named by its own path, and nothing is created', async () => {
    const appHome = mkdtempSync(join(tmpdir(), 'rfc349-db-compact-lost-file-'))
    roots.push(appHome)
    scopedEnv.set('AGENT_WORKFLOW_HOME', appHome)
    const installed = await prepareEpoch2DatabaseProviderRuntime({
      liveSchema: persistenceSchemaBinding,
      config: { provider: 'sqlite' },
      contract: getLogicalSchemaContract(),
      sqlitePath: join(appHome, 'db.sqlite'),
      generationPointerPath: join(appHome, 'database-generation.json'),
      operationsRoot: join(appHome, 'database-migrations'),
      sqliteOptions: {},
    })
    await installed.runtime.close()
    const live = currentSqlitePath(
      join(appHome, 'database-generation.json'),
      join(appHome, 'db.sqlite'),
    )
    expect(live).not.toBe(join(appHome, 'db.sqlite'))
    rmSync(live)

    expect(await dbCompactCommand(compactDatabase)).toEqual({
      status: 'no-db',
      output: `no database at ${live}\n`,
    })
    expect(existsSync(live)).toBe(false)
  })

  test('an unreadable configuration stops the command with its own message', async () => {
    const appHome = mkdtempSync(join(tmpdir(), 'rfc349-db-compact-broken-config-'))
    roots.push(appHome)
    scopedEnv.set('AGENT_WORKFLOW_HOME', appHome)
    const installed = await prepareEpoch2DatabaseProviderRuntime({
      liveSchema: persistenceSchemaBinding,
      config: { provider: 'sqlite' },
      contract: getLogicalSchemaContract(),
      sqlitePath: join(appHome, 'db.sqlite'),
      generationPointerPath: join(appHome, 'database-generation.json'),
      operationsRoot: join(appHome, 'database-migrations'),
      sqliteOptions: {},
    })
    await installed.runtime.close()
    expect((await dbCompactCommand(compactDatabase)).status).toBe('ok')
    writeFileSync(join(appHome, 'config.json'), '{ broken')
    await expect(dbCompactCommand(compactDatabase)).rejects.toThrow(
      `config: failed to parse ${join(appHome, 'config.json')}`,
    )
  })

  test('leaves the retained SQLite file untouched when PostgreSQL is live', async () => {
    const appHome = mkdtempSync(join(tmpdir(), 'rfc349-db-compact-provider-'))
    roots.push(appHome)
    scopedEnv.set('AGENT_WORKFLOW_HOME', appHome)

    const configPath = join(appHome, 'config.json')
    loadConfig(configPath)
    applyConfigPatch(configPath, {
      database: {
        provider: 'postgresql',
        urlEnv: 'RFC349_COMPACT_DATABASE_URL',
        poolMax: 8,
        connectTimeoutMs: 5_000,
        statementTimeoutMs: 30_000,
        idleTimeoutMs: 30_000,
      },
    })

    const operationId = 'dbm_compact_provider_01'
    const operationsRoot = join(appHome, 'database-migrations')
    const operationRoot = join(operationsRoot, operationId)
    mkdirSync(operationRoot, { recursive: true })
    const move = { operationId, phase: 'finalized', rolledBackAt: null }
    const manifest = `${JSON.stringify({ payload: move, digest: digestSchemaContract(move) })}\n`
    writeFileSync(join(operationRoot, 'manifest.json'), manifest)
    writeGenerationPointerV2({
      pointerPath: join(appHome, 'database-generation.json'),
      payload: {
        version: 2,
        schemaEpoch: 2,
        role: 'installed',
        previous: null,
        database: { kind: 'postgresql-target', profileRef: 'env:RFC349_COMPACT_DATABASE_URL' },
        generationId: 'dbg_pg_compact_provider_01',
        provider: 'postgresql',
        operationId,
        contractDigest: persistenceHead().contract.contract.digest,
        planDigest: persistenceHead().postgresql.digest,
        manifestDigest: digestDatabaseArtifact(manifest),
        activatedAt: 1,
      },
    })

    const retainedSqlite = join(appHome, 'db.sqlite')
    const retainedBytes = 'not even a SQLite database; compact must not open it\n'
    writeFileSync(retainedSqlite, retainedBytes)

    const result = await dbCompactCommand(compactDatabase)

    expect(result).toEqual({
      status: 'ok',
      output:
        'live database is PostgreSQL generation dbg_pg_compact_provider_01; ' +
        '`db compact` is SQLite-only. PostgreSQL storage reclamation is owned by autovacuum/operator policy.\n',
    })
    expect(readFileSync(retainedSqlite, 'utf8')).toBe(retainedBytes)
  })
})
