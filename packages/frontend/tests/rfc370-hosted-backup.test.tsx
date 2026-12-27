import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { HostedBackupCatalog, HostedBackupVerification } from '@agent-workflow/shared'
import { HostedBackupCard } from '../src/components/settings/HostedBackupCard'
import { meQueryOptions, type MeResponse } from '../src/hooks/useActor'
import { ExecutionStatusContext } from '../src/hooks/useExecutionAvailability'
import i18n from '../src/i18n'
import { setBaseUrl, setToken } from '../src/stores/auth'
import { askAccountAgain } from './helpers/accountAnswer'

const actor: MeResponse = {
  user: { id: 'admin', username: 'admin', displayName: 'Admin', role: 'admin', status: 'active' },
  profile: {
    displayName: 'Admin',
    gitName: 'Admin',
    email: '',
    gitCommitIdentity: { name: 'Admin', email: 'admin@example.test' },
  },
  source: 'session',
  permissions: ['backup:run'],
  linkedIdentities: [],
  pats: [],
}
const backupId = '01a13e6d-3e00-7000-9e3c-000000000001'
const deletableId = '01a13e6d-3e00-7000-9e3c-000000000002'
const failedId = '01a13e6d-3e00-7000-9e3c-000000000003'
const protectedCatalog: HostedBackupCatalog = {
  backups: [
    {
      id: backupId,
      kind: 'manual',
      state: 'ready',
      createdAt: 1,
      sizeBytes: 1024,
      protected: true,
    },
  ],
  hasMore: false,
}
// RFC-718: a deletable completed backup, the protected restore source and a failed attempt.
const mixedCatalog: HostedBackupCatalog = {
  backups: [
    {
      id: deletableId,
      kind: 'scheduled',
      state: 'ready',
      createdAt: 3,
      sizeBytes: 3 * 1024 * 1024,
      protected: false,
    },
    ...protectedCatalog.backups,
    {
      id: failedId,
      kind: 'manual',
      state: 'failed',
      createdAt: 0,
      sizeBytes: null,
      protected: false,
    },
  ],
  hasMore: false,
}
let catalog: HostedBackupCatalog
const verification: HostedBackupVerification = {
  backupId,
  verifiedAt: 2,
  reference: 'aw-object:v2:database-backup:verified-reference',
  schemaDigest: `sha256:${'a'.repeat(64)}`,
  sourceGenerationId: 'dbg_hosted',
  sizeBytes: 2 * 1024 * 1024,
  workflows: 2,
  skills: 1,
}
let client: QueryClient
let currentActor: MeResponse
let calls: { path: string; method: string; body: unknown }[]
let failVerification: false | 'backup-archive-unavailable' | 'backup-archive-damaged' = false
let failDelete: string | null = null
beforeEach(async () => {
  await i18n.changeLanguage('en-US')
  setBaseUrl(`http://backup-${crypto.randomUUID()}.test`)
  setToken('backup-token')
  client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  currentActor = actor
  client.setQueryData(meQueryOptions('backup-token').queryKey, actor)
  calls = []
  catalog = protectedCatalog
  failVerification = false
  failDelete = null
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const path = new URL(String(input)).pathname
    const method = init?.method ?? 'GET'
    if (path === '/api/me') return Response.json(currentActor)
    calls.push({ path, method, body: init?.body ? JSON.parse(String(init.body)) : null })
    if (path === '/api/backup')
      return Response.json(method === 'POST' ? { path: 'new-reference', sizeBytes: 1 } : catalog)
    if (path === `/api/backup/${backupId}/verify`)
      return failVerification
        ? Response.json(
            { ok: false, code: failVerification, message: 'object digest mismatch' },
            { status: 409 },
          )
        : Response.json(verification)
    if (method === 'DELETE' && path.startsWith('/api/backup/')) {
      const id = path.slice('/api/backup/'.length)
      if (failDelete !== null)
        return Response.json({ ok: false, code: failDelete, message: 'refused' }, { status: 409 })
      catalog = {
        ...catalog,
        backups: catalog.backups.map((row) =>
          row.id === id ? { ...row, state: 'released' as const } : row,
        ),
      }
      return Response.json({ backupId: id, state: 'released' })
    }
    throw new Error(`unexpected ${path}`)
  })
})
afterEach(() => {
  cleanup()
  client.clear()
  vi.restoreAllMocks()
})
async function show(standby = false, canRun = true, expectContent = true) {
  render(
    <QueryClientProvider client={client}>
      <ExecutionStatusContext.Provider
        value={{ mode: 'crewstation', state: standby ? 'standby' : 'active', reason: null }}
      >
        <HostedBackupCard canRun={canRun} />
      </ExecutionStatusContext.Provider>
    </QueryClientProvider>,
  )
  if (canRun && expectContent) await screen.findByText(i18n.t('hostedBackup.protected'))
}

