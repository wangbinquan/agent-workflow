#!/usr/bin/env bun
// Frozen epoch-1 artifact maintenance only; live schema changes use scripts/schema-history.ts.

import { readMigrationFiles } from 'drizzle-orm/migrator'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { format, resolveConfig } from 'prettier'
import { buildPostgresqlSchemaPlan } from '../postgresqlSchema'
import { canonicalSchemaJson, type LogicalSchemaContract } from '../schemaContract'
import { buildFrozenEpoch1LogicalSchemaContract } from '../../epoch1/contract'
import {
  POSTGRESQL_MIGRATION_ROOT_FILE,
  readPostgresqlMigrationHistoryPrefix,
} from '../postgresqlMigrationHistory'
import {
  assertPostgresqlMigrationHead,
  createPostgresqlAdditiveUpgrade,
  createPostgresqlColumnUpgrade,
  createPostgresqlCodecUpgrade,
  logicalCodecReplacements,
  logicalColumnAdditions,
  createPostgresqlRetirementUpgrade,
  createPostgresqlCheckUpgrade,
  createPostgresqlIndexPredicateUpgrade,
  logicalIndexPredicateReplacements,
  createPostgresqlIndexUpgrade,
  createPostgresqlOwnershipUpgrade,
  logicalOwnerReplacements,
  createPostgresqlSourceRevisionUpgrade,
  logicalSourceRevisionReplacement,
  createPostgresqlMigrationRoot,
  logicalCheckReplacements,
  postgresqlMigrationDigest,
  postgresqlSqliteMigrationIdentity,
  renderPostgresqlUpgradeSql,
  type PostgresqlMigrationHistory,
} from '../postgresqlMigrationSequence'

type ExpectedMigration = PostgresqlMigrationHistory['head']['sqliteMigrations'][number]

/** The frozen SQLite chain in SQL-file order, cross-checked with its journal. */
function readExpectedMigrationChain(migrationsFolder: string): ExpectedMigration[] {
  const migrations = readMigrationFiles({ migrationsFolder })
  const journal = JSON.parse(
    readFileSync(resolve(migrationsFolder, 'meta', '_journal.json'), 'utf8'),
  ) as { entries: { idx: number; when: number; tag: string }[] }
  if (!Array.isArray(journal.entries) || journal.entries.length !== migrations.length)
    throw new Error('migration journal does not match the migration file chain')
  return migrations.map(({ folderMillis, hash }, index) => {
    const entry = journal.entries[index]
    if (entry === undefined || entry.idx !== index || entry.when !== folderMillis || !entry.tag)
      throw new Error(`migration journal entry ${index} does not match its SQL file`)
    return { index, folderMillis, hash, tag: entry.tag }
  })
}

async function writeImmutable(path: string, bytes: string): Promise<boolean> {
  await mkdir(dirname(path), { recursive: true })
  try {
    await writeFile(path, bytes, { flag: 'wx' })
    return true
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'EEXIST') throw error
    if ((await readFile(path, 'utf8')) !== bytes)
      throw new Error(`immutable PostgreSQL migration artifact differs: ${path}`)
    return false
  }
}

async function artifactJson(path: string, value: unknown): Promise<string> {
  const configurationPath = resolve(
    import.meta.dir,
    '../../../../../..',
    'db',
    'postgresql-migrations',
    'meta',
    'artifact.json',
  )
  return await format(canonicalSchemaJson(value), {
    ...(await resolveConfig(configurationPath)),
    filepath: path,
  })
}

function assertSqliteMigrationHead(
  history: PostgresqlMigrationHistory,
  sqliteMigrations: readonly Readonly<ExpectedMigration>[],
): void {
  if (
    canonicalSchemaJson(history.head.sqliteMigrations) !== canonicalSchemaJson(sqliteMigrations)
  ) {
    throw new Error(
      'PostgreSQL history head differs from the complete current SQLite migration prefix',
    )
  }
}

