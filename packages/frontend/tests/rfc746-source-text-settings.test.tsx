// RFC-746 D4 — the move to PostgreSQL stops at a text PostgreSQL cannot store (NUL, U+0000). It used to stop in the middle
// of the copy with nothing but `22021`; now the page lists the rows before anything starts. These cases hold the page to it:
//  - table, key and column of every row are readable (the character itself would show nothing, so it is drawn as ␀);
//  - Start waits for the choice to replace, and stays closed while a row of the list cannot be replaced;
//  - the choice reaches the daemon, belongs to the rows that were listed, and is never sent when nothing was found;
//  - a refused start, a failed row and a finished move with replaced rows each say what happened.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, test, vi } from 'vitest'
import {
  DEFAULT_CONFIG,
  type DatabaseMigrationPreflightView,
  type DatabaseMigrationSourceText,
  type DatabaseMigrationStatusView,
  type DatabaseRuntimeOverview,
} from '@agent-workflow/shared'
import i18n from '../src/i18n'
import { api, ApiError } from '../src/api/client'
import { resolveApiError } from '../src/i18n/errors'
import {
  DatabaseMigrationSection,
  availableDatabaseMigrationArtifacts,
} from '../src/components/settings/DatabaseMigrationSection'

afterEach(async () => {
  vi.restoreAllMocks()
  await i18n.changeLanguage('zh-CN')
})

const tableCounts = { source: 184, active: 178, archiveOnly: 6 }
const target = {
  provider: 'postgresql' as const,
  urlEnv: 'AGENT_WORKFLOW_DATABASE_URL',
  poolMax: 16,
  connectTimeoutMs: 10_000,
  statementTimeoutMs: 60_000,
  idleTimeoutMs: 30_000,
}

const overview: DatabaseRuntimeOverview = {
  provider: 'sqlite',
  generationId: 'dbg_legacy_sqlite',
  schemaDigest: `sha256:${'a'.repeat(64)}`,
  databaseFingerprint: 'sqlite:fixture',
  serverVersion: null,
  operationId: null,
  target: null,
  source: { databaseFingerprint: 'sqlite:fixture', fileBytes: 4096, totalRows: 12345 },
  tableCounts,
}

const preflight = (sourceText: DatabaseMigrationSourceText): DatabaseMigrationPreflightView => ({
  ok: true,
  databaseFingerprint: 'pg:fixture',
  serverMajor: 17,
  serverVersionNum: 170_000,
  serverEncoding: 'UTF8',
  timezone: 'UTC',
  databaseBytes: 8_192,
  targetState: 'empty',
  applicationTableCount: 0,
  metadataTableCount: 0,
  sourceDatabaseFingerprint: 'sqlite:fixture',
  sourceBytes: 4_096,
  sourceRows: 12_345,
  tableCounts,
  sourceText,
})

const NOTHING: DatabaseMigrationSourceText = { rowCount: 0, fixedRowCount: 0, rows: [] }
const REPLACEABLE: DatabaseMigrationSourceText = {
  rowCount: 2,
  fixedRowCount: 0,
  rows: [
    {
      table: 'node_run_outputs',
      key: ['run-1', 'por\0t'],
      columns: ['port_name'],
      replaceable: true,
    },
    { table: 'node_run_events', key: ['41'], columns: ['payload'], replaceable: true },
  ],
}
const PARTLY_FIXED: DatabaseMigrationSourceText = {
  rowCount: 2,
  fixedRowCount: 1,
  rows: [
    { table: 'agents', key: ['agent-1'], columns: ['body_md'], replaceable: false },
    { table: 'node_run_events', key: ['41'], columns: ['payload'], replaceable: true },
  ],
}

function operation(over: Partial<DatabaseMigrationStatusView> = {}): DatabaseMigrationStatusView {
  return {
    operationId: 'dbm_settings0746',
    revision: 4,
    phase: 'copying',
    sourceGenerationId: 'dbg_legacy_sqlite',
    targetProvider: 'postgresql',
    targetUrlEnv: target.urlEnv,
    target,
    targetDatabaseFingerprint: 'pg:fixture',
    tableCounts,
    progress: {
      table: null,
      chunk: 0,
      tablesCompleted: 0,
      tablesTotal: 184,
      rowsCopied: 0,
      bytesCopied: 0,
      lastMigrationKey: [],
    },
    failure: null,
    cancelEligible: true,
    resumeEligible: true,
    rollback: { eligible: false, reason: 'pointer-not-switched' },
    firstLiveWriteAt: null,
    rolledBackAt: null,
    rollbackReceiptDigest: null,
    createdAt: 1,
    updatedAt: 2,
    ...over,
  }
}

