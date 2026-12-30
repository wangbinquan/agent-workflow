// RFC-349 T9 — CLI is a projector over the same system-operations application,
// and mutating commands hold the daemon lock for the whole operation.
// RFC-746: `db preflight` names the rows PostgreSQL cannot store, `db migrate --replace-nul` is the choice to replace them.
// RFC-749: an installation this release does not take hears what to do instead, before a verb asks anything of it.

import { describe, expect, test } from 'bun:test'
import type { DatabaseMigrationSourceText } from '@agent-workflow/shared'
import {
  databaseCommand,
  databaseMigrationStartIdempotencyKey,
  formatDatabaseMigrationStatus,
  formatDatabasePreflight,
  type LocalDatabaseMigrationOperations,
} from '@/cli/database'
import { createDatabaseMigrationApplication } from '@/modules/system-operations/application/databaseMigrationApplication'
import type { DatabaseMigrationCoordinatorPort } from '@/modules/system-operations/application/ports/databaseMigrationCoordinator'
import type { DatabaseMigrationStatusView } from '@/modules/system-operations/public/types'
import type { LocalSystemOperationContext } from '@/modules/system-operations/public/types'
import { DaemonLockHeldError, type Lock } from '@/platform/execution/local/daemonLock'

const target = {
  provider: 'postgresql' as const,
  urlEnv: 'AW_DATABASE_URL',
  poolMax: 8,
  connectTimeoutMs: 5_000,
  statementTimeoutMs: 20_000,
  idleTimeoutMs: 15_000,
}
const status: DatabaseMigrationStatusView = {
  operationId: 'dbm_cli_operation_1234',
  revision: 1,
  phase: 'copying',
  sourceGenerationId: 'dbg_legacy_sqlite',
  targetProvider: 'postgresql',
  targetUrlEnv: target.urlEnv,
  target,
  targetDatabaseFingerprint: 'pg:fixture',
  tableCounts: { source: 184, active: 178, archiveOnly: 6 },
  progress: {
    table: 'tasks',
    chunk: 4,
    tablesCompleted: 120,
    tablesTotal: 184,
    rowsCopied: 12_345,
    bytesCopied: 2_097_152,
    lastMigrationKey: ['task-1'],
  },
  failure: null,
  cancelEligible: true,
  resumeEligible: false,
  rollback: { eligible: false, reason: 'pointer-not-switched' },
  firstLiveWriteAt: null,
  rolledBackAt: null,
  rollbackReceiptDigest: null,
  createdAt: 1,
  updatedAt: 2,
}
const overview = {
  provider: 'sqlite' as const,
  generationId: 'dbg_legacy_sqlite',
  schemaDigest: `sha256:${'a'.repeat(64)}`,
  databaseFingerprint: 'sqlite:fixture',
  serverVersion: null,
  operationId: null,
  target: null,
  source: { databaseFingerprint: 'sqlite:fixture', fileBytes: 4096, totalRows: 12345 },
  tableCounts: status.tableCounts,
}
const preflight = {
  ok: true as const,
  databaseFingerprint: 'pg:fixture',
  serverMajor: 17,
  serverVersionNum: 170_000,
  serverEncoding: 'UTF8' as const,
  timezone: 'UTC' as const,
  databaseBytes: 8_192,
  targetState: 'empty' as const,
  applicationTableCount: 0,
  metadataTableCount: 0,
  sourceDatabaseFingerprint: 'sqlite:fixture',
  sourceBytes: 4_096,
  sourceRows: 12_345,
  sourceText: { rowCount: 0, fixedRowCount: 0, rows: [] } as DatabaseMigrationSourceText,
  tableCounts: status.tableCounts,
}
const artifactDigest = `sha256:${'c'.repeat(64)}`
const receiptArtifact = {
  operationId: status.operationId,
  kind: 'receipt' as const,
  fileName: `${status.operationId}-receipt.json`,
  contentType: 'application/json; charset=utf-8' as const,
  byteLength: 3,
  digest: artifactDigest,
  fileDigest: artifactDigest,
  json: '{}\n',
}
const legacyInspection = {
  operationId: status.operationId,
  table: 'code_artifacts',
  disposition: 'ARCHIVE_THEN_OMIT' as const,
  rowCount: 2,
  chunkCount: 1,
  firstKey: ['{"type":"text","value":"a"}'],
  lastKey: ['{"type":"text","value":"b"}'],
  rootDigest: artifactDigest,
  blobBytes: 0,
}

