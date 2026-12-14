// RFC-401 —— epoch-2 history 的行桥（design §10.4）。
//
// 由来：RFC-401 Part B 加入 epoch-2 的头两个增量版本（0001 add-table atomic_apply_claims、0002 add-table
// skill_apply_journal）。epoch-2 history 没有 epoch-1 的 upgrade steps，而行桥此前只折叠 steps，于是任何跨版本的桥
// 都报 "historical row, codec, key or disposition changed"：迁移状态探测与恢复源解析在升级后失败，PostgreSQL
// 逻辑恢复也拒收升级前的备份。现在行桥按每个版本记录的 edge 折叠：add-index 行不变；add-table（仅 additive 桥）
// 新增一张空的 KEEP 表；owner-metadata（RFC-656）行不变、只取下一版本的 owner 与表序；其余 edge 都终止桥。每一步都与下一版本自身的合同比对，
// 不凭 edge 标签放行。

import { getLogicalSchemaContract, persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import { beforeAll, describe, expect, test } from 'bun:test'

import { resolveLogicalDatabaseRestoreSourceContract } from '@/platform/persistence/logicalDatabaseRestore'
import {
  resolvePostgresqlAdditiveRowBridge,
  resolvePostgresqlIndexOnlyRowBridge,
  type PostgresqlMigrationHistory,
  type PostgresqlMigrationVersion,
} from '@/platform/persistence/postgresqlMigrationSequence'
import { loadPostgresqlMigrationHistory } from '@/platform/persistence/schema/history/logicalHistory'
import type { SchemaEdge } from '@/platform/persistence/schema/history/types'
import type {
  LogicalSchemaContract,
  LogicalTableContract,
} from '@/platform/persistence/schemaContract'

const ROW_CHANGED = 'historical row, codec, key or disposition changed'
let history: PostgresqlMigrationHistory

beforeAll(async () => {
  history = await loadPostgresqlMigrationHistory({
    schemaHistory: persistenceSchemaBinding.history,
    headContract: getLogicalSchemaContract(),
  })
})

function between(from: PostgresqlMigrationVersion, to: PostgresqlMigrationVersion) {
  return { fromContractDigest: from.contract.digest, toContractDigest: to.contract.digest }
}

function withTable(
  contract: LogicalSchemaContract,
  tableId: string,
  change: (table: LogicalTableContract) => LogicalTableContract,
): LogicalSchemaContract {
  return {
    ...contract,
    tables: contract.tables.map((table) => (table.id === tableId ? change(table) : table)),
  }
}

function historyOf(versions: readonly PostgresqlMigrationVersion[]): PostgresqlMigrationHistory {
  return { ...history, versions, head: versions.at(-1)! }
}

function withVersion(
  index: number,
  change: (version: PostgresqlMigrationVersion) => PostgresqlMigrationVersion,
): PostgresqlMigrationHistory {
  return historyOf(
    history.versions.map((version, at) => (at === index ? change(version) : version)),
  )
}

describe('RFC-401 epoch-2 history row bridge', () => {
  test('each incremental version records its reviewed edge; today they add tables, append the task purpose or correct an owner', () => {
    expect(history.versions[0]!.schemaEdge).toBeNull()
    // The additive bridge folds add-table / add-index / owner-metadata and defaulted tail columns. A later version
    // with another edge kind fails this line on purpose: restoring older backups and resuming
    // migrations across that edge needs its own row bridge, decided by the RFC that adds the edge.
    // RFC-656 added the owner-metadata fold with its four owner corrections (0021–0024).
    expect(
      history.versions
        .slice(1)
        .map((version) => version.schemaEdge)
        .filter((edge) => edge?.kind !== 'add-table'),
    ).toEqual([
      { kind: 'owner-metadata', tableId: 'resource_grants' },
      { kind: 'owner-metadata', tableId: 'user_repository_transport_credentials' },
      { kind: 'owner-metadata', tableId: 'lifecycle_alerts' },
      { kind: 'owner-metadata', tableId: 'lifecycle_repair_audit' },
      { kind: 'add-column', tableId: 'tasks', column: 'execution_purpose' },
      { kind: 'add-column', tableId: 'tasks', column: 'relaunch_source_task_id' },
    ])
    expect(history.versions.length).toBeGreaterThan(1)
  })

  // RFC-633 §13: bridging every version to the head folds the chain once per version, so the
  // case grew with the square of the history (15 versions took 3.5 s on CI against a 5 s budget;
  // RFC-633 takes it to 21). Each edge is folded and checked against its next version's contract
  // once here, and the whole chain once more from the root; every other older version reaches
  // the head through the same edges.
  test('the additive bridge carries each version to the next and the root to the head across whole new tables', () => {
    for (const [index, version] of history.versions.slice(1).entries()) {
      const previous = history.versions[index]!
      const bridge = resolvePostgresqlAdditiveRowBridge(history, between(previous, version))
      expect(bridge.source).toBe(previous.contract)
      expect(bridge.target).toBe(version.contract)
      expect(bridge.steps).toEqual([])
    }
    const root = history.versions[0]!
    const chain = resolvePostgresqlAdditiveRowBridge(history, between(root, history.head))
    expect(chain.source).toBe(root.contract)
    expect(chain.target).toBe(history.head.contract)
    expect(chain.steps).toEqual([])
  })

  test('the index-only bridge still rejects a new table, and no bridge runs backwards', () => {
    expect(() =>
      resolvePostgresqlIndexOnlyRowBridge(history, between(history.versions[0]!, history.head)),
    ).toThrow(ROW_CHANGED)
    expect(
      resolvePostgresqlIndexOnlyRowBridge(history, between(history.head, history.head)).source,
    ).toBe(history.head.contract)
    expect(() =>
      resolvePostgresqlAdditiveRowBridge(history, between(history.head, history.versions[0]!)),
    ).toThrow('unsupported historical index-only row bridge')
  })

  test('an edge kind that rewrites, drops or re-validates rows ends the bridge', () => {
    const tableId = 'tasks'
    const edges: readonly SchemaEdge[] = [
      { kind: 'rebuild-table', tableId },
      { kind: 'retire-table', tableId },
      { kind: 'add-column', tableId, column: 'probe' },
      { kind: 'replace-check', tableId, name: 'probe' },
      { kind: 'add-fk', tableId, name: 'probe' },
      { kind: 'seed-delta', tableId, upsert: [], remove: [] },
      {
        kind: 'data-transform',
        receiptId: 'probe',
        idempotent: true,
        review: 'probe',
        sqlite: [],
        postgresql: [],
      },
    ]
    for (const edge of edges) {
      const relabeled = withVersion(1, (version) => ({ ...version, schemaEdge: edge }))
      expect(() =>
        resolvePostgresqlAdditiveRowBridge(
          relabeled,
          between(relabeled.versions[0]!, relabeled.head),
        ),
      ).toThrow(ROW_CHANGED)
    }
  })

  test('each fold is checked against the version contract, not the edge label', () => {
    const changedRows = withVersion(1, (version) => ({
      ...version,
      contract: withTable(version.contract, 'tasks', (table) => ({
        ...table,
        rationale: `${table.rationale} changed`,
      })),
    }))
    expect(() =>
      resolvePostgresqlAdditiveRowBridge(
        changedRows,
        between(changedRows.versions[0]!, changedRows.versions[1]!),
      ),
    ).toThrow(ROW_CHANGED)
    const absentTable = withVersion(1, (version) => ({
      ...version,
      schemaEdge: { kind: 'add-table', tableId: 'rfc401_absent_table' },
    }))
    expect(() =>
      resolvePostgresqlAdditiveRowBridge(
        absentTable,
        between(absentTable.versions[0]!, absentTable.versions[1]!),
      ),
    ).toThrow(ROW_CHANGED)
  })

  test('RFC-656: an owner correction bridges with the next owner and place, and nothing else may change', () => {
    const root = history.versions[0]!
    const moved = root.contract.tables.find((table) => table.id === 'lifecycle_alerts')!
    const corrected: PostgresqlMigrationVersion = {
      ...root,
      contract: {
        ...root.contract,
        tables: [
          ...root.contract.tables.filter((table) => table.id !== 'lifecycle_alerts'),
          {
            ...moved,
            ownerContext: 'task-execution',
            retention: { ...moved.retention, owner: 'task-execution' },
          },
        ],
        digest: `sha256:${'f'.repeat(64)}`,
      },
      schemaEdge: { kind: 'owner-metadata', tableId: 'lifecycle_alerts' },
    }
    const synthetic = historyOf([root, corrected])
    expect(resolvePostgresqlAdditiveRowBridge(synthetic, between(root, corrected)).source).toBe(
      root.contract,
    )
    expect(resolvePostgresqlIndexOnlyRowBridge(synthetic, between(root, corrected)).target).toBe(
      corrected.contract,
    )
    // The same owner, a second table's owner, or a row change under the owner label all end the bridge.
    for (const contract of [
      withTable(corrected.contract, 'lifecycle_alerts', (table) => ({
        ...table,
        ownerContext: moved.ownerContext,
        retention: { ...table.retention, owner: moved.ownerContext },
      })),
      withTable(corrected.contract, 'tasks', (table) => ({
        ...table,
        ownerContext: 'system-operations',
        retention: { ...table.retention, owner: 'system-operations' },
      })),
      withTable(corrected.contract, 'lifecycle_alerts', (table) => ({
        ...table,
        rationale: `${table.rationale} changed`,
      })),
    ]) {
      const changed = { ...corrected, contract }
      expect(() =>
        resolvePostgresqlAdditiveRowBridge(historyOf([root, changed]), between(root, changed)),
      ).toThrow(ROW_CHANGED)
    }
  })

  test('RFC-702: the old backup supplies the exact row prefix and the database supplies the purpose', () => {
    const before = history.versions[24]!
    const after = history.versions[25]!
    const task = (v: PostgresqlMigrationVersion) => v.contract.tables.find((t) => t.id === 'tasks')!
    expect(task(after).columns.slice(0, -1)).toEqual([...task(before).columns])
    expect(task(after).columns.at(-1)).toMatchObject({
      name: 'execution_purpose',
      nullable: false,
      defaultKind: 'literal',
      providerDefault: { postgresql: "'production'", sqlite: "'production'" },
    })
    expect(() => resolvePostgresqlIndexOnlyRowBridge(history, between(before, after))).toThrow(
      ROW_CHANGED,
    )
    for (const contract of [
      withTable(after.contract, 'tasks', (t) => ({ ...t, columns: t.columns.slice().reverse() })),
      withTable(after.contract, 'tasks', (t) => ({
        ...t,
        columns: t.columns.map((c) =>
          c.name === 'execution_purpose'
            ? {
                ...c,
                defaultKind: 'none' as const,
                providerDefault: { sqlite: null, postgresql: null },
              }
            : c,
        ),
      })),
    ]) {
      const changed = { ...after, contract }
      expect(() =>
        resolvePostgresqlAdditiveRowBridge(historyOf([before, changed]), between(before, changed)),
      ).toThrow()
    }
  })

  test('an index-only edge bridges in both modes while every row stays the same', () => {
    const root = history.versions[0]!
    const indexed: PostgresqlMigrationVersion = {
      ...root,
      contract: {
        ...withTable(root.contract, 'tasks', (table) => ({
          ...table,
          indexes: [
            ...table.indexes,
            {
              name: 'idx_rfc401_bridge_probe',
              unique: false,
              columns: [table.columns[0]!.name],
              where: null,
            },
          ],
        })),
        digest: `sha256:${'e'.repeat(64)}`,
      },
      schemaEdge: { kind: 'add-index', tableId: 'tasks', name: 'idx_rfc401_bridge_probe' },
    }
    const synthetic = historyOf([root, indexed])
    expect(resolvePostgresqlIndexOnlyRowBridge(synthetic, between(root, indexed)).source).toBe(
      root.contract,
    )
    expect(resolvePostgresqlAdditiveRowBridge(synthetic, between(root, indexed)).target).toBe(
      indexed.contract,
    )
    const alsoRows: PostgresqlMigrationVersion = {
      ...indexed,
      contract: withTable(indexed.contract, 'tasks', (table) => ({
        ...table,
        rationale: `${table.rationale} changed`,
      })),
    }
    expect(() =>
      resolvePostgresqlAdditiveRowBridge(historyOf([root, alsoRows]), between(root, alsoRows)),
    ).toThrow(ROW_CHANGED)
  })
})

describe('RFC-401 logical restore source across epoch-2 versions', () => {
  test('an older epoch-2 backup resolves to its own history contract', async () => {
    expect(
      await resolveLogicalDatabaseRestoreSourceContract({
        schemaHistory: persistenceSchemaBinding.history,
        sourceSchemaDigest: history.versions[0]!.contract.digest,
        headContract: getLogicalSchemaContract(),
        targetContract: getLogicalSchemaContract(),
      }),
    ).toEqual(history.versions[0]!.contract)
    expect(
      await resolveLogicalDatabaseRestoreSourceContract({
        schemaHistory: persistenceSchemaBinding.history,
        sourceSchemaDigest: getLogicalSchemaContract().digest,
        headContract: getLogicalSchemaContract(),
        targetContract: getLogicalSchemaContract(),
      }),
    ).toBe(getLogicalSchemaContract())
  })

  test('a digest outside the epoch-2 history is refused', async () => {
    await expect(
      resolveLogicalDatabaseRestoreSourceContract({
        schemaHistory: persistenceSchemaBinding.history,
        sourceSchemaDigest: `sha256:${'5'.repeat(64)}`,
        headContract: getLogicalSchemaContract(),
        targetContract: getLogicalSchemaContract(),
      }),
    ).rejects.toMatchObject({
      code: 'logical-restore-artifact-corrupt',
      message: expect.stringContaining('restore contract is not in the live epoch-2 history'),
    })
  })

  test('only the complete current head is a cross-version target', async () => {
    await expect(
      resolveLogicalDatabaseRestoreSourceContract({
        schemaHistory: persistenceSchemaBinding.history,
        sourceSchemaDigest: history.versions[0]!.contract.digest,
        headContract: getLogicalSchemaContract(),
        targetContract: withTable(getLogicalSchemaContract(), 'tasks', (table) => ({
          ...table,
          rationale: `${table.rationale} changed`,
        })),
      }),
    ).rejects.toMatchObject({
      code: 'logical-restore-artifact-corrupt',
      message: expect.stringContaining(
        'restore target differs from the complete current schema head',
      ),
    })
  })
})
