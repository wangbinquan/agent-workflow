// RFC-349 — provider-aware bootstrap injects physical recovery operations into
// System Operations without exposing a DbClient through the public surface.

import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { LocalSystemOperationContext } from '@/modules/system-operations/public/types'
import { systemOperationsWithBackup } from './helpers/selectedBackupSystemOperations'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('RFC-349 provider-aware System Operations composition', () => {
  test('projects the injected provider backup through the existing command', async () => {
    const appHome = mkdtempSync(join(tmpdir(), 'rfc349-provider-system-operations-'))
    roots.push(appHome)
    const requests: boolean[] = []
    const receipt = {
      path: join(appHome, 'backups', 'postgresql.tar.gz'),
      sizeBytes: 42,
      contents: { workflows: 1, skills: 2, db: true, config: true },
      backupId: 'bkp_01KD0000000000000000000000',
      archiveDigest: `sha256:${'d'.repeat(64)}`,
    }
    const failures = {
      failures: 2,
      firstFailedAt: 1,
      lastFailedAt: 2,
      reason: { code: 'ENOSPC', message: 'no space left on device' },
    }
    const module = systemOperationsWithBackup(appHome, {
      scheduledFailures: async () => failures,
      async request(input) {
        requests.push(input.includeWorktrees)
        return receipt
      },
    })
    // RFC-426: the module hands the daemon's backup ticker the selected coordinator's own scheduled backup.
    await expect(module.scheduledBackup()).resolves.toEqual(receipt)
    // RFC-747: and what that coordinator recorded about the ones that failed.
    await expect(module.scheduledBackupFailures()).resolves.toEqual(failures)

    await expect(
      module.application.commands.requestBackup.execute({} as LocalSystemOperationContext, {
        includeWorktrees: true,
      }),
    ).resolves.toEqual(receipt)
    expect(requests).toEqual([false, true])
    expect(String(module.operations.requestBackup.id)).toBe('system-operations.request-backup.v1')
  })
})