// RFC-370 v3 V5: a hosted backup is a database archive; workspaces are not part
// of it (C10), and verification is the catalog plus an archive existence check.
test.each(['en-US', 'zh-CN'])(
  'verified details show the restore reference, archive size and platform restore steps (%s)',
  async (language) => {
    await i18n.changeLanguage(language)
    await show()
    expect(screen.getByText(i18n.t('hostedBackup.databaseOnly'))).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: i18n.t('hostedBackup.verify') }))
    await screen.findByText(i18n.t('hostedBackup.verified'))
    expect(screen.getByRole('textbox', { name: i18n.t('hostedBackup.reference') })).toHaveProperty(
      'value',
      verification.reference,
    )
    expect(
      screen.getByText(i18n.t('hostedBackup.counts', { workflows: 2, skills: 1, size: '2.00 MB' })),
    ).toBeTruthy()
    expect(screen.getByText(i18n.t('hostedBackup.restoreStep3'))).toBeTruthy()
    expect(calls.some((call) => call.path.startsWith('/api/restore'))).toBe(false)
  },
)

test('standby disables creation but allows verification, and failed verification exposes no restore reference', async () => {
  failVerification = 'backup-archive-unavailable'
  await show(true)
  expect(screen.getByRole('button', { name: i18n.t('hostedBackup.create') })).toHaveProperty(
    'disabled',
    true,
  )
  fireEvent.click(screen.getByRole('button', { name: i18n.t('hostedBackup.verify') }))
  await screen.findByText(i18n.t('errors.backup-archive-unavailable'))
  expect(screen.queryByRole('textbox', { name: i18n.t('hostedBackup.reference') })).toBeNull()
  expect(calls.some((call) => call.path === '/api/backup' && call.method === 'POST')).toBe(false)
})

test('a hosted backup never asks for workspace files', async () => {
  await show()
  expect(screen.queryByRole('checkbox')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: i18n.t('hostedBackup.create') }))
  await waitFor(() =>
    expect(calls.find((call) => call.method === 'POST')).toMatchObject({
      path: '/api/backup',
      body: { includeWorktrees: false },
    }),
  )
})

test('asking for the account again keeps the list; a verification started meanwhile waits for the answer', async () => {
  await show()
  const asked = await askAccountAgain(client)
  expect(screen.getByText(i18n.t('hostedBackup.protected'))).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: i18n.t('hostedBackup.verify') }))
  await act(async () => new Promise((later) => setTimeout(later, 20)))
  expect(calls.filter((call) => call.method === 'POST')).toEqual([])
  await asked.answer(actor)
  await screen.findByText(i18n.t('hostedBackup.verified'))
  expect(calls.filter((call) => call.method === 'POST')).toHaveLength(1)
})

test('missing backup permission prevents queries and all actions', async () => {
  currentActor = { ...actor, permissions: [] }
  client.setQueryData(meQueryOptions('backup-token').queryKey, currentActor)
  await show(false, true, false)
  expect(screen.queryByText(i18n.t('hostedBackup.title'))).toBeNull()
  expect(calls).toEqual([])
})

