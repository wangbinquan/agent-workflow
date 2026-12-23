// RFC-359 T19h — the immutable root, generated edges and completed receipts
// describe one exact history. These are pure artifact/sequence tests; actual
// PostgreSQL DDL, transaction rollback and boot resumption have separate coverage.

import { buildFrozenEpoch1LogicalSchemaContract as buildLogicalSchemaContract } from '@/platform/persistence/migration/epoch1/contract'
import { afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { ensureMinDefaultTimeout } from './helpers/minDefaultTimeout'
import { createHash } from 'node:crypto'
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, posix, relative, resolve } from 'node:path'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { generatePostgresqlMigrationHistory } from '../src/platform/persistence/migration/legacy/scripts/rfc349-postgresql-schema'
import { extractFilesTo } from '@/platform/embedded/embeddedFiles'
import {
  loadPostgresqlMigrationHistory,
  POSTGRESQL_MIGRATION_ROOT_FILE,
  readPostgresqlMigrationHistoryPrefix,
} from '@/platform/persistence/migration/legacy/postgresqlMigrationHistory'
import {
  assertPostgresqlMigrationHead,
  createPostgresqlIndexUpgrade,
  createPostgresqlAdditiveUpgrade,
  createPostgresqlCheckUpgrade,
  createPostgresqlColumnUpgrade,
  createPostgresqlCodecUpgrade,
  planPostgresqlUpgrade,
  postgresqlMigrationDigest,
  postgresqlMigrationSqlDigest,
  postgresqlSchemaIdentity,
  postgresqlSqliteMigrationIdentity,
  postgresqlUpgradeReceipt,
  renderPostgresqlUpgradeSql,
  replayPostgresqlMigrationHistory,
  resolvePostgresqlHistoricalContract,
  resolvePostgresqlIndexOnlyRowBridge,
  resolvePostgresqlAdditiveRowBridge,
  type PostgresqlIndexUpgrade,
  type PostgresqlMigrationHistory,
  type PostgresqlMigrationVersion,
} from '@/platform/persistence/migration/legacy/postgresqlMigrationSequence'
import { buildPostgresqlSchemaPlan } from '@/platform/persistence/migration/legacy/postgresqlSchema'
import { digestSchemaContract } from '@/platform/persistence/schemaContract'
import type { LogicalIndexContract } from '@/platform/persistence/schema/contractTypes'

// 这一整个文件的成本**随已提交历史长度增长**：每条用例都要读/复制整份 committed
// PostgreSQL 迁移目录、重导出 schema 合同、并逐条重放校验（load() 单次就要 ~300ms，
// pgSteps=4 / sqliteMigrations=228 时本机实测）。bun 的隐式 5s 默认预算从来就不够富余，
// 而这里没有任何一条用例是在等外部资源——慢只意味着 runner 忙。
//
// 2026-09-21 实撞（RFC-366 追加第 4 条 PG 迁移 + 第 228 条 SQLite 迁移后）：macOS
// shard 5/6 上 `generates immutable artifacts` 5305ms 撞上 5000ms 默认预算而红。对照
// 同一 shard 的前一次绿跑（CI run 35560201522 vs 35567797069）可知这不是算法回归——
// **同文件里几乎每条用例都同步慢了 1.2~2.4 倍**，其中 `replays multiple edges` 反而由
// 139.87ms 快到 35.99ms，是 runner 负载的签名；那一跑有 10 个 shard 在同时失败重试。
// 真正的问题是这条用例在好日子也只用掉 5s 里的 2.4s，**余量从来不够**，而余量还会被
// 下一条迁移继续吃掉。
//
// 因此给整份文件一个显式的宽预算（而不是给撞红的那一条单独放宽）：断言一条没动、
// 全部照跑，只是不再拿「runner 那天忙不忙」当判据。下次再有人追加迁移，不会换一条
// 用例重新撞线。
ensureMinDefaultTimeout(60_000)

