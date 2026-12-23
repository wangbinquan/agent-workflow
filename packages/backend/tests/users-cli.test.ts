// RFC-036 — CLI happy paths via `userCommand`. AGENT_WORKFLOW_HOME isolates
// the temp $HOME so the daemon DB lands in a tmp dir.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { removeTempDirSync } from './fixtures/tempDir'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { composeDisabledOwnerRuntimeTests } from '@/modules/resource-catalog/composition/mcpRuntimeTestPersistence'
import { useScopedEnv } from './helpers/scopedEnv'
const scopedEnv = useScopedEnv()
let prevHome: string | undefined
let homeDir: string

async function createUserCommandFixture() {
  const [
    { SYSTEM_USER_ID },
    { runUserCommand },
    { createAuthRuntimeFor, hashPassword },
    { openDb },
    { composeIdentityAccess },
    { composeIdentityUserOperations },
    { resolveMigrationsFolder },
    { Paths },
  ] = await Promise.all([
    import('@agent-workflow/shared'),
    import('../src/cli/userBootstrap'),
    import('../src/modules/identity-access/composition'),
    import('./helpers/sqliteDatabase'),
    import('../src/modules/identity-access/composition'),
    import('../src/modules/identity-access/composition/userOperations'),
    import('../src/platform/persistence/migration/migrationsFolder'),
    import('../src/platform/configuration/installationPaths'),
  ])
  const migrationsFolder = await resolveMigrationsFolder()
  const db = openDb({ path: Paths.db, migrationsFolder })
  // RFC-639: the callback is required; the standalone CLI bootstrap passes a no-op (no live WS credential cache).
  const auth = createAuthRuntimeFor({ db, onCredentialRevoked: () => undefined })
  const identityAccess = composeIdentityAccess(db, composeDisabledOwnerRuntimeTests())
  const operations = composeIdentityUserOperations({ auth, identityAccess })
  const principal = { userId: SYSTEM_USER_ID, source: 'cli' } as const

  return (args: string[]) =>
    runUserCommand(args, {
      auth,
      hashPassword,
      identity: {
        operations,
        commandContext: () => identityAccess.contexts.fromAuthenticatedPrincipal(principal, 'cli'),
        queryContext: () =>
          identityAccess.contexts.queryFromAuthenticatedPrincipal(principal, 'cli'),
      },
    })
}

beforeEach(() => {
  prevHome = process.env.AGENT_WORKFLOW_HOME
  homeDir = mkdtempSync(join(tmpdir(), 'aw-cli-'))
  scopedEnv.set('AGENT_WORKFLOW_HOME', homeDir)
})

afterEach(() => {
  if (prevHome === undefined) scopedEnv.unset('AGENT_WORKFLOW_HOME')
  else scopedEnv.set('AGENT_WORKFLOW_HOME', prevHome)
  removeTempDirSync(homeDir)
})

describe('user CLI', () => {
  test('create + list + reset-password + disable round-trip', async () => {
    const userCommand = await createUserCommandFixture()

    const created = await userCommand([
      'create',
      '--username',
      'alice',
      '--admin',
      '--password',
      'correctPw123',
    ])
    expect(created.status).toBe('ok')
    expect(created.output).toMatch(/created first administrator alice/)

    // Idempotency guard: same username again → error.
    const dup = await userCommand([
      'create',
      '--username',
      'alice',
      '--admin',
      '--password',
      'correctPw123',
    ])
    expect(dup.status).toBe('error')
    expect(dup.output).toMatch(/already exists/)

    const list = await userCommand(['list'])
    expect(list.status).toBe('ok')
    expect(list.output).toMatch(/__system__/)
    expect(list.output).toMatch(/alice/)

    const reset = await userCommand([
      'reset-password',
      '--username',
      'alice',
      '--new-password',
      'newPwAbcdef',
    ])
    expect(reset.status).toBe('ok')
    expect(reset.output).toMatch(/reset password/)

    // Disable __system__ → refused (immutability + last-admin protection).
    const disableSys = await userCommand(['disable', '--username', '__system__'])
    expect(disableSys.status).toBe('error')
  })

  test('disable + enable round-trip on a non-admin user', async () => {
    const userCommand = await createUserCommandFixture()
    await userCommand(['create', '--username', 'alice', '--admin', '--password', 'correctPw123'])
    await userCommand(['create', '--username', 'bob', '--password', 'correctPw123'])

    const disabled = await userCommand(['disable', '--username', 'bob'])
    expect(disabled.status).toBe('ok')
    expect(disabled.output).toMatch(/disabled bob/)
    expect((await userCommand(['list'])).output).toMatch(/bob\tuser\tdisabled/)

    const enabled = await userCommand(['enable', '--username', 'bob'])
    expect(enabled.status).toBe('ok')
    expect(enabled.output).toMatch(/enabled bob/)
    expect((await userCommand(['list'])).output).toMatch(/bob\tuser\tactive/)
  })

  test('enable on a missing user errors out', async () => {
    const userCommand = await createUserCommandFixture()
    const r = await userCommand(['enable', '--username', 'ghost'])
    expect(r.status).toBe('error')
    expect(r.output).toMatch(/not found/)
  })

  test('user create without --username errors out', async () => {
    const userCommand = await createUserCommandFixture()
    const r = await userCommand(['create', '--admin'])
    expect(r.status).toBe('error')
    expect(r.output).toMatch(/--username/)
  })

  test('unknown subcommand surfaces usage error', async () => {
    const userCommand = await createUserCommandFixture()
    const r = await userCommand(['nope'])
    expect(r.status).toBe('error')
  })

  test('bootstrap rejects a non-admin/no-password first user', async () => {
    const userCommand = await createUserCommandFixture()
    const r = await userCommand(['create', '--username', 'bob', '--display', 'Bob'])
    expect(r.status).toBe('error')
    expect(r.output).toMatch(/bootstrap requires/)
  })
})
