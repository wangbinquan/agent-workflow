// RFC-213 impl-gate P1-5 — restore staging must be CONFIRMED, VISIBLE and
// CANCELABLE in the Settings backup card.
//
// Locks (review finding: picking a file used to upload+arm a whole-platform
// rollback with ZERO confirmation, and the armed state was invisible and
// could not be canceled):
//   1. Picking a file opens the shared ConfirmDialog and does NOT upload;
//      Cancel closes it with no request; only Confirm fires the POST.
//   2. A non-null GET /api/restore/pending renders a warning banner (staged
//      time + size + restart hint) with a two-click cancel that DELETEs
//      /api/restore/pending and refetches.
//   3. A failed-restore quarantine entry renders (time + error + dir path).
//
// MUTATION CHECK (manually verified while writing): reverting BackupCard's
// onRestoreFile to upload directly reds test 1 (POST fired before any dialog);
// dropping the pending banner JSX reds test 2; dropping the failed banner JSX
// reds test 3.

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { BackupCard } from '../src/routes/settings'
import i18n from '../src/i18n'
import { clearToken, setBaseUrl, setToken } from '../src/stores/auth'

const apiPostMultipart = vi.fn<(path: string, form: FormData) => Promise<unknown>>()
const apiGet = vi.fn<(path: string) => Promise<unknown>>()
const apiDelete = vi.fn<(path: string) => Promise<unknown>>()

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

beforeEach(() => {
  setBaseUrl('http://daemon.test')
  setToken('tok')
  apiPostMultipart.mockReset()
  apiGet.mockReset()
  apiDelete.mockReset()
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input.toString())
    const method = (init?.method ?? 'GET').toUpperCase()
    // A mock may answer with a full Response (RFC-715: the 409 conflict body).
    const respond = (body: unknown) => (body instanceof Response ? body : jsonResponse(body))
    if (method === 'GET') {
      return respond(await apiGet(url.pathname))
    }
    if (method === 'DELETE') {
      return respond(await apiDelete(url.pathname))
    }
    if (method === 'POST' && init?.body instanceof FormData) {
      return respond(await apiPostMultipart(url.pathname, init.body))
    }
    return jsonResponse({})
  })
})

afterEach(() => {
  cleanup()
  clearToken()
  vi.restoreAllMocks()
})

function wrap(children: ReactNode): ReactNode {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return <QueryClientProvider client={qc}>{children}</QueryClientProvider>
}

function pickFile(name = 'backup.tar.gz'): void {
  const input = screen.getByTestId('restore-file-input') as HTMLInputElement
  const file = new File([new Uint8Array([1, 2, 3])], name, { type: 'application/gzip' })
  fireEvent.change(input, { target: { files: [file] } })
}

const EMPTY = { pending: null, failed: [], operation: null }