function renderSection(operations: readonly DatabaseMigrationStatusView[] = []) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
  })
  client.setQueryData(['database-runtime-overview'], overview)
  client.setQueryData(['database-migrations'], { operations })
  return render(
    <QueryClientProvider client={client}>
      <DatabaseMigrationSection config={DEFAULT_CONFIG} />
    </QueryClientProvider>,
  )
}

type Section = ReturnType<typeof renderSection>

/** Answers the two posts of the page; every preflight takes the next answer, the last one again and again. */
function daemon(...answers: readonly DatabaseMigrationSourceText[]) {
  const starts: unknown[] = []
  let asked = 0
  vi.spyOn(api, 'get').mockImplementation((async (path: string) =>
    path === '/api/database' ? overview : { operations: [] }) as never)
  vi.spyOn(api, 'post').mockImplementation((async (path: string, body: unknown) => {
    if (path.endsWith('/preflight'))
      return preflight(answers[Math.min(asked++, answers.length - 1)]!)
    starts.push(body)
    return operation()
  }) as never)
  return { starts }
}

const startButton = (view: Section) => view.getByRole('button', { name: 'Detect and migrate' })

async function testTarget(view: Section) {
  fireEvent.click(view.getByRole('button', { name: 'Test target' }))
  await view.findByText('Target preflight passed')
}

async function start(view: Section) {
  fireEvent.click(startButton(view))
  fireEvent.change(await view.findByTestId('confirm-input'), { target: { value: 'MIGRATE' } })
  fireEvent.click(view.getByRole('button', { name: 'Confirm' }))
}

describe('RFC-746 rows PostgreSQL cannot store are listed before the move', () => {
  test('table, key and column of each row are shown, and Start waits for the choice', async () => {
    await i18n.changeLanguage('en-US')
    const { starts } = daemon(REPLACEABLE)
    const view = renderSection()
    await testTarget(view)

    expect(view.getByTestId('database-migration-source-text').textContent).toBe(
      '2 rows hold a character that PostgreSQL cannot store (usually the invisible NUL)',
    )
    const rows = within(view.getByRole('table')).getAllByRole('row').slice(1)
    expect(
      rows.map((row) =>
        within(row)
          .getAllByRole('cell')
          .map((cell) => cell.textContent),
      ),
    ).toEqual([
      ['node_run_outputs', 'run-1, por␀t', 'port_name'],
      ['node_run_events', '41', 'payload'],
    ])
    expect(view.queryByText(/First 50 rows/)).toBeNull()

    expect(startButton(view)).toHaveProperty('disabled', true)
    fireEvent.click(
      view.getByRole('checkbox', {
        name: 'Replace these characters with � in the copy (the original database stays as it is)',
      }),
    )
    expect(startButton(view)).toHaveProperty('disabled', false)
    await start(view)
    await waitFor(() => expect(starts).toHaveLength(1))
    expect(starts[0]).toMatchObject({ target, replaceNul: true })
  })

  test('the choice belongs to the rows that were listed: testing the target again clears it', async () => {
    await i18n.changeLanguage('en-US')
    daemon(REPLACEABLE)
    const view = renderSection()
    await testTarget(view)
    fireEvent.click(view.getByTestId('database-migration-replace-nul'))
    expect(startButton(view)).toHaveProperty('disabled', false)

    await testTarget(view)
    expect(view.getByTestId('database-migration-replace-nul')).toHaveProperty('checked', false)
    expect(startButton(view)).toHaveProperty('disabled', true)
  })

  test('once the rows are changed on their page nothing is asked, and the start carries no choice', async () => {
    await i18n.changeLanguage('en-US')
    const { starts } = daemon(REPLACEABLE, NOTHING)
    const view = renderSection()
    await testTarget(view)
    fireEvent.click(view.getByTestId('database-migration-replace-nul'))

    fireEvent.click(view.getByRole('button', { name: 'Test target' }))
    await waitFor(() => expect(view.queryByTestId('database-migration-source-text')).toBeNull())
    await view.findByText('Target preflight passed')
    expect(view.queryByTestId('database-migration-replace-nul')).toBeNull()
    await start(view)
    await waitFor(() => expect(starts).toHaveLength(1))
    expect(starts[0]).not.toHaveProperty('replaceNul')
  })

  test('a row that cannot be replaced says so, and Start stays closed with the choice as well', async () => {
    await i18n.changeLanguage('en-US')
    daemon(PARTLY_FIXED)
    const view = renderSection()
    await testTarget(view)

    expect(view.getByTestId('database-migration-source-text').textContent).toContain(
      'Change the rows marked “Cannot be replaced” on their page first, then move.',
    )
    const rows = within(view.getByRole('table')).getAllByRole('row').slice(1)
    expect(rows.map((row) => within(row).getAllByRole('cell').at(-1)!.textContent)).toEqual([
      'Cannot be replaced: change it on its page first',
      '',
    ])
    expect(startButton(view)).toHaveProperty('disabled', true)
    fireEvent.click(view.getByTestId('database-migration-replace-nul'))
    expect(startButton(view)).toHaveProperty('disabled', true)
  })

  test('a list that was cut says where all of it is', async () => {
    await i18n.changeLanguage('zh-CN')
    daemon({ ...REPLACEABLE, rowCount: 73 })
    const view = renderSection()
    fireEvent.click(view.getByRole('button', { name: '检测目标' }))
    expect((await view.findByTestId('database-migration-source-text')).textContent).toBe(
      '有 73 行文本含有 PostgreSQL 存不下的字符（多半是看不见的 NUL）',
    )
    // The whole command: without its target it only answers that one is missing.
    expect(
      view.getByText(
        '只列前 50 行，全部见 `agent-workflow db preflight --to postgresql --url-env AGENT_WORKFLOW_DATABASE_URL --json`',
      ),
    ).toBeTruthy()
  })
})