const committedFolder = resolve(import.meta.dir, '..', 'db', 'postgresql-migrations')
const roots: string[] = []
let committed: PostgresqlMigrationHistory
let next: PostgresqlMigrationVersion
let second: PostgresqlIndexUpgrade
let extended: PostgresqlMigrationHistory

function temporaryHistory(): string {
  const folder = mkdtempSync(join(tmpdir(), 'rfc359-schema-history-'))
  roots.push(folder)
  cpSync(committedFolder, folder, { recursive: true })
  return folder
}

function addIndex(from: PostgresqlMigrationVersion, name: string): PostgresqlMigrationVersion {
  const index: LogicalIndexContract = {
    name,
    unique: false,
    columns: ['status', 'id'],
    where: null,
  }
  const { digest: _digest, ...body } = from.contract
  const payload = {
    ...body,
    tables: body.tables.map((table) =>
      table.id === 'tasks' ? { ...table, indexes: [...table.indexes, index] } : table,
    ),
  }
  const contract = { ...payload, digest: digestSchemaContract(payload) }
  const sqliteMigrations = [
    ...from.sqliteMigrations,
    {
      index: from.sqliteMigrations.length,
      folderMillis: from.sqliteMigration.last.folderMillis + 1,
      hash: createHash('sha256')
        .update(`CREATE INDEX "${name}" ON tasks(status, id);\n`)
        .digest('hex'),
      tag: `fixture_${name}`,
    },
  ]
  return {
    contract,
    plan: buildPostgresqlSchemaPlan(contract),
    sqliteMigrations,
    sqliteMigration: postgresqlSqliteMigrationIdentity(sqliteMigrations),
  }
}

function rehash(step: PostgresqlIndexUpgrade): PostgresqlIndexUpgrade {
  const { digest: _digest, ...payload } = step
  return { ...payload, digest: postgresqlMigrationDigest(payload) }
}

beforeAll(async () => {
  committed = await loadPostgresqlMigrationHistory({ headContract: buildLogicalSchemaContract() })
  next = addIndex(committed.head, 'idx_rfc359_history_fixture')
  const sequence = committed.steps.length + 1
  second = createPostgresqlIndexUpgrade({
    from: committed.head,
    to: next,
    sequence,
    id: `${String(sequence).padStart(4, '0')}_rfc359_history_fixture`,
    previousEntryDigest:
      committed.steps.at(-1)?.digest ?? postgresqlMigrationDigest(committed.root),
  })
  extended = replayPostgresqlMigrationHistory(committed.root, [...committed.steps, second])
})

afterEach(() => {
  for (const folder of roots.splice(0)) rmSync(folder, { recursive: true, force: true })
})