// RFC-718 (b): the verify downloads and reads the archive back; a damaged archive has its own outcome.
test('a damaged archive is reported as damaged and exposes no restore reference', async () => {
  // The outcome has its own message in both languages (not the key echoed back).
  for (const language of ['en-US', 'zh-CN'])
    for (const key of ['errors.backup-archive-damaged', 'errors.backup-restore-source-protected'])
      expect(i18n.exists(key, { lng: language })).toBe(true)
  failVerification = 'backup-archive-damaged'
  await show()
  fireEvent.click(screen.getByRole('button', { name: i18n.t('hostedBackup.verify') }))
  await screen.findByText(i18n.t('errors.backup-archive-damaged'))
  expect(screen.queryByText(i18n.t('errors.backup-archive-unavailable'))).toBeNull()
  expect(screen.queryByRole('textbox', { name: i18n.t('hostedBackup.reference') })).toBeNull()
})

// RFC-718 (e): only a completed backup that is not the restore source offers Delete; deleting asks first.
test.each(['en-US', 'zh-CN'])(
  'a completed backup that is not the restore source is deleted after a confirmation (%s)',
  async (language) => {
    await i18n.changeLanguage(language)
    catalog = mixedCatalog
    await show()
    const deleteButtons = screen.getAllByRole('button', { name: i18n.t('hostedBackup.delete') })
    expect(deleteButtons).toHaveLength(1)
    const row = deleteButtons[0]!.closest('tr')!
    expect(within(row).getByText(i18n.t('hostedBackup.scheduled'))).toBeTruthy()
    expect(deleteButtons[0]!.className).toContain('btn--danger')
    fireEvent.click(deleteButtons[0]!)
    const dialog = await screen.findByRole('dialog', { name: i18n.t('hostedBackup.deleteTitle') })
    expect(calls.some((call) => call.method === 'DELETE')).toBe(false)
    const confirm = within(dialog).getByRole('button', {
      name: i18n.t('hostedBackup.deleteConfirm'),
    })
    expect(confirm.className).toContain('btn--danger')
    const listsBefore = calls.filter((call) => call.path === '/api/backup').length
    fireEvent.click(confirm)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(calls.filter((call) => call.method === 'DELETE')).toEqual([
      { path: `/api/backup/${deletableId}`, method: 'DELETE', body: null },
    ])
    // The catalog is read again and shows the backup as deleted.
    await waitFor(() =>
      expect(calls.filter((call) => call.path === '/api/backup').length).toBeGreaterThan(
        listsBefore,
      ),
    )
    await screen.findByText(i18n.t('hostedBackup.states.released'))
    expect(screen.queryAllByRole('button', { name: i18n.t('hostedBackup.delete') })).toHaveLength(0)
  },
)

test('cancelling the confirmation deletes nothing', async () => {
  catalog = mixedCatalog
  await show()
  fireEvent.click(screen.getByRole('button', { name: i18n.t('hostedBackup.delete') }))
  const dialog = await screen.findByRole('dialog', { name: i18n.t('hostedBackup.deleteTitle') })
  fireEvent.click(within(dialog).getByRole('button', { name: i18n.t('common.cancel') }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(calls.some((call) => call.method === 'DELETE')).toBe(false)
})

test('a refused delete keeps the confirmation open with the reason', async () => {
  catalog = mixedCatalog
  failDelete = 'backup-restore-source-protected'
  await show()
  fireEvent.click(screen.getByRole('button', { name: i18n.t('hostedBackup.delete') }))
  const dialog = await screen.findByRole('dialog', { name: i18n.t('hostedBackup.deleteTitle') })
  fireEvent.click(
    within(dialog).getByRole('button', { name: i18n.t('hostedBackup.deleteConfirm') }),
  )
  await within(dialog).findByText(i18n.t('errors.backup-restore-source-protected'))
  expect(screen.getByRole('dialog', { name: i18n.t('hostedBackup.deleteTitle') })).toBeTruthy()
})

test('standby disables Delete', async () => {
  catalog = mixedCatalog
  await show(true)
  expect(screen.getByRole('button', { name: i18n.t('hostedBackup.delete') })).toHaveProperty(
    'disabled',
    true,
  )
})
