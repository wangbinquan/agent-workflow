// RFC-716 — the standalone Settings backup card names the backup it created: the daemon reads the archive back before it
// publishes it and returns its backup id (`POST /api/backup` additive field). Locks: the path and the id are both shown
// (each on its own test id, so the nightly e2e can pick the path), in both languages, and a response without an id (a
// daemon before RFC-716) still shows the path alone.
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { BackupCard } from '../src/routes/settings'
import i18n from '../src/i18n'
import { clearToken, setBaseUrl, setToken } from '../src/stores/auth'

let backupResponse: Record<string, unknown> = {}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

beforeEach(() => {
  setBaseUrl('http://daemon.test')
  setToken('tok')
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input.toString())
    const method = (init?.method ?? 'GET').toUpperCase()
    if (method === 'POST' && url.pathname === '/api/backup') return jsonResponse(backupResponse)
    return jsonResponse({ pending: null, failed: [], operation: null })
  })
})

afterEach(async () => {
  cleanup()
  clearToken()
  vi.restoreAllMocks()
  await i18n.changeLanguage('en-US')
})

function wrap(children: ReactNode): ReactNode {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return <QueryClientProvider client={qc}>{children}</QueryClientProvider>
}

describe('RFC-716 backup card receipt', () => {
  for (const language of ['en-US', 'zh-CN'] as const)
    test(`shows the path and the backup id (${language})`, async () => {
      await i18n.changeLanguage(language)
      backupResponse = {
        path: '/home/u/.agent-workflow/backups/agent-workflow-2026-12-17T00-00-00-000.tar.gz',
        sizeBytes: 2 * 1024 * 1024,
        contents: { workflows: 1, skills: 2, db: true, config: true },
        backupId: 'bkp_01KD00000000000000000000AB',
        archiveDigest: `sha256:${'a'.repeat(64)}`,
      }
      render(wrap(<BackupCard canRun />))
      fireEvent.click(screen.getByRole('button', { name: i18n.t('settings.backupCreate') }))
      expect((await screen.findByTestId('backup-path')).textContent).toBe(backupResponse.path)
      expect(screen.getByTestId('backup-id').textContent).toBe('bkp_01KD00000000000000000000AB')
      expect(
        screen.getByText(i18n.t('settings.backupVerifiedAs').trim(), { exact: false }),
      ).toBeTruthy()
    })

  test('a daemon without the field still shows the path, and no id', async () => {
    backupResponse = {
      path: '/home/u/.agent-workflow/backups/agent-workflow-old.tar.gz',
      sizeBytes: 1024,
      contents: { workflows: 0, skills: 0, db: true, config: false },
    }
    render(wrap(<BackupCard canRun />))
    fireEvent.click(screen.getByRole('button', { name: i18n.t('settings.backupCreate') }))
    expect((await screen.findByTestId('backup-path')).textContent).toBe(backupResponse.path)
    expect(screen.queryByTestId('backup-id')).toBeNull()
  })
})