describe('RFC-746 a start, a row or a finished move that met such a text', () => {
  test('a refused start says how many rows there are, that nothing started and how to see them', async () => {
    const refusal = new ApiError(409, 'database-migration-source-text', 'raw', {
      count: 3,
      fixedRowCount: 0,
      rows: REPLACEABLE.rows,
    })
    await i18n.changeLanguage('zh-CN')
    expect(resolveApiError(refusal)).toMatchObject({
      matched: 'exact',
      title: '有 3 行文本含有 PostgreSQL 存不下的字符（多半是看不见的 NUL），搬迁还没有开始。',
      hint: '再点一次“检测目标”，会列出是哪些行。',
    })
    await i18n.changeLanguage('en-US')
    expect(resolveApiError(refusal)).toMatchObject({
      matched: 'exact',
      title:
        '3 rows hold a character that PostgreSQL cannot store (usually the invisible NUL). The move has not started.',
      hint: 'Press “Test target” again to list these rows.',
    })
  })

  test('a move that stopped at such a row names its table, key and columns', async () => {
    await i18n.changeLanguage('en-US')
    const view = renderSection([
      operation({
        failure: {
          phase: 'copying',
          category: 'source-codec',
          detailCode: 'source-codec-text-nul',
          retryable: false,
          failedAt: 10,
          retryCount: 0,
          nextRetryAt: null,
          sourceText: { table: 'node_run_events', key: ['4\x001'], columns: ['payload', 'kind'] },
        },
      }),
    ])
    expect(view.getByTestId('database-migration-operation').textContent).toContain(
      'source-codec-text-nul',
    )
    const row = view.getByTestId('database-migration-failure-source-text')
    expect([...row.querySelectorAll('dd')].map((value) => value.textContent)).toEqual([
      'node_run_events',
      '4␀1',
      'payload, kind',
    ])
  })

  test('a finished move says how many rows were changed and offers the list', async () => {
    await i18n.changeLanguage('zh-CN')
    const done = operation({ phase: 'accepting-writes', replacedRows: 7, cancelEligible: false })
    const getBlob = vi.spyOn(api, 'getBlob').mockResolvedValue(new Blob(['{}']))
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:replaced-rows')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
    const view = renderSection([done])
    expect(view.getByTestId('database-migration-replaced-rows').textContent).toBe(
      '换了 7 行：PostgreSQL 存不下的字符，在搬过去的那份里写成 �；原库没有变。',
    )
    fireEvent.click(view.getByRole('button', { name: '下载换过的行的清单' }))
    await waitFor(() => expect(getBlob).toHaveBeenCalledTimes(1))
    expect(getBlob.mock.calls[0]![0]).toBe(
      '/api/database/migrations/dbm_settings0746/artifacts/text-replacements',
    )
  })

  test('a move that replaced nothing offers no list', () => {
    const done = operation({ phase: 'finalized' })
    expect(availableDatabaseMigrationArtifacts(done)).not.toContain('text-replacements')
    expect(availableDatabaseMigrationArtifacts({ ...done, replacedRows: 1 })).toContain(
      'text-replacements',
    )
    const view = renderSection([done])
    expect(view.queryByTestId('database-migration-replaced-rows')).toBeNull()
  })
})