function fixture(sourceText = preflight.sourceText) {
  const calls: Array<{ action: string; input: unknown }> = []
  const coordinator: DatabaseMigrationCoordinatorPort = {
    async preflight(input) {
      calls.push({ action: 'preflight', input })
      return { ...preflight, sourceText }
    },
    async start(input) {
      calls.push({ action: 'start', input })
      return status
    },
    async resume(input) {
      calls.push({ action: 'resume', input })
      return status
    },
    async cancel(input) {
      calls.push({ action: 'cancel', input })
      return status
    },
    async rollback(input) {
      calls.push({ action: 'rollback', input })
      return status
    },
    async finalize(input) {
      calls.push({ action: 'finalize', input })
      return status
    },
    async get(input) {
      calls.push({ action: 'get', input })
      return status
    },
    async list() {
      return [status]
    },
    async overview() {
      calls.push({ action: 'overview', input: {} })
      return overview
    },
    async readArtifact(input) {
      calls.push({ action: 'readArtifact', input })
      return receiptArtifact
    },
    async inspectLegacyTable(input) {
      calls.push({ action: 'inspectLegacyTable', input })
      return legacyInspection
    },
    async readLegacyChunk(input) {
      calls.push({ action: 'readLegacyChunk', input })
      return { ...receiptArtifact, kind: 'legacy-archive-chunk' as const }
    },
    async resumeInterrupted() {
      return null
    },
  }
  const application = createDatabaseMigrationApplication(coordinator)
  const operations: LocalDatabaseMigrationOperations = {
    async codeHistoryRebuild() {
      throw new Error('unexpected code history rebuild')
    },
    admit: async () => {},
    context: {} as LocalSystemOperationContext,
    application,
  }
  let acquired = 0
  let released = 0
  const lockFactory = (path: string): Lock => {
    acquired += 1
    return {
      pid: 123,
      path,
      release() {
        released += 1
      },
    }
  }
  return {
    calls,
    operations,
    lockFactory,
    get acquired() {
      return acquired
    },
    get released() {
      return released
    },
  }
}

