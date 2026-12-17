// RFC-714 design §0 第 3 条, proposal §5 — what the Settings page shows of an instant rollback after cutover.
//
// After cutover the rollback stays available until the first business write, finalize or a daemon restart; the page says
// so beside the eligible status. A refused rollback answers 409 with a reason (not eligible, restart required, the run
// still settling) and a freeze that ran out of time 503 — each is a localized error in both locales (before RFC-714 each
// was a 500 `internal-error`). The new application work kinds of a freeze's in-flight detail are localized too.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, test, vi } from 'vitest'
import {
  DEFAULT_CONFIG,
  type DatabaseMigrationStatusView,
  type DatabaseRuntimeOverview,
} from '@agent-workflow/shared'
import i18n from '../src/i18n'
import { api, ApiError } from '../src/api/client'
import { resolveApiError } from '../src/i18n/errors'
import { DatabaseMigrationSection } from '../src/components/settings/DatabaseMigrationSection'

afterEach(async () => {
  vi.restoreAllMocks()
  await i18n.changeLanguage('zh-CN')
})

const overview: DatabaseRuntimeOverview = {
  provider: 'postgresql',
  generationId: 'dbg_pg_settings0714',
  schemaDigest: `sha256:${'a'.repeat(64)}`,
  databaseFingerprint: 'pg:fixture',
  serverVersion: 'PostgreSQL 17',
  operationId: 'dbm_settings0714',
  target: null,
  source: { databaseFingerprint: 'sqlite:fixture', fileBytes: 4096, totalRows: 12 },
  tableCounts: { source: 184, active: 178, archiveOnly: 6 },
}

function operation(
  rollback: DatabaseMigrationStatusView['rollback'],
  phase: DatabaseMigrationStatusView['phase'] = 'accepting-writes',
): DatabaseMigrationStatusView {
  return {
    operationId: 'dbm_settings0714',
    revision: 9,
    phase,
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
      tablesCompleted: 184,
      tablesTotal: 184,
      rowsCopied: 12,
      bytesCopied: 4096,
      lastMigrationKey: [],
    },
    failure: null,
    cancelEligible: false,
    resumeEligible: false,
    rollback,
    firstLiveWriteAt: null,
    rolledBackAt: null,
    rollbackReceiptDigest: null,
    createdAt: 1,
    updatedAt: 2,
  }
}

function renderWith(view: DatabaseMigrationStatusView) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
  })
  client.setQueryData(['database-runtime-overview'], overview)
  client.setQueryData(['database-migrations'], { operations: [view] })
  return render(
    <QueryClientProvider client={client}>
      <DatabaseMigrationSection config={DEFAULT_CONFIG} />
    </QueryClientProvider>,
  )
}

describe('RFC-714 the rollback window after cutover', () => {
  test('an eligible rollback after cutover explains how long the window stays open (both locales)', async () => {
    for (const locale of ['zh-CN', 'en-US'] as const) {
      await i18n.changeLanguage(locale)
      const view = renderWith(operation({ eligible: true, reason: 'target-has-no-live-write' }))
      const hint = view.getByTestId('database-migration-rollback-window').textContent ?? ''
      expect(hint).toBe(i18n.t('settings.database.rollbackWindowHint'))
      expect(hint).not.toContain('rollbackWindowHint')
      view.unmount()
    }
  })

  test('no window hint once the rollback is closed, or before cutover', () => {
    const closed = renderWith(operation({ eligible: false, reason: 'reverse-migration-required' }))
    expect(closed.queryByTestId('database-migration-rollback-window')).toBeNull()
    closed.unmount()
    const switching = renderWith(
      operation({ eligible: true, reason: 'target-has-no-live-write' }, 'health-checked'),
    )
    expect(switching.queryByTestId('database-migration-rollback-window')).toBeNull()
  })
})

describe('RFC-714 a refused rollback is a localized error', () => {
  const CODES = [
    'database-migration-rollback-not-eligible',
    'database-migration-rollback-restart-required',
    'database-migration-operation-busy',
    'database-migration-finalize-not-ready',
    'database-admission-drain-timeout',
    'database-admission-pause-timeout',
    'database-admission-recovering',
  ] as const

  test('every refusal code has its own message in both locales', async () => {
    for (const locale of ['zh-CN', 'en-US'] as const) {
      await i18n.changeLanguage(locale)
      for (const code of CODES) {
        const resolved = resolveApiError(
          new ApiError(code === 'database-admission-drain-timeout' ? 503 : 409, code, 'raw', {
            reason: 'reverse-migration-required',
          }),
        )
        expect(resolved.matched, `${locale} ${code}`).toBe('exact')
        expect(resolved.title).not.toContain(code)
      }
    }
    // The reason is the status panel's to explain, localized (implementation gate: the message used to print the raw
    // reason code).
    for (const locale of ['zh-CN', 'en-US'] as const) {
      await i18n.changeLanguage(locale)
      expect(
        resolveApiError(
          new ApiError(409, 'database-migration-rollback-not-eligible', 'raw', {
            reason: 'reverse-migration-required',
          }),
        ).title,
      ).not.toContain('reverse-migration-required')
    }
    await i18n.changeLanguage('en-US')
    expect(
      resolveApiError(new ApiError(409, 'database-migration-rollback-restart-required', 'raw'))
        .hint,
    ).toContain('agent-workflow db migration rollback')
  })

  test('a refused rollback re-reads the status, whose reason may have changed (implementation gate)', async () => {
    await i18n.changeLanguage('en-US')
    const view = operation({ eligible: true, reason: 'target-has-no-live-write' })
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
    })
    client.setQueryData(['database-runtime-overview'], overview)
    client.setQueryData(['database-migrations'], { operations: [view] })
    const invalidated: unknown[] = []
    const invalidate = client.invalidateQueries.bind(client)
    vi.spyOn(client, 'invalidateQueries').mockImplementation((filters, options) => {
      invalidated.push(filters?.queryKey)
      return invalidate(filters, options)
    })
    vi.spyOn(api, 'get').mockImplementation((async (path: string) =>
      path === '/api/database' ? overview : { operations: [view] }) as never)
    const post = vi.spyOn(api, 'post').mockRejectedValue(
      new ApiError(409, 'database-migration-rollback-not-eligible', 'raw', {
        reason: 'reverse-migration-required',
      }),
    )
    const rendered = render(
      <QueryClientProvider client={client}>
        <DatabaseMigrationSection config={DEFAULT_CONFIG} />
      </QueryClientProvider>,
    )
    fireEvent.click(rendered.getByRole('button', { name: 'Roll back to SQLite' }))
    fireEvent.click(await rendered.findByRole('button', { name: 'Confirm' }))
    await waitFor(() => expect(invalidated).toContainEqual(['database-migrations']))
    expect(post).toHaveBeenCalledWith('/api/database/migrations/dbm_settings0714/rollback')
    expect(
      (await rendered.findAllByText(/Instant rollback is no longer possible/)).length,
    ).toBeGreaterThan(0)
  })

  test('the new in-flight work kinds are localized', async () => {
    for (const locale of ['zh-CN', 'en-US'] as const) {
      await i18n.changeLanguage(locale)
      for (const kind of [
        'mission-drive',
        'mission-terminal-observation',
        'action-terminal-watch',
        'mission-wake-sweep',
      ])
        expect(
          i18n.exists(`settings.database.failureInFlight.kinds.${kind}`),
          `${locale} ${kind}`,
        ).toBe(true)
    }
  })
})