describe('RFC-213 P1-5 restore confirmation gate', () => {
  test('picking a file opens the confirm dialog without uploading; cancel sends nothing; confirm POSTs', async () => {
    apiGet.mockResolvedValue(EMPTY)
    apiPostMultipart.mockResolvedValue({ status: 'staged' })
    render(wrap(<BackupCard canRun />))

    pickFile()
    const dialog = await screen.findByRole('dialog')
    // The destructive wording (whole-instance rollback) is the dialog body.
    expect(screen.getByText(i18n.t('settings.restoreConfirmTitle'))).toBeTruthy()
    // Nothing uploaded yet — the dialog gates the POST.
    expect(apiPostMultipart).not.toHaveBeenCalled()

    fireEvent.click(within(dialog).getByRole('button', { name: i18n.t('common.cancel') }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(apiPostMultipart).not.toHaveBeenCalled()

    // Re-pick and confirm — only now the multipart POST fires.
    pickFile()
    const dialog2 = await screen.findByRole('dialog')
    fireEvent.click(
      within(dialog2).getByRole('button', { name: i18n.t('settings.restoreConfirmAction') }),
    )
    await waitFor(() => expect(apiPostMultipart).toHaveBeenCalledTimes(1))
    expect(apiPostMultipart.mock.calls[0]![0]).toBe('/api/restore')
    expect(apiPostMultipart.mock.calls[0]![1]).toBeInstanceOf(FormData)
    await screen.findByText(i18n.t('settings.restoreStaged'))
  })
})

describe('RFC-213 P1-5 staged-restore visibility', () => {
  test('a pending restore renders the banner and the two-click cancel DELETEs it', async () => {
    apiGet.mockResolvedValueOnce({
      pending: {
        requestedAt: 1753142400000,
        stagedBytes: 5 * 1024 * 1024,
        noMigrate: false,
        skipIntegrityCheck: false,
      },
      failed: [],
      operation: null,
    })
    apiGet.mockResolvedValue(EMPTY)
    apiDelete.mockResolvedValue({ cleared: true })
    render(wrap(<BackupCard canRun />))

    const banner = await screen.findByTestId('restore-pending-banner')
    expect(banner.textContent).toContain(i18n.t('settings.restorePendingTitle'))
    expect(banner.textContent).toContain('5.00 MB')
    expect(banner.textContent).toContain(new Date(1753142400000).toLocaleString())

    // ConfirmButton: the first click only arms — no DELETE yet.
    const cancel = within(banner).getByRole('button', {
      name: i18n.t('settings.restorePendingCancel'),
    })
    fireEvent.click(cancel)
    expect(apiDelete).not.toHaveBeenCalled()

    fireEvent.click(within(banner).getByRole('button', { name: i18n.t('common.confirmPrompt') }))
    await waitFor(() => expect(apiDelete).toHaveBeenCalledTimes(1))
    expect(apiDelete.mock.calls[0]![0]).toBe('/api/restore/pending')

    // Invalidation refetches (now empty) and the banner disappears.
    await waitFor(() => expect(screen.queryByTestId('restore-pending-banner')).toBeNull())
  })

  test('a failed-restore quarantine entry renders time + error + dir', async () => {
    apiGet.mockResolvedValue({
      pending: null,
      failed: [
        {
          dir: '/home/u/.agent-workflow/.restore-pending.failed-1753000000000',
          failedAt: 1753000000000,
          error: 'integrity check failed: quick_check reported problems',
        },
      ],
      operation: null,
    })
    render(wrap(<BackupCard canRun />))

    const banner = await screen.findByTestId('restore-failed-banner')
    expect(banner.textContent).toContain(i18n.t('settings.restoreFailedTitle'))
    expect(banner.textContent).toContain('integrity check failed: quick_check reported problems')
    expect(banner.textContent).toContain(new Date(1753000000000).toLocaleString())
    expect(banner.textContent).toContain(
      '/home/u/.agent-workflow/.restore-pending.failed-1753000000000',
    )
  })
})

// RFC-715 — locks the restore OPERATION UI: GET /api/restore/pending carries the open (or most recent) restore
// operation; the backup card shows a failed operation with its id, failed step and next commands, names the
// operation in the staged banner, warns when a staged restore was not applied because the generation changed
// (stale binding), announces a recent verified restore, distinguishes an already-restored upload from a staged
// one, and names the open operation when staging meets a 409 `recovery-operation-open`.
//
// MUTATION CHECK (verified while writing): dropping the failed-operation banner JSX reds the first test;
// dropping the `already-restored` branch in confirmRestore reds the upload-outcome test; removing the coded
// legacy-body branch of `extractErrorBody` (api/client.ts) reds the 409 test (the banner falls back to
// errors.http-409 without the operation id).

function operation(overrides: Record<string, unknown> = {}) {
  return {
    operationId: 'dbm_restore_0123456789abcdef0123456789abcdef',
    mode: 'staged',
    provider: 'sqlite',
    phase: 'accepted',
    status: 'open',
    previousGenerationId: 'dbg_previous_generation',
    generationId: 'dbg_restore_0123456789abcdef0123456789abcdef',
    acceptedAt: 1753142400000,
    stagedAt: null,
    replacedAt: null,
    verifiedAt: null,
    endedAt: null,
    endReason: null,
    owner: null,
    failure: null,
    cancelable: true,
    rollbackEligible: false,
    guidance: null,
    ...overrides,
  }
}

const GUIDANCE =
  'restore operation dbm_restore_0123456789abcdef0123456789abcdef (staged, sqlite) is open at phase accepted\n' +
  '  status:   agent-workflow restore status\n' +
  '  resume:   agent-workflow restore resume dbm_restore_0123456789abcdef0123456789abcdef\n' +
  '  cancel:   agent-workflow restore cancel'

describe('RFC-715 restore operation UI', () => {
  test('a failed open operation shows its id, failed step, error and the next commands', async () => {
    apiGet.mockResolvedValue({
      pending: null,
      failed: [],
      operation: operation({
        mode: 'cold',
        failure: {
          phase: 'accepted',
          step: 'stage',
          code: 'RestoreSafetyBackupError',
          message: 'restore aborted: the pre-restore safety backup failed (disk full)',
          at: 1753142500000,
        },
        guidance: GUIDANCE,
      }),
    })
    render(wrap(<BackupCard canRun />))

    const banner = await screen.findByTestId('restore-operation-failed-banner')
    expect(banner.textContent).toContain(i18n.t('settings.restoreOperationFailedTitle'))
    expect(banner.textContent).toContain('dbm_restore_0123456789abcdef0123456789abcdef')
    expect(banner.textContent).toContain('stage')
    expect(banner.textContent).toContain('the pre-restore safety backup failed (disk full)')
    expect(banner.textContent).toContain(i18n.t('settings.restoreOperationGuidanceHint'))
    expect(banner.textContent).toContain('agent-workflow restore resume')
    // No staged marker for a cold operation: the cancel lives on the failure banner itself.
    expect(screen.queryByTestId('restore-pending-banner')).toBeNull()
    expect(
      within(banner).getByRole('button', { name: i18n.t('settings.restoreOperationCancel') }),
    ).toBeTruthy()
  })

  test('the staged banner names the open operation', async () => {
    apiGet.mockResolvedValue({
      pending: {
        requestedAt: 1753142400000,
        stagedBytes: 1024,
        noMigrate: false,
        skipIntegrityCheck: false,
      },
      failed: [],
      operation: operation(),
    })
    render(wrap(<BackupCard canRun />))

    const banner = await screen.findByTestId('restore-pending-banner')
    expect(banner.textContent).toContain(
      i18n.t('settings.restorePendingOperation', {
        operationId: 'dbm_restore_0123456789abcdef0123456789abcdef',
      }),
    )
    expect(screen.queryByTestId('restore-operation-failed-banner')).toBeNull()
    expect(screen.queryByTestId('restore-operation-open-banner')).toBeNull()
  })

  test('a staged restore canceled for a stale binding shows a closable warning', async () => {
    apiGet.mockResolvedValue({
      pending: null,
      failed: [],
      operation: operation({
        status: 'canceled',
        endReason: 'stale-binding',
        endedAt: 1753142600000,
        cancelable: false,
      }),
    })
    render(wrap(<BackupCard canRun />))

    const banner = await screen.findByTestId('restore-operation-stale-banner')
    expect(banner.textContent).toContain(i18n.t('settings.restoreOperationStaleTitle'))
    expect(banner.textContent).toContain('dbm_restore_0123456789abcdef0123456789abcdef')
    expect(banner.textContent).toContain(new Date(1753142600000).toLocaleString())
    fireEvent.click(within(banner).getByRole('button', { name: i18n.t('common.close') }))
    await waitFor(() => expect(screen.queryByTestId('restore-operation-stale-banner')).toBeNull())
  })

  test('a recently verified restore is announced with its generations; an old one is not', async () => {
    const verifiedAt = Date.now() - 60_000
    apiGet.mockResolvedValue({
      pending: null,
      failed: [],
      operation: operation({
        status: 'verified',
        phase: 'verified',
        verifiedAt,
        endedAt: verifiedAt,
        cancelable: false,
        rollbackEligible: true,
      }),
    })
    const first = render(wrap(<BackupCard canRun />))
    const banner = await screen.findByTestId('restore-operation-verified-banner')
    expect(banner.textContent).toContain('dbg_previous_generation')
    expect(banner.textContent).toContain('dbg_restore_0123456789abcdef0123456789abcdef')
    first.unmount()

    apiGet.mockResolvedValue({
      pending: null,
      // A legacy quarantine entry in the same answer proves the answer was rendered.
      failed: [{ dir: '/h/.restore-pending.failed-1', failedAt: 1, error: 'old' }],
      operation: operation({
        status: 'verified',
        phase: 'verified',
        verifiedAt: Date.now() - 30 * 24 * 60 * 60 * 1000,
        cancelable: false,
      }),
    })
    render(wrap(<BackupCard canRun />))
    await screen.findByTestId('restore-failed-banner')
    expect(screen.queryByTestId('restore-operation-verified-banner')).toBeNull()
  })

  test('an upload of an already-restored backup says so instead of "staged"', async () => {
    apiGet.mockResolvedValue(EMPTY)
    apiPostMultipart.mockResolvedValue({
      status: 'already-restored',
      direction: 'same',
      operationId: 'dbm_restore_0123456789abcdef0123456789abcdef',
      message: 'this backup was already restored onto the live generation; nothing was staged',
    })
    render(wrap(<BackupCard canRun />))

    pickFile()
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(
      within(dialog).getByRole('button', { name: i18n.t('settings.restoreConfirmAction') }),
    )
    await screen.findByText(i18n.t('settings.restoreAlreadyRestored'))
    expect(screen.queryByText(i18n.t('settings.restoreStaged'))).toBeNull()
  })

  test('a 409 recovery-operation-open names the open operation and its next command', async () => {
    apiGet.mockResolvedValue(EMPTY)
    apiPostMultipart.mockResolvedValue(
      jsonResponse(
        {
          error:
            'another physical recovery operation is open: provider-move dbm_move_01 (copying); agent-workflow db migration status dbm_move_01',
          code: 'recovery-operation-open',
          details: {
            kind: 'provider-move',
            operationId: 'dbm_move_01',
            phase: 'copying',
            next: 'agent-workflow db migration status dbm_move_01',
          },
        },
        409,
      ),
    )
    render(wrap(<BackupCard canRun />))

    pickFile()
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(
      within(dialog).getByRole('button', { name: i18n.t('settings.restoreConfirmAction') }),
    )
    await waitFor(() => expect(apiPostMultipart).toHaveBeenCalledTimes(1))
    const alert = await within(dialog).findByRole('alert')
    expect(alert.textContent).toContain('dbm_move_01')
    expect(alert.textContent).toContain('agent-workflow db migration status dbm_move_01')
    expect(screen.queryByText(i18n.t('settings.restoreStaged'))).toBeNull()
  })
})

// RFC-749 — a backup from before the oldest release this one upgrades from. The daemon refuses it with a code of its own and
// writes the way to go in English; the page says what happened and what is next in the reader's language, and keeps that way.
describe('RFC-749 an older backup', () => {
  const WAY =
    'Unpack it into an empty folder, copy secret.key and runs/ there from the folder it was made in'

  for (const language of ['zh-CN', 'en-US'])
    test(`the refusal is said in ${language}, with the next step and the words of the daemon`, async () => {
      const before = i18n.language
      await i18n.changeLanguage(language)
      try {
        apiGet.mockResolvedValue(EMPTY)
        apiPostMultipart.mockResolvedValue(
          jsonResponse(
            { error: `Nothing was restored. ${WAY}.`, code: 'source-version-unsupported' },
            400,
          ),
        )
        render(wrap(<BackupCard canRun />))

        pickFile()
        const dialog = await screen.findByRole('dialog')
        fireEvent.click(
          within(dialog).getByRole('button', { name: i18n.t('settings.restoreConfirmAction') }),
        )
        const alert = await within(dialog).findByRole('alert')
        expect(alert.textContent).toContain(i18n.t('errors.source-version-unsupported'))
        expect(alert.textContent).toContain(i18n.t('errors.source-version-unsupported__hint'))
        expect(alert.textContent).toContain(WAY)
        expect(screen.queryByText(i18n.t('settings.restoreStaged'))).toBeNull()
      } finally {
        await i18n.changeLanguage(before)
      }
    })
})