describe('RFC-349 database CLI', () => {
  test('keeps missing and unknown database verbs distinct from operational failure', async () => {
    const fake = fixture()
    for (const argv of [[], ['vacuum']]) {
      const result = await databaseCommand(argv, fake.operations, fake.lockFactory)
      expect(result.status).toBe('usage-error')
      expect(result.output).toContain('agent-workflow db compact')
    }
    expect(fake.calls).toHaveLength(0)
    expect(fake.acquired).toBe(0)
  })

  test('an installation this release does not take: every verb says what to do instead and neither asks nor locks', async () => {
    const refused = 'go through the other version first'
    const id = status.operationId
    const target = ['--to', 'postgresql', '--url-env', 'AW_DATABASE_URL']
    for (const argv of [
      ['status'],
      ['preflight', ...target],
      ['migrate', ...target, '--auto'],
      ['migration', 'status', id],
      ['migration', 'resume', id],
      ['migration', 'cancel', id],
      ['migration', 'rollback', id],
      ['migration', 'finalize', id],
      ['migration', 'artifact', id, 'receipt'],
      ['legacy', 'inspect', id, 'code_artifacts'],
      ['legacy', 'export', id, 'code_artifacts', '--chunk', '0'],
    ]) {
      const fake = fixture()
      const result = await databaseCommand(
        argv,
        { ...fake.operations, admit: () => Promise.reject(new Error(refused)) },
        fake.lockFactory,
      )
      expect(result, argv.join(' ')).toEqual({
        status: 'error',
        output: `database command failed: ${refused}\n`,
      })
      expect([fake.calls.length, fake.acquired], argv.join(' ')).toEqual([0, 0])
    }
  })

  test('requires explicit --auto and projects every target constraint', async () => {
    const fake = fixture()
    expect(
      await databaseCommand(
        ['migrate', '--to', 'postgresql', '--url-env', 'AW_DATABASE_URL'],
        fake.operations,
        fake.lockFactory,
      ),
    ).toMatchObject({ status: 'error', output: expect.stringContaining('--auto is required') })
    expect(fake.calls).toHaveLength(0)

    const result = await databaseCommand(
      [
        'migrate',
        '--to',
        'postgresql',
        '--url-env',
        'AW_DATABASE_URL',
        '--pool-max',
        '8',
        '--connect-timeout-ms',
        '5000',
        '--statement-timeout-ms',
        '20000',
        '--idle-timeout-ms',
        '15000',
        '--auto',
      ],
      fake.operations,
      fake.lockFactory,
    )
    expect(result.status).toBe('ok')
    expect(fake.calls.map((call) => call.action)).toEqual(['overview', 'start'])
    expect(fake.calls[1]).toMatchObject({
      action: 'start',
      input: {
        target,
        idempotencyKey: databaseMigrationStartIdempotencyKey(overview, target),
      },
    })
    expect(fake.calls[1]?.input).toMatchObject({
      idempotencyKey: expect.stringMatching(/^database-migration:v1:[a-f0-9]{64}$/),
    })
    expect(fake.acquired).toBe(1)
    expect(fake.released).toBe(1)
  })

  // RFC-359 AC-10 —— `--to` 的判据是「这个 provider **能不能当迁移目标**」，不是「它是不是
  // 字面量 'postgresql'」。原来那句写死 PostgreSQL 的拒绝语没有任何测试断言过，改判据时
  // 也就没有网；这两条补上网。
  test('--to 按能力判定：认不出的 provider 与不能当目标的 provider 都被拒，且一次都不碰 operations', async () => {
    for (const bad of ['sqlite', 'mysql', 'POSTGRESQL', '']) {
      const fake = fixture()
      const result = await databaseCommand(
        ['migrate', '--to', bad, '--url-env', 'AW_DATABASE_URL', '--auto'],
        fake.operations,
        fake.lockFactory,
      )
      expect(result.status, `--to ${bad} 应当被拒`).toBe('error')
      expect(result.output).toContain('migration target')
      // 拒绝发生在任何一次 operations 调用与取锁之前。
      expect(fake.calls).toHaveLength(0)
      expect(fake.acquired).toBe(0)
    }
    // `sqlite` 被拒的理由是它的 `migrationRole` 是 `source`——不是因为名字对不上，
    // 所以这条断言同时锁住「判的是能力」。
    const fake = fixture()
    expect(
      (
        await databaseCommand(
          ['migrate', '--to', 'sqlite', '--url-env', 'AW_DATABASE_URL', '--auto'],
          fake.operations,
          fake.lockFactory,
        )
      ).output,
    ).not.toContain('SQLite remains the default provider')
  })

  // RFC-359 AC-10 —— 服务端版本取不到时的兜底文案由 traits 提供（语料里 `serverVersion`
  // 是 null，正好走兜底）。这一行此前没有任何断言，把品牌三元换成 traits 时也就没有网。
  // 单独一个用例、单独一份 fixture：塞进上面那条会多记一次 `overview`，把它的调用序列断言打乱。
  test('服务端版本取不到时，兜底文案来自 traits 而不是现场拼的品牌三元', async () => {
    const fake = fixture()
    expect(await databaseCommand(['status'], fake.operations, fake.lockFactory)).toMatchObject({
      status: 'ok',
      output: expect.stringContaining('server:       embedded SQLite'),
    })
  })

  test('database status and preflight are online read/probe actions without the daemon lock', async () => {
    const fake = fixture()
    expect(await databaseCommand(['status'], fake.operations, fake.lockFactory)).toMatchObject({
      status: 'ok',
      output: expect.stringContaining('provider:     sqlite'),
    })
    expect(
      await databaseCommand(
        ['preflight', '--to', 'postgresql', '--url-env', 'AW_DATABASE_URL'],
        fake.operations,
        fake.lockFactory,
      ),
    ).toMatchObject({ status: 'ok', output: expect.stringContaining('preflight: ready') })
    expect(fake.calls.map((call) => call.action)).toEqual(['overview', 'preflight'])
    expect(fake.acquired).toBe(0)
  })

  test('status stays read-only while resume/cancel/rollback/finalize take the offline lock', async () => {
    const fake = fixture()
    const operationId = status.operationId
    expect(
      await databaseCommand(
        ['migration', 'status', operationId, '--json'],
        fake.operations,
        fake.lockFactory,
      ),
    ).toMatchObject({ status: 'ok', output: expect.stringContaining('"phase":"copying"') })
    expect(fake.acquired).toBe(0)
    for (const action of ['resume', 'cancel', 'rollback', 'finalize']) {
      expect(
        await databaseCommand(
          ['migration', action, operationId],
          fake.operations,
          fake.lockFactory,
        ),
      ).toMatchObject({ status: 'ok' })
    }
    expect(fake.acquired).toBe(4)
    expect(fake.released).toBe(4)
  })

  test('reports a live daemon before invoking a mutating command', async () => {
    const fake = fixture()
    const result = await databaseCommand(
      ['migration', 'resume', status.operationId],
      fake.operations,
      () => {
        throw new DaemonLockHeldError(456, '/tmp/daemon.lock')
      },
    )
    expect(result).toMatchObject({
      status: 'error',
      output: expect.stringContaining('daemon is running (pid 456)'),
    })
    expect(fake.calls).toHaveLength(0)
  })

  test('human status distinguishes source, active and archive-only tables', () => {
    const output = formatDatabaseMigrationStatus(status)
    expect(output).toContain('184 source (178 active + 6 archive-only)')
    expect(output).toContain('rows=12345')
    expect(output).toContain('rollback:')
  })

  test('inspects and exports only bounded verified legacy artifacts without the daemon lock', async () => {
    const fake = fixture()
    const operationId = status.operationId
    expect(
      await databaseCommand(
        ['legacy', 'inspect', operationId, 'code_artifacts'],
        fake.operations,
        fake.lockFactory,
      ),
    ).toMatchObject({
      status: 'ok',
      output: expect.stringContaining('chunks:       1'),
    })
    expect(
      await databaseCommand(
        ['legacy', 'export', operationId, 'code_artifacts', '--chunk', '0'],
        fake.operations,
        fake.lockFactory,
      ),
    ).toEqual({ status: 'ok', output: '{}\n' })
    expect(
      await databaseCommand(
        ['migration', 'artifact', operationId, 'receipt'],
        fake.operations,
        fake.lockFactory,
      ),
    ).toEqual({ status: 'ok', output: '{}\n' })
    expect(fake.calls).toEqual([
      {
        action: 'inspectLegacyTable',
        input: { operationId, table: 'code_artifacts' },
      },
      {
        action: 'readLegacyChunk',
        input: { operationId, table: 'code_artifacts', chunkIndex: 0 },
      },
      { action: 'readArtifact', input: { operationId, kind: 'receipt' } },
    ])
    expect(fake.acquired).toBe(0)
  })
})