/** No baseline rewrite. SQL is created first; the immutable journal commits its append. */
export async function generatePostgresqlMigrationHistory(
  input: {
    readonly migrationsFolder?: string
    readonly sqliteMigrations?: readonly Readonly<ExpectedMigration>[]
    readonly contract?: LogicalSchemaContract
    readonly appendId?: string
  } = {},
): Promise<{ readonly created: readonly string[]; readonly planDigest: string }> {
  const folder =
    input.migrationsFolder ??
    resolve(import.meta.dir, '../../../../../..', 'db', 'postgresql-migrations')
  const contract = input.contract ?? buildFrozenEpoch1LogicalSchemaContract()
  const plan = buildPostgresqlSchemaPlan(contract)
  const sqliteMigrations =
    input.sqliteMigrations ??
    readExpectedMigrationChain(resolve(import.meta.dir, '../../../../../..', 'db', 'migrations'))
  const target = {
    contract,
    plan,
    sqliteMigrations,
    sqliteMigration: postgresqlSqliteMigrationIdentity(sqliteMigrations),
  }
  const created: string[] = []
  const rootFile = resolve(folder, 'meta', POSTGRESQL_MIGRATION_ROOT_FILE)
  if (!existsSync(rootFile)) {
    const root = createPostgresqlMigrationRoot({
      contract,
      plan,
      sqliteMigrations,
      baselineSql: await readFile(resolve(folder, '0000_rfc349_baseline.sql'), 'utf8'),
      legacyJournal: await readFile(resolve(folder, 'meta', '_journal.json'), 'utf8'),
    })
    if (await writeImmutable(rootFile, await artifactJson(rootFile, root))) created.push(rootFile)
  }
  if (input.appendId !== undefined && !/^\d{4,}_[a-z0-9_]+$/u.test(input.appendId))
    throw new Error('append ID must have an ordered numeric prefix and lowercase description')
  const history = await readPostgresqlMigrationHistoryPrefix({
    migrationsFolder: folder,
    pendingSqlFile: input.appendId === undefined ? undefined : `${input.appendId}.sql`,
  })
  if (input.appendId === undefined) {
    assertPostgresqlMigrationHead(history, contract, plan)
    assertSqliteMigrationHead(history, sqliteMigrations)
    return { created, planDigest: plan.digest }
  }
  const existingAt = history.steps.findIndex((step) => step.id === input.appendId)
  const at = existingAt < 0 ? history.steps.length : existingAt
  const upgrade = {
    from: history.versions[at]!,
    to: target,
    id: input.appendId,
    sequence: at + 1,
    previousEntryDigest:
      at === 0 ? postgresqlMigrationDigest(history.root) : history.steps[at - 1]!.digest,
  }
  const oldTables = new Set(upgrade.from.contract.tables.map((table) => table.id))
  const addsTables = target.contract.tables.some((table) => !oldTables.has(table.id))
  // RFC-366: a value-domain widening (a named CHECK's expression changes) is the
  // one non-expand-only edge the sequence admits, and it has to be detected here
  // because the other two creators reject it outright — an `index-only upgrade
  // changed a row` with no hint that a third kind exists.
  const replacesSourceRevision =
    logicalSourceRevisionReplacement(upgrade.from.contract, target.contract) !== undefined
  const replacesChecks = replacesSourceRevision
    ? false
    : logicalCheckReplacements(upgrade.from.contract, target.contract).length > 0
  const retiresTables = upgrade.from.contract.tables.some(
    (t) => !target.contract.tables.some((next) => next.id === t.id),
  )
  const replacesOwners = logicalOwnerReplacements(upgrade.from.contract, target.contract).length > 0
  const replacesIndexPredicates =
    logicalIndexPredicateReplacements(upgrade.from.contract, target.contract).length > 0
  const addsColumns = logicalColumnAdditions(upgrade.from.contract, target.contract).length > 0
  const replacesCodecs = logicalCodecReplacements(upgrade.from.contract, target.contract).length > 0
  const step = replacesCodecs
    ? createPostgresqlCodecUpgrade(upgrade)
    : addsColumns
      ? createPostgresqlColumnUpgrade(upgrade)
      : replacesIndexPredicates
        ? createPostgresqlIndexPredicateUpgrade({ ...upgrade })
        : replacesOwners
          ? createPostgresqlOwnershipUpgrade({ ...upgrade })
          : replacesSourceRevision
            ? createPostgresqlSourceRevisionUpgrade({ ...upgrade })
            : retiresTables
              ? createPostgresqlRetirementUpgrade({ ...upgrade })
              : replacesChecks
                ? createPostgresqlCheckUpgrade({ ...upgrade })
                : addsTables
                  ? createPostgresqlAdditiveUpgrade({ ...upgrade })
                  : createPostgresqlIndexUpgrade({ ...upgrade })
  const sqlFile = resolve(folder, step.sqlFile)
  const journalFile = resolve(folder, 'meta', `${step.id}.upgrade.json`)
  if (await writeImmutable(sqlFile, renderPostgresqlUpgradeSql(step))) created.push(sqlFile)
  if (await writeImmutable(journalFile, await artifactJson(journalFile, step)))
    created.push(journalFile)
  const appended = await readPostgresqlMigrationHistoryPrefix({ migrationsFolder: folder })
  assertPostgresqlMigrationHead(appended, contract, plan)
  assertSqliteMigrationHead(appended, sqliteMigrations)
  return { created, planDigest: plan.digest }
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  if (args.length !== 0 && (args.length !== 2 || args[0] !== '--append' || args[1] === undefined))
    throw new Error('usage: bun run db:epoch1-postgresql-schema [--append 0001_description]')
  const result = await generatePostgresqlMigrationHistory({ appendId: args[1] })
  console.log(
    `PostgreSQL history verified (${result.created.length} new immutable files, ${result.planDigest})`,
  )
}
