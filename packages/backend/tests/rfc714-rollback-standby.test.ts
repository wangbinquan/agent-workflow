// RFC-714 (design §0 第 3.3–3.6 条, 第 4 条; §2.2, §2.3) — the pieces of an instant rollback after cutover that are not
// mission or horizon mechanics:
//   - the provider-switch controller keeps the frozen source as the rollback standby until the candidate's rollback
//     window closes (first counted write, finalize), a rollback swaps it back, or the daemon stops — before RFC-714 it was
//     closed the moment the candidate resumed, and the in-process rebuild then failed `provider-session-source-retired`;
//   - the refusals answer 409 / 503 with their reason instead of 500 (plain errors), and the operation's public errors
//     admit the 503 (otherwise the operation pipeline turns it into a contract violation, i.e. 500 again);
//   - the maintenance service does not start while the window is open (it would delete worktrees, backups, plugin
//     generations and archive rows the source still references), and starts when the window closes;
//   - the runtime session's write fence: engaged after a successful pause, released when `resume` starts (before any
//     handle starts), kept engaged through close.
import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sql } from 'drizzle-orm'
import { openDb } from './helpers/sqliteDatabase'
import { persistenceHead } from '@/bootstrap/persistenceHead'
import { getLogicalSchemaContract, persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import { adoptPreparedDatabaseProviderRuntime } from '@/platform/persistence/databaseProviderRuntime'
import { writeGenerationPointerV2 } from '@/platform/persistence/generationPointerV2'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { createDatabaseMigrationApplication } from '@/modules/system-operations/application/databaseMigrationApplication'
import { ConflictError } from '@/platform/errors/domainErrors'
import { DEFAULT_CONFIG } from '@agent-workflow/shared'
import {
  createDaemonProviderSessionController,
  type DaemonProviderSessionLifecycleInput,
  type ManagedDaemonProviderSession,
} from '../src/bootstrap/daemonProviderSession'
import { createDaemonProviderRuntimeSession } from '../src/bootstrap/daemonProviderRuntimeSession'
import {
  createLiveWriteHorizon,
  type LiveWriteHorizon,
} from '@/platform/persistence/liveWriteHorizon'
import { createApplicationWork } from '@/platform/background/applicationWork'
import { createMaintenanceService } from '@/platform/background/maintenanceService'
import { resetLoggerForTest, setLoggerStdoutWriterForTest } from '@/platform/logging/logger'
import { rethrowExpectedRefusal } from '@/modules/system-operations/application/databaseMigrationApplication'
import { DatabaseMigrationRunnerError } from '@/modules/system-operations/application/databaseMigrationRunner'
import { createDatabaseMigrationOperationDescriptors } from '@/modules/system-operations/application/operationDescriptors'
import { invokeOperation } from '@/platform/operations/invoke'
import { DomainError } from '@/platform/errors/domainErrors'
import { httpStatusOf } from '@/platform/http/errorStatus'
import { fakeSessionApplicationWork } from './helpers/applicationWorkFixture'

interface TestSession extends ManagedDaemonProviderSession {
  readonly horizon: LiveWriteHorizon
}

function session(
  provider: 'sqlite' | 'postgresql',
  generationId: string,
  events: string[],
  window: boolean,
): TestSession {
  const horizon = createLiveWriteHorizon({ rollbackWindow: window })
  return Object.freeze({
    provider,
    generationId,
    horizon,
    ...fakeSessionApplicationWork(),
    async pause() {
      events.push(`pause:${provider}`)
    },
    async resume() {
      events.push(`resume:${provider}`)
    },
    async close({ reason }: { readonly reason: 'provider-switch' | 'daemon-shutdown' }) {
      events.push(`close:${provider}:${reason}`)
    },
    onRollbackWindowClosed: (listener: () => void) => horizon.onWindowClosed(() => listener()),
  })
}

const at = (provider: 'sqlite' | 'postgresql', generationId: string, operationId = 'op-1') =>
  ({ operationId, provider, generationId }) satisfies DaemonProviderSessionLifecycleInput

async function cutover(window: boolean) {
  const events: string[] = []
  const sqlite = session('sqlite', 'sqlite-1', events, false)
  const postgresql = session('postgresql', 'pg-1', events, window)
  const controller = createDaemonProviderSessionController({
    initial: sqlite,
    factory: { create: async () => postgresql },
  })
  await controller.pauseBackgroundWriters(at('sqlite', 'sqlite-1'))
  await controller.switchProviderComposition(at('postgresql', 'pg-1'))
  await controller.resumeBackgroundWriters(at('postgresql', 'pg-1'))
  return { events, sqlite, postgresql, controller }
}

describe('the rollback standby', () => {
  test('the frozen source stays the standby while the candidate window is open, and is released when it closes', async () => {
    const { events, postgresql, controller } = await cutover(true)
    expect(events).not.toContain('close:sqlite:provider-switch')
    expect(controller.rollbackSourceAvailable(at('sqlite', 'sqlite-1'))).toBe(true)
    postgresql.horizon.firstLiveWriteCommitted()
    await Promise.resolve()
    expect(events).toContain('close:sqlite:provider-switch')
    expect(controller.rollbackSourceAvailable(at('sqlite', 'sqlite-1'))).toBe(false)
  })

  test('finalize closes the window and releases the standby', async () => {
    const { events, postgresql, controller } = await cutover(true)
    postgresql.horizon.closeWindow('finalized')
    await Promise.resolve()
    expect(events).toContain('close:sqlite:provider-switch')
    expect(controller.rollbackSourceAvailable(at('sqlite', 'sqlite-1'))).toBe(false)
  })

  test('a candidate without a window releases the standby at once (the RFC-349 behaviour)', async () => {
    const { events, controller } = await cutover(false)
    expect(events).toContain('close:sqlite:provider-switch')
    expect(controller.rollbackSourceAvailable(at('sqlite', 'sqlite-1'))).toBe(false)
  })

  test('a rollback swaps the standby back in-process; a later window close touches nothing', async () => {
    const { events, sqlite, postgresql, controller } = await cutover(true)
    await controller.pauseBackgroundWriters(at('postgresql', 'pg-1'))
    await controller.switchProviderComposition(at('sqlite', 'sqlite-1'))
    await controller.resumeBackgroundWriters(at('sqlite', 'sqlite-1'))
    expect(controller.current()).toBe(sqlite)
    expect(events.slice(-3)).toEqual([
      'pause:postgresql',
      'close:postgresql:provider-switch',
      'resume:sqlite',
    ])
    postgresql.horizon.firstLiveWriteCommitted()
    await Promise.resolve()
    expect(events.filter((event) => event.startsWith('close:sqlite'))).toEqual([])
  })

  test('stop closes the standby with the serving session', async () => {
    const { events, controller } = await cutover(true)
    await controller.stop()
    expect(events).toContain('close:sqlite:daemon-shutdown')
    expect(events).toContain('close:postgresql:daemon-shutdown')
    expect(controller.rollbackSourceAvailable(at('sqlite', 'sqlite-1'))).toBe(false)
  })

  test('the still-current source of a cutover that never switched counts as available', async () => {
    const events: string[] = []
    const sqlite = session('sqlite', 'sqlite-1', events, false)
    const controller = createDaemonProviderSessionController({
      initial: sqlite,
      factory: { create: async () => session('postgresql', 'pg-1', events, true) },
    })
    expect(controller.rollbackSourceAvailable(at('sqlite', 'sqlite-1'))).toBe(true)
    expect(controller.rollbackSourceAvailable(at('sqlite', 'sqlite-other'))).toBe(false)
  })
})

describe('expected refusals answer 409 / 503', () => {
  const statusOf = (error: unknown): number => {
    try {
      rethrowExpectedRefusal(error)
    } catch (mapped) {
      return mapped instanceof DomainError ? httpStatusOf(mapped) : 500
    }
    return 0
  }
  const admissionError = (code: string) =>
    Object.assign(new Error(code), { name: 'DatabaseMigrationDaemonAdmissionError', code })

  test('each code maps to its category; anything else is untouched', () => {
    expect(
      statusOf(
        new DatabaseMigrationRunnerError('database-migration-rollback-not-eligible', 'x', {
          reason: 'reverse-migration-required',
        }),
      ),
    ).toBe(409)
    expect(
      statusOf(
        new DatabaseMigrationRunnerError('database-migration-rollback-restart-required', 'x'),
      ),
    ).toBe(409)
    expect(
      statusOf(new DatabaseMigrationRunnerError('database-migration-finalize-not-ready', 'x')),
    ).toBe(409)
    expect(
      statusOf(
        Object.assign(new Error('busy'), {
          name: 'PostgresqlLogicalTargetError',
          code: 'postgresql-target-lock-held',
        }),
      ),
    ).toBe(409)
    expect(statusOf(admissionError('database-admission-drain-timeout'))).toBe(503)
    expect(statusOf(admissionError('database-admission-pause-timeout'))).toBe(503)
    expect(statusOf(admissionError('database-admission-recovering'))).toBe(503)
    expect(statusOf(admissionError('database-admission-state'))).toBe(409)
    expect(statusOf(new Error('anything else'))).toBe(500)
    try {
      rethrowExpectedRefusal(
        new DatabaseMigrationRunnerError('database-migration-rollback-not-eligible', 'x', {
          reason: 'operation-finalized',
        }),
      )
    } catch (mapped) {
      expect((mapped as DomainError).toPayload()).toMatchObject({
        code: 'database-migration-rollback-not-eligible',
        details: { reason: 'operation-finalized' },
      })
    }
  })

  test('the rollback operation passes a 503 through instead of a contract violation', async () => {
    const failing = async () => {
      throw new DomainError('database-admission-pause-timeout', 'pause', 'unavailable')
    }
    const descriptors = createDatabaseMigrationOperationDescriptors({
      commands: {
        rollback: { execute: failing },
        finalize: { execute: failing },
      },
      queries: {},
    } as never)
    await expect(
      invokeOperation(descriptors.rollback, {} as never, { operationId: 'dbm_rfc714x00' }),
    ).rejects.toMatchObject({ code: 'database-admission-pause-timeout' })
  })
})

describe('maintenance waits for the rollback window', () => {
  function service(
    window: LiveWriteHorizon,
    loadConfig: () => typeof DEFAULT_CONFIG = () => DEFAULT_CONFIG,
  ) {
    const opened: string[] = []
    const maintenance = createMaintenanceService({
      provider: 'postgresql',
      appHome: '/tmp/rfc714-maintenance',
      configApplied: { register: () => () => undefined },
      loadConfig,
      fileSnapshotInFlight: () => false,
      payloadSources: {
        activeTaskIds: () => [],
        activeIntentApplyJournalIds: () => [],
        activeResourceBundleApplyIds: () => [],
        bootIntentTurnIds: () => [],
      },
      openAdmissionStore: () => {
        opened.push('admission-store')
        return {
          store: {
            readProjection: async () => ({ active: null, last: null, backlog: [] }),
            enqueue: async () => ({ inserted: false, coalesced: false }),
          } as never,
        }
      },
      startSupervisor: () => {
        opened.push('worker')
        return {
          wake() {},
          live: () => ({
            state: 'ready',
            lastHeartbeatAt: null,
            error: null,
            active: null,
          }),
          pause: async () => undefined,
          resume: async () => undefined,
          stop: async () => undefined,
        } as never
      },
      rollbackWindow: window,
    })
    return { maintenance, opened }
  }

  test('nothing starts while the window is open; the first counted write starts it', async () => {
    const window = createLiveWriteHorizon({ rollbackWindow: true })
    const { maintenance, opened } = service(window)
    await maintenance.captureBootSnapshot()
    await maintenance.start()
    expect(opened).toEqual([])
    expect(maintenance.status().worker.state).toBe('stopped')
    window.firstLiveWriteCommitted()
    expect(opened).toEqual(['admission-store', 'worker'])
    await maintenance.stop()
  })

  test('a window closed while paused starts maintenance on resume; a rollback never starts it', async () => {
    const paused = createLiveWriteHorizon({ rollbackWindow: true })
    const first = service(paused)
    await first.maintenance.captureBootSnapshot()
    await first.maintenance.start()
    await first.maintenance.pause()
    paused.closeWindow('finalized')
    expect(first.opened).toEqual([])
    await first.maintenance.resume()
    expect(first.opened).toEqual(['admission-store', 'worker'])
    await first.maintenance.stop()

    const rolledBack = createLiveWriteHorizon({ rollbackWindow: true })
    const second = service(rolledBack)
    await second.maintenance.captureBootSnapshot()
    await second.maintenance.start()
    rolledBack.closeWindow('rolled-back')
    expect(second.opened).toEqual([])
    await second.maintenance.stop()
  })

  test('a start that fails once the window closes is logged, not lost (implementation gate)', async () => {
    // The window's dispatcher swallows a listener's failure; before the fix maintenance then never started and nothing
    // said so.
    const window = createLiveWriteHorizon({ rollbackWindow: true })
    let unreadable = false
    const { maintenance, opened } = service(window, () => {
      if (unreadable) throw new Error('config unreadable')
      return DEFAULT_CONFIG
    })
    const lines: string[] = []
    setLoggerStdoutWriterForTest((line) => {
      lines.push(line)
    })
    try {
      await maintenance.captureBootSnapshot()
      await maintenance.start()
      unreadable = true
      window.firstLiveWriteCommitted()
      expect(opened).toEqual([])
      const logged = lines.join('')
      expect(logged).toContain('maintenance failed to start after the rollback window closed')
      expect(logged).toContain('config unreadable')
    } finally {
      resetLoggerForTest()
      unreadable = false
      await maintenance.stop()
    }
  })

  test('without a window it starts at once (SQLite, a generation never moved in)', async () => {
    const { maintenance, opened } = service(createLiveWriteHorizon({ rollbackWindow: false }))
    await maintenance.captureBootSnapshot()
    await maintenance.start()
    expect(opened).toEqual(['admission-store', 'worker'])
    await maintenance.stop()
  })
})

describe('the runtime session write fence', () => {
  async function runtimeSession(
    options: { readonly failPause?: boolean; readonly failStart?: boolean } = {},
  ) {
    const events: string[] = []
    const horizon = createLiveWriteHorizon({ rollbackWindow: true })
    // The daemon session's composition holds the horizon until `resume` serves (`composeDaemonSession`).
    horizon.holdUntilServing()
    const fence = {
      engage: () => events.push('fence:on'),
      release: () => events.push('fence:off'),
    }
    const session = await createDaemonProviderRuntimeSession({
      provider: 'sqlite',
      generationId: 'sqlite-1',
      runtime: { fetch: () => new Response('ok'), tryUpgrade: () => false, websocketHandlers: {} },
      admission: {
        closeWriterAdmission: () => undefined,
        openWriterAdmission: () => undefined,
        closeWebSocketAdmission: () => undefined,
        openWebSocketAdmission: () => undefined,
      },
      applicationWork: createApplicationWork().control,
      backgroundWriterFactories: [
        {
          id: 'writer',
          start: () => {
            events.push(`start:serving=${horizon.isServing()}`)
            if (options.failStart === true) throw new Error('start failed')
            return {
              stop: () => {
                events.push('stop')
                if (options.failPause === true) throw new Error('stop failed')
              },
              drain: () => undefined,
            }
          },
        },
      ],
      shutdownIdentity: () => undefined,
      closeProvider: () => {
        events.push('close-provider')
      },
      writeFence: fence,
      liveWriteHorizon: horizon,
    })
    return { session, events }
  }
  const input = { operationId: 'op-1', provider: 'sqlite' as const, generationId: 'sqlite-1' }

  test('released and serving before any handle starts; engaged after a successful pause; kept through close', async () => {
    const { session, events } = await runtimeSession()
    await session.resume(input)
    await session.pause(input)
    await session.close({ reason: 'provider-switch' })
    expect(events).toEqual([
      'fence:off',
      'start:serving=true',
      'stop',
      'fence:on',
      'close-provider',
    ])
  })

  test('a failed resume is frozen again, and fenced again (implementation gate)', async () => {
    const { session, events } = await runtimeSession({ failStart: true })
    await expect(session.resume(input)).rejects.toThrow('start failed')
    expect(events).toEqual(['fence:off', 'start:serving=true', 'fence:on'])
  })

  test('a failed pause does not engage the fence', async () => {
    const { session, events } = await runtimeSession({ failPause: true })
    await session.resume(input)
    await expect(session.pause(input)).rejects.toThrow('stop failed')
    expect(events).not.toContain('fence:on')
  })
})

describe('the SQLite runtime fence on a real database', () => {
  test('engaged, it refuses writes and BEGIN IMMEDIATE while reads keep working; released, writes work again', async () => {
    const root = mkdtempSync(join(tmpdir(), 'rfc714-fence-'))
    const sqlitePath = join(root, 'db.sqlite')
    const client = openDb({ path: sqlitePath })
    try {
      const head = persistenceHead()
      const pointerPath = join(root, 'database-generation.json')
      writeGenerationPointerV2({
        pointerPath,
        payload: {
          version: 2,
          schemaEpoch: 2,
          generationId: 'dbg_rfc714_fence',
          provider: 'sqlite',
          role: 'installed',
          database: { kind: 'sqlite-file', relativePath: 'db.sqlite' },
          contractDigest: head.contract.contract.digest,
          planDigest: head.sqlite.digest,
          operationId: null,
          manifestDigest: null,
          activatedAt: 1,
          previous: null,
        },
      })
      const runtime = adoptPreparedDatabaseProviderRuntime(
        {
          config: { provider: 'sqlite' } as never,
          sqlitePath,
          generationPointerPath: pointerPath,
          operationsRoot: join(root, 'database-migrations'),
          contract: getLogicalSchemaContract(),
          liveSchema: persistenceSchemaBinding,
        },
        { provider: 'sqlite', client },
      )
      const write = () =>
        databaseSessionFor(client).transaction(async (tx) => {
          await tx
            .update(tablesOf(tx).maintenanceRuns)
            .set({ attempt: sql`attempt` })
            .where(sql`1 = 0`)
        })
      runtime.writeFence.engage()
      expect(runtime.writeFence.engaged()).toBe(true)
      await expect(write()).rejects.toThrow()
      expect(() => client.$client.exec('BEGIN IMMEDIATE')).toThrow(/readonly/)
      expect(await client.select().from(tablesOf(client).maintenanceRuns).limit(1)).toEqual([])
      runtime.writeFence.release()
      await write()
      expect(runtime.liveWriteHorizon.rollbackWindowOpen()).toBe(false)
    } finally {
      client.$client.close()
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('the migration application maps refusals', () => {
  test('a rollback the runner refuses reaches the operation as a conflict', async () => {
    const application = createDatabaseMigrationApplication({
      rollback: async () => {
        throw new DatabaseMigrationRunnerError('database-migration-rollback-restart-required', 'x')
      },
      finalize: async () => {
        throw new DatabaseMigrationRunnerError('database-migration-finalize-not-ready', 'y')
      },
    } as never)
    await expect(
      application.commands.rollback.execute({} as never, { operationId: 'dbm_rfc714map01' }),
    ).rejects.toBeInstanceOf(ConflictError)
    await expect(
      application.commands.finalize.execute({} as never, { operationId: 'dbm_rfc714map01' }),
    ).rejects.toBeInstanceOf(ConflictError)
  })
})
