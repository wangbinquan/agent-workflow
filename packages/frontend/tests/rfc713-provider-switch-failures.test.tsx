// RFC-713 design §0 第 4、6 条 — what the user sees of a provider switch's interruptions.
//
// An Intent turn the switch stopped (or refused) settles with `intent-run-provider-switch`: the turn's error explains
// that the database was being switched and that Retry runs it again (it was shown as a bare code before). A migration
// whose freeze timed out shows what was still in flight — business requests, the application work by kind (localized
// kinds, the raw kind for an unknown one) and the background writer the pause waited on — instead of only the
// category and detail code (RFC-712 implementation gate N-2).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render } from '@testing-library/react'
import { afterEach, describe, expect, test } from 'vitest'
import {
  DEFAULT_CONFIG,
  type DatabaseMigrationStatusView,
  type DatabaseRuntimeOverview,
  type IntentTurnDto,
} from '@agent-workflow/shared'
import i18n from '../src/i18n'
import { intentFailureDiagnostic } from '../src/lib/intent-failure-diagnostic'
import { DatabaseMigrationSection } from '../src/components/settings/DatabaseMigrationSection'

afterEach(async () => {
  await i18n.changeLanguage('zh-CN')
})

function errorTurn(code: string): IntentTurnDto {
  return {
    id: 'turn-1',
    seq: 2,
    role: 'agent',
    kind: 'error',
    content: { code },
    contextRevision: 0,
    runMeta: null,
    scratchRetained: false,
    execution: null,
    createdAt: 1,
  } as IntentTurnDto
}

describe('RFC-713 an Intent turn a provider switch stopped', () => {
  test('is explained, in both locales, with the Retry advice', async () => {
    for (const locale of ['zh-CN', 'en-US'] as const) {
      await i18n.changeLanguage(locale)
      const diagnostic = intentFailureDiagnostic(
        errorTurn('intent-run-provider-switch'),
        i18n.t.bind(i18n),
      )
      expect(diagnostic.title).not.toContain('failureDiagnostic')
      expect(diagnostic.title).not.toBe('intent-run-provider-switch')
      expect(diagnostic.suggestion).not.toBe(i18n.t('intent.failureDiagnostic.genericSuggestion'))
      expect(diagnostic.suggestion.length).toBeGreaterThan(20)
    }
    await i18n.changeLanguage('en-US')
    expect(
      intentFailureDiagnostic(errorTurn('intent-run-provider-switch'), i18n.t.bind(i18n)).title,
    ).toContain('database switch')
  })

  test('other codes keep the generic diagnosis', async () => {
    await i18n.changeLanguage('zh-CN')
    const diagnostic = intentFailureDiagnostic(errorTurn('intent-run-aborted'), i18n.t.bind(i18n))
    expect(diagnostic.title).toBe('intent-run-aborted')
    expect(diagnostic.suggestion).toBe(i18n.t('intent.failureDiagnostic.genericSuggestion'))
  })
})

const overview: DatabaseRuntimeOverview = {
  provider: 'sqlite',
  generationId: 'dbg_legacy_sqlite',
  schemaDigest: `sha256:${'a'.repeat(64)}`,
  databaseFingerprint: 'sqlite:fixture',
  serverVersion: null,
  operationId: null,
  target: null,
  source: { databaseFingerprint: 'sqlite:fixture', fileBytes: 4096, totalRows: 12345 },
  tableCounts: { source: 184, active: 178, archiveOnly: 6 },
}

function failedOperation(
  failure: DatabaseMigrationStatusView['failure'],
): DatabaseMigrationStatusView {
  return {
    operationId: 'dbm_settings_operation_0713',
    revision: 3,
    phase: 'preflighted',
    sourceGenerationId: 'dbg_legacy_sqlite',
    targetProvider: 'postgresql',
    targetUrlEnv: 'AGENT_WORKFLOW_DATABASE_URL',
    target: {
      provider: 'postgresql',
      urlEnv: 'AGENT_WORKFLOW_DATABASE_URL',
      poolMax: 16,
      connectTimeoutMs: 10_000,
      statementTimeoutMs: 60_000,
      idleTimeoutMs: 30_000,
    },
    targetDatabaseFingerprint: 'pg:fixture',
    tableCounts: overview.tableCounts,
    progress: {
      table: null,
      chunk: 0,
      tablesCompleted: 0,
      tablesTotal: 184,
      rowsCopied: 0,
      bytesCopied: 0,
      lastMigrationKey: [],
    },
    failure,
    cancelEligible: true,
    resumeEligible: true,
    rollback: { eligible: false, reason: 'pointer-not-switched' },
    firstLiveWriteAt: null,
    rolledBackAt: null,
    rollbackReceiptDigest: null,
    createdAt: 1,
    updatedAt: 2,
  }
}

function renderWith(operation: DatabaseMigrationStatusView) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
  })
  client.setQueryData(['database-runtime-overview'], overview)
  client.setQueryData(['database-migrations'], { operations: [operation] })
  return render(
    <QueryClientProvider client={client}>
      <DatabaseMigrationSection config={DEFAULT_CONFIG} />
    </QueryClientProvider>,
  )
}

const FAILURE = {
  phase: 'preflighted',
  category: 'drain-timeout',
  detailCode: 'database-admission-drain-timeout',
  retryable: true,
  failedAt: 10,
  retryCount: 0,
  nextRetryAt: 11,
}

describe('RFC-713 the Settings page shows what held the freeze up', () => {
  test('a drain timeout lists the business requests and the application work by localized kind', async () => {
    await i18n.changeLanguage('zh-CN')
    const view = renderWith(
      failedOperation({
        ...FAILURE,
        inFlight: {
          businessRequests: 2,
          applicationWork: { 'intent-turn': 1, 'future-kind': 3 },
          backgroundWriters: [],
        },
      }),
    )
    const detail = view.getByTestId('database-migration-failure-in-flight').textContent ?? ''
    expect(detail).toContain('2')
    expect(detail).toContain('意图轮次 × 1')
    // An unknown kind keeps its raw name.
    expect(detail).toContain('future-kind × 3')
    expect(view.getByTestId('database-migration-operation').textContent).toContain(
      'database-admission-drain-timeout',
    )
  })

  test('a pause timeout names the background writer it waited on (en-US)', async () => {
    await i18n.changeLanguage('en-US')
    const view = renderWith(
      failedOperation({
        ...FAILURE,
        detailCode: 'database-admission-pause-timeout',
        inFlight: {
          businessRequests: 0,
          applicationWork: {},
          backgroundWriters: ['memory-distill'],
        },
      }),
    )
    const detail = view.getByTestId('database-migration-failure-in-flight').textContent ?? ''
    expect(detail).toContain('memory-distill')
    expect(detail).toContain('Background tasks still stopping')
    expect(detail).toContain('None')
  })

  test('a failure without a recorded detail shows the code only', () => {
    const view = renderWith(failedOperation(FAILURE))
    expect(view.queryByTestId('database-migration-failure-in-flight')).toBeNull()
    expect(view.getByTestId('database-migration-operation').textContent).toContain('drain-timeout')
  })
})