describe('RFC-359 T19h exact immutable PostgreSQL history', () => {
  test('keeps the published baseline bytes and complete original contract', () => {
    expect(
      postgresqlMigrationSqlDigest(
        readFileSync(join(committedFolder, '0000_rfc349_baseline.sql'), 'utf8'),
      ),
    ).toBe('sha256:b7aa48630c67c846b448ad5df315351f5609e0ce08e37b478a8130e362a4f39b')
    expect(
      postgresqlMigrationSqlDigest(
        readFileSync(join(committedFolder, 'meta', '_journal.json'), 'utf8'),
      ),
    ).toBe('sha256:ac39e8c9b1f37c8f94d95d2bfc9bb085792f0d0b8e2fe7a62b2505a653bd7821')
    expect(committed.root.contract.digest).toBe(
      'sha256:9aabfa484e39f2fa45bfbd7e67a0cffe0b92ead58ebdfa69e14855ec80036b4e',
    )
    expect(committed.root.plan.digest).toBe(
      'sha256:35a4a5ce169d9988a9487cd2dd4c71cd45fb7b5ac3aaa618ca31e87e88dbebd4',
    )
    expect(resolvePostgresqlHistoricalContract(committed, committed.root.contract.digest)).toEqual(
      committed.root.contract,
    )
    expect(committed.root.sqliteMigration).toEqual(
      postgresqlSqliteMigrationIdentity(committed.root.sqliteMigrations),
    )
    expect(committed.root.sqliteMigration.count).toBe(224)
    expect(committed.root.sqliteMigration.last.tag).toBe('0224_rfc359_node_run_lineage_explicit')
  })

  test('replays multiple edges to the complete current projection and exact SQLite prefix', () => {
    expect(extended.head).toEqual(next)
    expect(() => assertPostgresqlMigrationHead(extended, next.contract, next.plan)).not.toThrow()
    expect<typeof committed.root.sqliteMigrations>(
      extended.head.sqliteMigrations.slice(0, committed.root.sqliteMigrations.length),
    ).toEqual(committed.root.sqliteMigrations)
    expect(second.sqliteMigration.to).toEqual(next.sqliteMigration)
    expect(second.executableStatements.at(-1)?.logicalId).toBe('advance-contract-row')
    expect(second.executableStatements.at(-1)?.sql).toContain(
      `WHERE singleton = TRUE AND contract_digest = '${committed.head.contract.digest}' RETURNING contract_digest`,
    )
    expect(second.executableStatements.filter((statement) => statement.kind === 'table')).toEqual(
      [],
    )
  })

  test('combined V3, V8 and V9 edges reach the same whole plan as the full ordered chain', () => {
    // RFC-374: V3 keeps its CHECK contract; appended columns use a subsequent V8 edge.
    // Combining each supported segment must still reach the complete current plan.
    const columnIndex = committed.steps.findIndex((step) => step.version === 8)
    const beforeColumns = committed.versions[columnIndex]!
    const combined = createPostgresqlCheckUpgrade({
      from: committed.versions[0]!,
      to: beforeColumns,
      id: '0001_combined_fixture',
      sequence: 1,
      previousEntryDigest: postgresqlMigrationDigest(committed.root),
    })
    const columns = createPostgresqlColumnUpgrade({
      from: beforeColumns,
      to: committed.versions.at(-2)!,
      id: '0002_columns_fixture',
      sequence: 2,
      previousEntryDigest: combined.digest,
    })
    const codecs = createPostgresqlCodecUpgrade({
      from: committed.versions.at(-2)!,
      to: committed.head,
      id: '0003_codecs_fixture',
      sequence: 3,
      previousEntryDigest: columns.digest,
    })
    const indexes = createPostgresqlIndexUpgrade({
      from: committed.head,
      to: next,
      id: '0004_indexes_fixture',
      sequence: 4,
      previousEntryDigest: codecs.digest,
    })
    expect(
      replayPostgresqlMigrationHistory(committed.root, [combined, columns, codecs, indexes]).head,
    ).toEqual(extended.head)
    // 反向锁：expand-only 的那一种表达不了这条合并边，而且必须**当场**拒绝而不是
    // 少生成几句 SQL——否则 PostgreSQL 上的值域就会与 SQLite 悄悄走散。
    expect(() =>
      createPostgresqlAdditiveUpgrade({
        from: committed.versions[0]!,
        to: next,
        id: '0001_combined_fixture',
        sequence: 1,
        previousEntryDigest: postgresqlMigrationDigest(committed.root),
      }),
    ).toThrow('index-only upgrade changed a row, codec, key or disposition')
  })

  test('selects only pending edges and does no DDL for completed or fresh current installations', () => {
    const baseline = postgresqlSchemaIdentity(committed.root.plan)
    expect(planPostgresqlUpgrade(extended, { baseline, current: baseline, completed: [] })).toEqual(
      extended.steps,
    )
    expect(
      planPostgresqlUpgrade(extended, {
        baseline,
        current: postgresqlSchemaIdentity(committed.head.plan),
        completed: committed.steps.map(postgresqlUpgradeReceipt),
      }),
    ).toEqual([second])
    expect(
      planPostgresqlUpgrade(extended, {
        baseline,
        current: postgresqlSchemaIdentity(next.plan),
        completed: extended.steps.map(postgresqlUpgradeReceipt).reverse(),
      }),
    ).toEqual([])
    expect(
      planPostgresqlUpgrade(extended, {
        baseline: postgresqlSchemaIdentity(next.plan),
        current: postgresqlSchemaIdentity(next.plan),
        completed: [],
      }),
    ).toEqual([])
  })

  test('distinguishes a later fresh baseline from a missing earlier upgrade receipt', () => {
    const baseline = postgresqlSchemaIdentity(committed.head.plan)
    expect(planPostgresqlUpgrade(extended, { baseline, current: baseline, completed: [] })).toEqual(
      [second],
    )
    expect(
      planPostgresqlUpgrade(extended, {
        baseline,
        current: postgresqlSchemaIdentity(next.plan),
        completed: [postgresqlUpgradeReceipt(second)],
      }),
    ).toEqual([])
    expect(() =>
      planPostgresqlUpgrade(extended, {
        baseline: postgresqlSchemaIdentity(committed.root.plan),
        current: postgresqlSchemaIdentity(next.plan),
        completed: [postgresqlUpgradeReceipt(second)],
      }),
    ).toThrow('gap or different ID/digest')
  })

  test('rejects unknown pairs, duplicate receipts and metadata ahead of its durable history', () => {
    const baseline = postgresqlSchemaIdentity(committed.root.plan)
    for (const key of ['contractDigest', 'planDigest'] as const) {
      expect(() =>
        planPostgresqlUpgrade(extended, {
          baseline: { ...baseline, [key]: `sha256:${'1'.repeat(64)}` },
          current: baseline,
          completed: [],
        }),
      ).toThrow('unsupported PostgreSQL baseline contract/plan pair')
    }
    const firstReceipt = postgresqlUpgradeReceipt(extended.steps[0]!)
    expect(() =>
      planPostgresqlUpgrade(extended, {
        baseline,
        current: postgresqlSchemaIdentity(next.plan),
        completed: [firstReceipt, firstReceipt],
      }),
    ).toThrow('duplicate PostgreSQL upgrade receipt')
    expect(() =>
      planPostgresqlUpgrade(extended, {
        baseline,
        current: postgresqlSchemaIdentity(next.plan),
        completed: committed.steps.map(postgresqlUpgradeReceipt),
      }),
    ).toThrow('metadata and completed upgrade receipts disagree')
    expect(() =>
      planPostgresqlUpgrade(extended, {
        baseline,
        current: postgresqlSchemaIdentity(extended.versions[1]!.plan),
        completed: [{ ...firstReceipt, baselineId: `${firstReceipt.baselineId}changed` }],
      }),
    ).toThrow('gap or different ID/digest')
  })

  test('rejects reordered or missing history edges and changed executable SQL even after rehashing', () => {
    expect(() =>
      replayPostgresqlMigrationHistory(committed.root, [...extended.steps].reverse()),
    ).toThrow('sequence or ID differs')
    expect(() => replayPostgresqlMigrationHistory(committed.root, [second])).toThrow(
      'sequence or ID differs',
    )
    const first = extended.steps[0]!
    const executableStatements = first.executableStatements.map((statement, index) =>
      index === 0 ? { ...statement, sql: `${statement.sql} ` } : statement,
    )
    const changed = rehash({
      ...first,
      executableStatements,
      sqlDigest: postgresqlMigrationSqlDigest(renderPostgresqlUpgradeSql({ executableStatements })),
    })
    expect(() => replayPostgresqlMigrationHistory(committed.root, [changed])).toThrow(
      'upgrade executable SQL differs',
    )
    expect(() =>
      replayPostgresqlMigrationHistory(committed.root, [
        rehash({
          ...first,
          indexAdditions: first.indexAdditions.map((addition, index) =>
            index === 0 ? { ...addition, position: 0 } : addition,
          ),
        }),
      ]),
    ).toThrow('upgrade target plan digest differs')
  })

  test('requires appended SQLite identities and preserves their whole old prefix', () => {
    const first = extended.steps[0]!
    expect(() =>
      replayPostgresqlMigrationHistory(committed.root, [
        rehash({ ...first, sqliteMigration: { ...first.sqliteMigration, appended: [] } }),
      ]),
    ).toThrow('SQLite prefix did not advance')
    expect(() =>
      replayPostgresqlMigrationHistory(committed.root, [
        rehash({
          ...first,
          sqliteMigration: {
            ...first.sqliteMigration,
            appended: first.sqliteMigration.appended.map((item) => ({
              ...item,
              index: item.index + 1,
            })),
          },
        }),
      ]),
    ).toThrow('SQLite migration identity differs')
    const from = committed.head
    expect(() =>
      createPostgresqlIndexUpgrade({
        from,
        to: {
          ...next,
          sqliteMigrations: from.sqliteMigrations,
          sqliteMigration: from.sqliteMigration,
        },
        id: second.id,
        sequence: second.sequence,
        previousEntryDigest: second.previousEntryDigest,
      }),
    ).toThrow('requires an appended SQLite migration')
  })

  test('does not reinterpret changed existing writes, rows or removed indexes as additive DDL', () => {
    const changedStatements = next.plan.statements.map((statement) =>
      statement.kind === 'table' && statement.logicalId === 'tasks'
        ? { ...statement, sql: `${statement.sql} ` }
        : statement,
    )
    const { digest: _digest, ...body } = next.plan
    const changedPlanBody = { ...body, statements: changedStatements }
    expect(() =>
      createPostgresqlIndexUpgrade({
        from: committed.head,
        to: {
          ...next,
          plan: { ...changedPlanBody, digest: postgresqlMigrationDigest(changedPlanBody) },
        },
        id: second.id,
        sequence: second.sequence,
        previousEntryDigest: second.previousEntryDigest,
      }),
    ).toThrow('changed an existing statement')
    const { digest: _contractDigest, ...contractBody } = next.contract
    const removedBody = {
      ...contractBody,
      tables: contractBody.tables.map((table) =>
        table.id === 'tasks'
          ? {
              ...table,
              indexes: table.indexes.filter((index) => index.name !== 'idx_tasks_status_finished'),
            }
          : table,
      ),
    }
    const removedContract = { ...removedBody, digest: digestSchemaContract(removedBody) }
    expect(() =>
      createPostgresqlIndexUpgrade({
        from: committed.head,
        to: {
          ...next,
          contract: removedContract,
          plan: buildPostgresqlSchemaPlan(removedContract),
        },
        id: second.id,
        sequence: second.sequence,
        previousEntryDigest: second.previousEntryDigest,
      }),
    ).toThrow('old indexes changed, moved or were removed')
  })

  test('bridges unchanged old rows across verified additive contracts while keeping the index-only API strict', () => {
    expect(() =>
      resolvePostgresqlIndexOnlyRowBridge(extended, {
        fromContractDigest: committed.root.contract.digest,
        toContractDigest: next.contract.digest,
      }),
    ).toThrow('historical row, codec, key or disposition changed')
    // A later index-only edge can follow additive/retirement edges. Filtering all
    // V1 entries would leave sequence gaps and silently cease testing a prefix.
    const firstRowChange = committed.steps.findIndex((step) => step.version !== 1)
    const prefix = replayPostgresqlMigrationHistory(
      committed.root,
      committed.steps.slice(0, firstRowChange < 0 ? committed.steps.length : firstRowChange),
    )
    expect(
      resolvePostgresqlIndexOnlyRowBridge(prefix, {
        fromContractDigest: prefix.root.contract.digest,
        toContractDigest: prefix.head.contract.digest,
      }).target,
    ).toEqual(prefix.head.contract)
    const bridge = resolvePostgresqlAdditiveRowBridge(extended, {
      fromContractDigest: committed.root.contract.digest,
      toContractDigest: next.contract.digest,
    })
    expect(bridge.source).toEqual(committed.root.contract)
    expect(bridge.target).toEqual(next.contract)
    expect(bridge.steps).toEqual(extended.steps)
    expect(
      bridge.source.tables.filter((table) => table.disposition === 'ARCHIVE_THEN_OMIT'),
    ).toEqual(bridge.target.tables.filter((table) => table.disposition === 'ARCHIVE_THEN_OMIT'))
    expect(() => resolvePostgresqlHistoricalContract(extended, `sha256:${'2'.repeat(64)}`)).toThrow(
      'unsupported historical logical schema contract',
    )
    expect(() =>
      resolvePostgresqlIndexOnlyRowBridge(extended, {
        fromContractDigest: next.contract.digest,
        toContractDigest: committed.root.contract.digest,
      }),
    ).toThrow('unsupported historical index-only row bridge')
  })

  test('generates immutable artifacts, repeats without writes and loads their exact whole head', async () => {
    const folder = temporaryHistory()
    const oldBytes = new Map(
      [
        join(folder, '0000_rfc349_baseline.sql'),
        join(folder, 'meta', '_journal.json'),
        join(folder, 'meta', POSTGRESQL_MIGRATION_ROOT_FILE),
      ].map((path) => [path, readFileSync(path, 'utf8')]),
    )
    const first = await generatePostgresqlMigrationHistory({
      migrationsFolder: folder,
      contract: next.contract,
      sqliteMigrations: next.sqliteMigrations,
      appendId: second.id,
    })
    expect(first.created).toHaveLength(2)
    expect(
      (
        await loadPostgresqlMigrationHistory({
          migrationsFolder: folder,
          headContract: next.contract,
          plan: next.plan,
        })
      ).head,
    ).toEqual(next)
    expect(
      await generatePostgresqlMigrationHistory({
        migrationsFolder: folder,
        contract: next.contract,
        sqliteMigrations: next.sqliteMigrations,
        appendId: second.id,
      }),
    ).toEqual({ created: [], planDigest: next.plan.digest })
    for (const [path, bytes] of oldBytes) expect(readFileSync(path, 'utf8')).toBe(bytes)
    const altered = addIndex(next, 'idx_rfc359_same_id_cannot_change')
    await expect(
      generatePostgresqlMigrationHistory({
        migrationsFolder: folder,
        contract: altered.contract,
        sqliteMigrations: altered.sqliteMigrations,
        appendId: second.id,
      }),
    ).rejects.toThrow('immutable PostgreSQL migration artifact differs')
    expect(readFileSync(join(folder, second.sqlFile), 'utf8')).toBe(
      renderPostgresqlUpgradeSql(second),
    )
  })

  test('does not verify an unchanged logical head against an unknown SQLite migration prefix', async () => {
    const folder = temporaryHistory()
    await expect(
      generatePostgresqlMigrationHistory({
        migrationsFolder: folder,
        contract: committed.head.contract,
        sqliteMigrations: next.sqliteMigrations,
      }),
    ).rejects.toThrow('history head differs from the complete current SQLite migration prefix')
    expect((await readPostgresqlMigrationHistoryPrefix({ migrationsFolder: folder })).head).toEqual(
      committed.head,
    )
  })

  test('rejects an interrupted SQL-only append and lets the same explicit generator complete it', async () => {
    const folder = temporaryHistory()
    writeFileSync(join(folder, second.sqlFile), renderPostgresqlUpgradeSql(second))
    await expect(
      readPostgresqlMigrationHistoryPrefix({ migrationsFolder: folder }),
    ).rejects.toMatchObject({ code: 'postgresql-migration-history-drift' })
    const result = await generatePostgresqlMigrationHistory({
      migrationsFolder: folder,
      contract: next.contract,
      sqliteMigrations: next.sqliteMigrations,
      appendId: second.id,
    })
    expect(result.created).toEqual([join(folder, 'meta', `${second.id}.upgrade.json`)])
    expect(
      (
        await loadPostgresqlMigrationHistory({
          migrationsFolder: folder,
          headContract: next.contract,
          plan: next.plan,
        })
      ).head,
    ).toEqual(next)
  })

  test('classifies malformed root and changed SQL without accepting an unknown current head', async () => {
    const malformed = temporaryHistory()
    writeFileSync(join(malformed, 'meta', POSTGRESQL_MIGRATION_ROOT_FILE), '{bad')
    await expect(
      readPostgresqlMigrationHistoryPrefix({ migrationsFolder: malformed }),
    ).rejects.toMatchObject({ code: 'postgresql-migration-history-invalid' })
    const changed = temporaryHistory()
    const first = committed.steps[0]!
    writeFileSync(join(changed, first.sqlFile), `${renderPostgresqlUpgradeSql(first)}-- changed\n`)
    await expect(
      readPostgresqlMigrationHistoryPrefix({ migrationsFolder: changed }),
    ).rejects.toMatchObject({ code: 'postgresql-migration-history-drift' })
    await expect(
      loadPostgresqlMigrationHistory({
        migrationsFolder: committedFolder,
        headContract: next.contract,
        plan: next.plan,
      }),
    ).rejects.toMatchObject({ code: 'postgresql-migration-history-drift' })
  })

  test('the actual binary collector and extractor include the frozen root and every appended SQL/JSON', async () => {
    const script = resolve(import.meta.dir, '..', '..', '..', 'scripts', 'build-binary.ts')
    const source = readFileSync(script, 'utf8')
    const parsed = ts.createSourceFile(
      script,
      source,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    )
    const functions = parsed.statements
      .filter(
        (statement): statement is ts.FunctionDeclaration =>
          ts.isFunctionDeclaration(statement) &&
          ['walkFiles', 'fileBundleDigest'].includes(statement.name?.text ?? ''),
      )
      .map((statement) => statement.getText(parsed))
    expect(functions).toHaveLength(2)
    const js = ts.transpileModule(functions.join('\n'), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    }).outputText
    const globals = {
      root: committedFolder,
      existsSync,
      readdirSync,
      statSync,
      join,
      relative,
      posix,
      createHash,
      readFileSync,
    }
    const collected: unknown = runInNewContext(`${js}; walkFiles(root)`, globals)
    if (
      !Array.isArray(collected) ||
      !collected.every((path): path is string => typeof path === 'string')
    )
      throw new Error('binary collector returned an invalid file list')
    const bundleDigest: unknown = runInNewContext(
      `${js}; fileBundleDigest(root, walkFiles(root))`,
      globals,
    )
    expect(bundleDigest).toMatch(/^sha256:[a-f0-9]{64}$/u)
    const files = Object.fromEntries(
      collected.map((path) => [relative(committedFolder, path), path]),
    )
    expect(Object.keys(files)).toContain(join('meta', POSTGRESQL_MIGRATION_ROOT_FILE))
    for (const step of committed.steps) {
      expect(Object.keys(files)).toContain(step.sqlFile)
      expect(Object.keys(files)).toContain(join('meta', `${step.id}.upgrade.json`))
    }
    const extracted = mkdtempSync(join(tmpdir(), 'rfc359-history-extracted-'))
    roots.push(extracted)
    expect(await extractFilesTo(extracted, files)).toBe(collected.length)
    for (const [path, original] of Object.entries(files))
      expect(readFileSync(join(extracted, path), 'utf8')).toBe(readFileSync(original, 'utf8'))
    expect(
      (
        await loadPostgresqlMigrationHistory({
          headContract: buildLogicalSchemaContract(),
          migrationsFolder: extracted,
        })
      ).head,
    ).toEqual(committed.head)
  })
})
