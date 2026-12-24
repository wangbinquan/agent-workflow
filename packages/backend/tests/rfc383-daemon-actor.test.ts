// RFC-383: preserve caller-specific admission errors while replacing PG's boot-time actor holder.
// RFC-737: the admission stands beside the other credential admissions of identity-access; the daemon core hands it the
// code each caller names. So the refusal is caused here the way it happens: the daemon's own account cannot act any more.
import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { SYSTEM_USER_ID } from '@agent-workflow/shared'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { describeEachProvider } from './helpers/eachProvider'
import { employeeAutomationFixture } from './helpers/daemonEmployeeAutomationBundle'
import { bootDeclaration } from './helpers/daemonProgramSource'

describeEachProvider('RFC-383 per-call daemon admission', (harness) => {
  test('former PG holder survives a failed later admission; daemonActor admits on every call', async () => {
    const appHome = mkdtempSync(join(tmpdir(), 'rfc383-actor-'))
    const { users } = tablesOf(harness.db)
    const account = async (status: 'active' | 'disabled') =>
      await harness.db.update(users).set({ status }).where(eq(users.id, SYSTEM_USER_ID))
    try {
      const f = employeeAutomationFixture(harness, appHome)
      const formerHolder = await f.core.daemonActor('daemon-system-identity-unavailable')
      await account('disabled')
      expect(formerHolder.user.id).toBe('__system__')
      for (const code of [
        'digital-employee-host-identity-not-admitted',
        'digital-employee-catalog-authority-not-admitted',
      ])
        await expect(f.core.daemonActor(code)).rejects.toThrow(code)
      await account('active')
      expect((await f.core.daemonActor('daemon-system-identity-unavailable')).user.id).toBe(
        '__system__',
      )
      expect(bootDeclaration('daemon-identity')).toMatchObject({
        providers: ['postgresql'],
        phase: 'prepare',
      })
      expect(bootDeclaration('skill-operation-recovery')).not.toHaveProperty('providers')
    } finally {
      rmSync(appHome, { recursive: true, force: true })
    }
  })
})