describe('RFC-746 rows PostgreSQL cannot store, on the command line', () => {
  const PREFLIGHT = ['preflight', '--to', 'postgresql', '--url-env', 'AW_DATABASE_URL']
  const MIGRATE = ['migrate', '--to', 'postgresql', '--url-env', 'AW_DATABASE_URL', '--auto']
  const round = {
    table: 'clarify_rounds',
    key: ['round-1'],
    columns: ['title', 'questions_json'],
    replaceable: true,
  }
  const agent = { table: 'agents', key: ['agent-1'], columns: ['description'], replaceable: false }
  /** What stands below the six lines about the target and the source. */
  const listed = (sourceText: DatabaseMigrationSourceText) =>
    formatDatabasePreflight({ ...preflight, sourceText }, target)
      .split('\n')
      .slice(7)

  test('preflight lists each row with its table, key and columns, says what can be done, and exits with an error', async () => {
    const sourceText = {
      rowCount: 2,
      fixedRowCount: 0,
      rows: [
        round,
        {
          table: 'task_node_clarify_directives',
          key: ['task-1', 'node-1', 'src/a\0b.ts'],
          columns: ['shard_key'],
          replaceable: true,
        },
      ],
    }
    const result = await databaseCommand(PREFLIGHT, fixture(sourceText).operations)

    // `main.ts` turns this status into exit code 1: a script must not take the answer for a go-ahead.
    expect(result.status).toBe('error')
    expect(result.output).toStartWith('PostgreSQL migration preflight: not ready\n  target:')
    expect(result.output).toEndWith(
      [
        '2 row(s) hold a character that PostgreSQL cannot store (usually NUL, U+0000):',
        '  clarify_rounds, key round-1: title, questions_json',
        '  task_node_clarify_directives, key task-1, node-1, src/a\u2400b.ts: shard_key',
        'Change them on their page, or start with `agent-workflow db migrate --to postgresql --url-env AW_DATABASE_URL --auto --replace-nul`: the copy gets \ufffd, this database stays as it is.\n',
      ].join('\n'),
    )
  })

  test('preflight says which rows cannot be replaced, and does not offer to replace while there is one', () => {
    expect(listed({ rowCount: 2, fixedRowCount: 1, rows: [agent, round] })).toEqual([
      '2 row(s) hold a character that PostgreSQL cannot store (usually NUL, U+0000):',
      '  agents, key agent-1: description (cannot be replaced: change it on its page first)',
      '  clarify_rounds, key round-1: title, questions_json',
      '1 of them cannot be replaced: change them on their page first, then move.',
    ])
  })

  test('preflight shows the first 50 rows and says that --json has them all', async () => {
    const rows = Array.from({ length: 51 }, (_, index) => ({ ...round, key: [`round-${index}`] }))
    const sourceText = { rowCount: rows.length, fixedRowCount: 0, rows }

    const lines = listed(sourceText)
    expect(lines[0]).toBe(
      '51 row(s) hold a character that PostgreSQL cannot store (usually NUL, U+0000):',
    )
    expect(lines.filter((line) => line.startsWith('  clarify_rounds'))).toHaveLength(50)
    expect(lines.at(-2)).toBe(
      'First 50 rows; all of them with `agent-workflow db preflight --to postgresql --url-env AW_DATABASE_URL --json`.',
    )

    const json = await databaseCommand([...PREFLIGHT, '--json'], fixture(sourceText).operations)
    expect(json.status).toBe('error')
    expect(JSON.parse(json.output)).toEqual({ ...preflight, sourceText })
  })

  test('migrate asks for the replacement only when --replace-nul is given', async () => {
    const started = async (argv: string[]) => {
      const fake = fixture()
      expect(await databaseCommand(argv, fake.operations, fake.lockFactory)).toMatchObject({
        status: 'ok',
      })
      return fake.calls.at(-1)
    }
    const plain = await started(MIGRATE)
    expect(plain?.action).toBe('start')
    expect(plain?.input).not.toHaveProperty('replaceNul')
    expect(await started([...MIGRATE, '--replace-nul'])).toMatchObject({
      action: 'start',
      input: { replaceNul: true },
    })
  })

  test('status names the row the move failed at, and after the copy how many rows were replaced', async () => {
    const failed = formatDatabaseMigrationStatus({
      ...status,
      failure: {
        phase: 'copying',
        category: 'source-codec',
        detailCode: 'source-codec-text-nul',
        retryable: false,
        failedAt: 3,
        retryCount: 0,
        nextRetryAt: null,
        sourceText: { table: 'agents', key: ['agent\0one'], columns: ['id'] },
      },
    }).split('\n')
    expect(failed.at(-1)).toBe('  failed row:  agents, key agent\u2400one: id')
    expect(failed.at(-2)).toContain('source-codec-text-nul')

    const moved = formatDatabaseMigrationStatus({ ...status, replacedRows: 3 }).split('\n')
    expect(moved.at(-1)).toBe(
      `  replaced:    3 row(s) got \ufffd in the copy (list: \`db migration artifact ${status.operationId} text-replacements\`)`,
    )

    // The command that line names.
    const fake = fixture()
    expect(
      await databaseCommand(
        ['migration', 'artifact', status.operationId, 'text-replacements'],
        fake.operations,
        fake.lockFactory,
      ),
    ).toMatchObject({ status: 'ok' })
    expect(fake.calls).toEqual([
      {
        action: 'readArtifact',
        input: { operationId: status.operationId, kind: 'text-replacements' },
      },
    ])
  })
})
