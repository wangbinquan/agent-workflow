import { createEpoch1HistoryQueries } from './helpers/legacyCapabilitySeed'
import { historyProjectionParity } from './helpers/model/historyOracle'
// RFC-349 — the PostgreSQL code metrics adapter must feed the exact existing
// adoption/run projection without leaking a provider handle into public APIs.

import { withNativeTransactions } from './helpers/nativeTransactions'
import { expect, test } from 'bun:test'
import { describeEachProvider, type ProviderDatabaseHarness } from './helpers/eachProvider'

import { DEFAULT_METRICS_WINDOW_MS } from '@/modules/development-automation/application/code-history/codeMetricsQuery'

import { createPostgresqlDatabaseClient } from '@/platform/persistence/postgresqlDatabaseClient'
import type {
  PostgresqlDatabaseRuntime,
  PostgresqlPool,
  PostgresqlReservedConnection,
  SqlRows,
} from '@/platform/persistence/postgresqlRuntime'
import { persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'

const NOW = 1_700_000_000_000

function rows(values: readonly (readonly unknown[])[]): SqlRows {
  return Object.assign(Promise.resolve([] as readonly Record<string, unknown>[]), {
    async values() {
      return values
    },
  })
}

function fixture(
  harness: ProviderDatabaseHarness,
  responses: Array<readonly (readonly unknown[])[]>,
) {
  const reads: string[] = []
  const sourceRows = [...responses]
  const executions: Array<{ readonly sql: string; readonly parameters?: readonly unknown[] }> = []
  const run = (query: string, parameters?: readonly unknown[]) => {
    executions.push({ sql: query, parameters })
    return rows(responses.shift() ?? [])
  }
  const connection: PostgresqlReservedConnection = withNativeTransactions({
    unsafe: run,
    release() {},
  })
  const pool: PostgresqlPool = {
    async reserve() {
      return connection
    },
    unsafe: run,
    async close() {},
  }
  const runtime: PostgresqlDatabaseRuntime = {
    provider: 'postgresql',
    generationId: 'dbg_code_metrics_pg',
    async health() {
      throw new Error('not used')
    },
    async readiness() {
      throw new Error('not used')
    },
    async acquireMigrationAdvisoryLock() {
      throw new Error('not used')
    },
    providerPool: () => pool,
    async close() {},
  }
  return {
    query: historyProjectionParity(
      'metrics',
      sourceRows,
      createEpoch1HistoryQueries(
        createPostgresqlDatabaseClient(runtime, { liveSchema: persistenceSchemaBinding }),
      ).metrics,
      harness,
      reads,
    ),
    reads,
  }
}

describeEachProvider('RFC-349 durable code metrics adapter parity', (harness) => {
  test('preserves adoption disagreements and run outcomes through PostgreSQL rows', async () => {
    const fake = fixture(harness, [
      [
        ['mr-review', NOW, NOW],
        ['mr-review', null, NOW],
        ['ci-fix', NOW, null],
        ['ci-fix', null, null],
      ],
      [
        ['mr-review', 'published', NOW, 2],
        ['mr-review', 'failed', NOW, 1],
        ['ci-fix', null, NOW, 1],
        ['ci-fix', null, null, 1],
      ],
    ])

    await expect(fake.query.summary({ now: NOW })).resolves.toEqual({
      windowMs: DEFAULT_METRICS_WINDOW_MS,
      adoption: [
        {
          capability: 'ci-fix',
          published: 2,
          adopted: 0,
          quietFix: 0,
          disagreed: 1,
          outstanding: 1,
        },
        {
          capability: 'mr-review',
          published: 2,
          adopted: 1,
          quietFix: 1,
          disagreed: 0,
          outstanding: 0,
        },
      ],
      runs: [
        {
          capability: 'ci-fix',
          rounds: 2,
          published: 0,
          failed: 0,
          awaiting: 0,
          incomplete: 1,
        },
        {
          capability: 'mr-review',
          rounds: 3,
          published: 2,
          failed: 1,
          awaiting: 0,
          incomplete: 0,
        },
      ],
    })

    expect(fake.reads).toEqual([
      'code_history_metric_totals',
      'code_history_metric_prefixes',
      'code_history_metric_prefixes',
    ])
  })

  test('keeps an explicit window and empty result shape', async () => {
    const fake = fixture(harness, [[], []])

    await expect(fake.query.summary({ now: NOW, windowMs: 60_000 })).resolves.toEqual({
      windowMs: 60_000,
      adoption: [],
      runs: [],
    })
    expect(fake.reads).toEqual(['code_history_metric_totals'])
  })
})
