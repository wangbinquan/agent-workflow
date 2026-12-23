// RFC-734 — which requests the daemon answers while the database moves to another provider, and what it says to the rest.
//
// The two decisions stood in `bootstrap/` (`daemonProviderRuntimeRouter.ts`, `daemonSession.ts`) and moved to
// system-operations as they were. The fence of the session had no test of its own: other tests drive the migration
// admission in front of it or a stand-in. Here: the exact answer of both gates (their messages differ on purpose — they
// tell an operator which gate refused), the fence's opening and closing, and which requests pass during the handover.
import { describe, expect, test } from 'bun:test'
import { servesDuringProviderHandover } from '@/modules/system-operations/domain/maintenanceControlRequest'
import { createDatabaseMigrationDaemonAdmission } from '@/modules/system-operations/infrastructure/databaseMigrationDaemonAdmission'
import { createProviderSessionHttpAdmission } from '@/modules/system-operations/infrastructure/providerSessionHttpAdmission'

const request = (path: string, method = 'GET') => new Request(`http://localhost${path}`, { method })
const answered = async (response: Response) => ({
  status: response.status,
  type: response.headers.get('content-type'),
  body: await response.text(),
})

const CONTROL = [
  '/api/database',
  '/api/database/migrations/op-1',
  '/api/health',
  '/api/maintenance/status',
]
/** Not behind a gate, but a page or a webhook waits for the incoming composition like everything else. */
const OUTSIDE = ['/', '/assets/app.js', '/webhooks/gitlab/aw_whk_token']
const BUSINESS = ['/api/tasks', '/api/databases', '/api/maintenance', '/api/mcp', '/ws/tasks']

describe('RFC-734 requests during the handover to the incoming composition', () => {
  test('the outgoing composition answers read-only migration observation and nothing else', () => {
    const served = (method: string, paths: readonly string[]) =>
      paths.filter((path) => servesDuringProviderHandover(request(path, method)))
    for (const method of ['GET', 'HEAD']) {
      expect(served(method, CONTROL)).toEqual(CONTROL)
      expect(served(method, [...OUTSIDE, ...BUSINESS])).toEqual([])
    }
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])
      expect(served(method, [...CONTROL, ...OUTSIDE, ...BUSINESS])).toEqual([])
    expect(servesDuringProviderHandover(request('/api/health?verbose=1'))).toBe(true)
  })
})

describe('RFC-734 the fence of the provider session', () => {
  const REFUSED = {
    status: 503,
    type: 'application/json',
    body: '{"ok":false,"code":"database-maintenance","message":"database provider runtime is not accepting business requests"}',
  }

  test('refuses business until the session opens it, and again once the session closes it', async () => {
    const fence = createProviderSessionHttpAdmission()
    const ran: string[] = []
    const ask = async (path: string, method = 'GET') =>
      await answered(
        await fence.run(request(path, method), async () => {
          ran.push(path)
          return new Response(`served ${path}`)
        }),
      )

    for (const path of BUSINESS) expect(await ask(path)).toEqual(REFUSED)
    expect(await ask('/api/tasks', 'POST')).toEqual(REFUSED)
    expect(ran).toEqual([])

    fence.lifecycle.openWriterAdmission()
    for (const path of BUSINESS) expect((await ask(path)).body).toBe(`served ${path}`)
    expect(ran).toEqual(BUSINESS)

    fence.lifecycle.closeWriterAdmission()
    expect(await ask('/api/tasks')).toEqual(REFUSED)
    expect(ran).toEqual(BUSINESS)
  })

  test('a closed fence lets the control plane and everything outside /api/ and /ws/ through, writes included', async () => {
    const fence = createProviderSessionHttpAdmission()
    for (const path of [...CONTROL, ...OUTSIDE])
      for (const method of ['GET', 'POST'])
        expect(
          await (
            await fence.run(request(path, method), async () => new Response(`${method} ${path}`))
          ).text(),
        ).toBe(`${method} ${path}`)
  })
})

test('RFC-734 the migration admission refuses business during a freeze with its own message', async () => {
  const admission = createDatabaseMigrationDaemonAdmission({
    initialProvider: 'sqlite',
    initialGenerationId: 'sqlite-1',
    closeApplicationWork: () => {},
    drainApplicationWork: async () => ({ drained: true }),
    reopenApplicationWork: () => {},
    pauseBackgroundWriters: async () => {},
    switchProviderComposition: async () => {},
    resumeBackgroundWriters: async () => {},
  })
  const ask = async (path: string) =>
    await answered(
      await admission.runBusinessRequest(request(path), async () => new Response('served')),
    )
  expect((await ask('/api/tasks')).body).toBe('served')
  await admission.migration.freezeAndDrain({
    operationId: 'op-1',
    sourceGenerationId: 'sqlite-1',
    timeoutMs: 1_000,
  })
  expect(await ask('/api/tasks')).toEqual({
    status: 503,
    type: 'application/json',
    body: '{"ok":false,"code":"database-maintenance","message":"database migration maintenance is in progress"}',
  })
  expect((await ask('/api/health')).body).toBe('served')
})
