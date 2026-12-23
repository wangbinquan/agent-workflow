// RFC-712 (RFC-294 P1, R43) — the application work admission and the reordered provider-switch freeze.
//
// Locks: the admission primitive (admit, refuse while closed, abort only the abortable kinds, drain up to a deadline,
// per-kind counts, reopen, failure propagation); the freeze order (refuse requests → close the work admission → drain
// requests and work within ONE deadline → pause the background handles → frozen); the timeout detail; the two failure
// recoveries (before the pause only the work admission reopens; after it the session resumes); the controller and the
// runtime session forwarding the admission as their third pair; the one request classification; the pause waiting for
// a running detached boot step (I-19). Before RFC-712 the freeze paused first and counted only HTTP requests up to
// their response, so after-response work wrote the frozen source.
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createApplicationWork } from '@/platform/background/applicationWork'
import { APPLICATION_WORK_CLOSED_REASON } from '@/platform/contracts/applicationWork'
import { createDatabaseMigrationDaemonAdmission } from '@/modules/system-operations/infrastructure/databaseMigrationDaemonAdmission'
import { isDatabaseMaintenanceControlRequest } from '@/modules/system-operations/domain/maintenanceControlRequest'
import {
  createDaemonProviderSessionController,
  type DaemonProviderSessionLifecycleInput,
  type ManagedDaemonProviderSession,
} from '@/bootstrap/daemonProviderSession'
import { composeDaemonLifecycle } from '@/bootstrap/daemonLifecycleProgram'
import {
  lifecycle as lifecycleInput,
  lifecycleFixture,
  runtimeSession,
} from './helpers/daemonLifecycle'
import { admitsWork, workInFlight } from './helpers/applicationWorkFixture'

const SRC = join(import.meta.dir, '..', 'src')
const read = (path: string): string => readFileSync(join(SRC, path), 'utf8')

describe('RFC-712 application work admission', () => {
  test('admits work, returns its value and counts it by kind while it runs', async () => {
    const { work, control } = createApplicationWork()
    const [first, second, notified] = [
      Promise.withResolvers<string>(),
      Promise.withResolvers<string>(),
      Promise.withResolvers<string>(),
    ]
    const running = work.run('mcp-tool', async () => await first.promise)
    const other = work.run('mcp-tool', async () => await second.promise)
    const notify = work.run('event-notify', async () => await notified.promise)
    expect(await workInFlight(control)).toEqual({ 'event-notify': 1, 'mcp-tool': 2 })
    second.resolve('second')
    notified.resolve('notified')
    expect(await other).toEqual({ admitted: true, value: 'second' })
    expect(await notify).toEqual({ admitted: true, value: 'notified' })
    expect(await workInFlight(control)).toEqual({ 'mcp-tool': 1 })
    first.resolve('first')
    expect(await running).toEqual({ admitted: true, value: 'first' })
    expect(await workInFlight(control)).toEqual({})
  })

  test('refuses new work while closed without running it, and reopens', async () => {
    const { work, control } = createApplicationWork()
    control.close()
    let ran = false
    expect(
      await work.run('webhook-ingress', async () => {
        ran = true
      }),
    ).toEqual({ admitted: false })
    expect(ran).toBe(false)
    control.reopen()
    expect(await work.run('webhook-ingress', async () => 'ok')).toEqual({
      admitted: true,
      value: 'ok',
    })
  })

  test('close aborts only the abortOnClose work, once, with the closed reason', async () => {
    const { work, control } = createApplicationWork()
    const signals: AbortSignal[] = []
    const release = Promise.withResolvers<void>()
    const poll = work.run(
      'mcp-long-poll',
      async (signal) => {
        signals.push(signal)
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()))
        return 'returned early'
      },
      { abortOnClose: true },
    )
    const tool = work.run('mcp-tool', async (signal) => {
      signals.push(signal)
      await release.promise
      return signal.aborted
    })
    control.close()
    control.close()
    expect(await poll).toEqual({ admitted: true, value: 'returned early' })
    expect(signals[0]!.reason).toBe(APPLICATION_WORK_CLOSED_REASON)
    release.resolve()
    expect(await tool).toEqual({ admitted: true, value: false })
  })

  test('drain waits for the admitted work and resolves drained', async () => {
    const { work, control } = createApplicationWork()
    const release = Promise.withResolvers<void>()
    const running = work.run('workspace-finalization', async () => await release.promise)
    control.close()
    let drained: unknown
    const draining = control.drain(Date.now() + 5_000).then((value) => {
      drained = value
    })
    await Bun.sleep(20)
    expect(drained).toBeUndefined()
    release.resolve()
    await draining
    expect(drained).toEqual({ drained: true })
    await running
  })

  test('drain stops at the deadline and lists what is still in flight by kind', async () => {
    const { work, control } = createApplicationWork()
    const release = Promise.withResolvers<void>()
    const held = [
      work.run('mcp-tool', async () => await release.promise),
      work.run('mcp-tool', async () => await release.promise),
      work.run('event-notify', async () => await release.promise),
    ]
    control.close()
    const started = Date.now()
    expect(await control.drain(Date.now() + 40)).toEqual({
      drained: false,
      inFlight: { 'event-notify': 1, 'mcp-tool': 2 },
    })
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(await control.drain(Date.now() - 1)).toMatchObject({ drained: false })
    release.resolve()
    await Promise.all(held)
    expect(await control.drain(Date.now())).toEqual({ drained: true })
  })

  test('a rejected work rejects its run unchanged and still leaves the count', async () => {
    const { work, control } = createApplicationWork()
    const failure = new Error('tool failed')
    await expect(
      work.run('mcp-tool', async () => {
        throw failure
      }),
    ).rejects.toBe(failure)
    expect(await control.drain(Date.now())).toEqual({ drained: true })
  })
})

function admissionFixture(input: {
  readonly calls: string[]
  readonly pause?: () => Promise<void>
  readonly now?: () => number
}) {
  const work = createApplicationWork()
  const deadlines: number[] = []
  const admission = createDatabaseMigrationDaemonAdmission({
    initialProvider: 'sqlite',
    initialGenerationId: 'g1',
    ...(input.now === undefined ? {} : { now: input.now }),
    closeApplicationWork: () => {
      input.calls.push('close-work')
      work.control.close()
    },
    drainApplicationWork: async ({ deadline }) => {
      deadlines.push(deadline)
      input.calls.push('drain-work')
      return await work.control.drain(deadline)
    },
    reopenApplicationWork: () => {
      input.calls.push('reopen-work')
      work.control.reopen()
    },
    pauseBackgroundWriters: async () => {
      input.calls.push('pause')
      await input.pause?.()
    },
    switchProviderComposition: async () => {
      input.calls.push('switch')
    },
    resumeBackgroundWriters: async () => {
      input.calls.push('resume')
      work.control.reopen()
    },
  })
  return { admission, work, deadlines }
}

describe('RFC-712 freeze order and failure recovery', () => {
  test('refuse new requests, close the work, drain both within one deadline, then pause', async () => {
    const calls: string[] = []
    const { admission, work, deadlines } = admissionFixture({ calls })
    const request = Promise.withResolvers<Response>()
    const tool = Promise.withResolvers<void>()
    // An HTTP launch in flight at the freeze: it completes (and claims) before the pause.
    const launch = admission.runBusinessRequest(
      new Request('http://localhost/api/tasks', { method: 'POST' }),
      async () => {
        const response = await request.promise
        calls.push('launch-claimed')
        return response
      },
    )
    const running = work.work.run('mcp-tool', async () => {
      await tool.promise
      calls.push('tool-done')
    })
    const before = Date.now()
    const freezing = admission.migration.freezeAndDrain({
      operationId: 'op',
      sourceGenerationId: 'g1',
      timeoutMs: 30_000,
    })
    await Bun.sleep(5)
    expect(admission.live().phase).toBe('draining')
    expect(calls).toEqual(['close-work', 'drain-work'])
    // One deadline for both drains: the work admission gets the same `now + timeoutMs` the request drain waits for.
    expect(deadlines).toHaveLength(1)
    expect(deadlines[0]!).toBeGreaterThanOrEqual(before + 30_000)
    expect(deadlines[0]!).toBeLessThanOrEqual(Date.now() + 30_000)
    expect(
      (
        await admission.runBusinessRequest(new Request('http://localhost/api/tasks'), async () =>
          Response.json({ unexpected: true }),
        )
      ).status,
    ).toBe(503)
    expect(await work.work.run('mcp-tool', async () => 'late')).toEqual({ admitted: false })
    request.resolve(new Response('created', { status: 201 }))
    tool.resolve()
    expect((await launch).status).toBe(201)
    await running
    await freezing
    expect(admission.live().phase).toBe('frozen')
    expect(calls).toEqual(['close-work', 'drain-work', 'launch-claimed', 'tool-done', 'pause'])
  })

  test('a drain timeout lists the business requests and the work by kind, and reopens without resuming', async () => {
    const calls: string[] = []
    const { admission, work } = admissionFixture({ calls })
    const request = Promise.withResolvers<Response>()
    const tool = Promise.withResolvers<void>()
    const held = admission.runBusinessRequest(
      new Request('http://localhost/api/plugins', { method: 'POST' }),
      async () => await request.promise,
    )
    const running = work.work.run('mcp-tool', async () => await tool.promise)
    const failure = await admission.migration
      .freezeAndDrain({ operationId: 'op', sourceGenerationId: 'g1', timeoutMs: 30 })
      .then(
        () => null,
        (error: unknown) => error,
      )
    expect(failure).toMatchObject({
      code: 'database-admission-drain-timeout',
      details: { activeBusinessRequests: 1, applicationWork: { 'mcp-tool': 1 } },
    })
    expect(String((failure as Error).message)).toContain('mcp-tool=1')
    expect(admission.live()).toMatchObject({ phase: 'open', operationId: null })
    expect(calls).toEqual(['close-work', 'drain-work', 'reopen-work'])
    expect(admitsWork(work.work)).toBe(true)
    request.resolve(new Response('late'))
    tool.resolve()
    await Promise.all([held, running])
  })

  test('only the work in flight fails the drain: the requests alone would have drained', async () => {
    const calls: string[] = []
    const { admission, work } = admissionFixture({ calls })
    const tool = Promise.withResolvers<void>()
    const running = work.work.run('webhook-ingress', async () => await tool.promise)
    await expect(
      admission.migration.freezeAndDrain({
        operationId: 'op',
        sourceGenerationId: 'g1',
        timeoutMs: 20,
      }),
    ).rejects.toMatchObject({
      code: 'database-admission-drain-timeout',
      details: { activeBusinessRequests: 0, applicationWork: { 'webhook-ingress': 1 } },
    })
    expect(calls).not.toContain('pause')
    expect(calls).not.toContain('resume')
    tool.resolve()
    await running
  })

  test('a failure in the pause resumes the session (the pre-RFC-712 recovery)', async () => {
    const calls: string[] = []
    const { admission } = admissionFixture({
      calls,
      pause: async () => {
        throw new Error('pause failed')
      },
    })
    await expect(
      admission.migration.freezeAndDrain({
        operationId: 'op',
        sourceGenerationId: 'g1',
        timeoutMs: 1_000,
      }),
    ).rejects.toThrow('pause failed')
    expect(admission.live().phase).toBe('open')
    expect(calls).toEqual(['close-work', 'drain-work', 'pause', 'resume'])
  })
})

function managedSession(
  provider: 'sqlite' | 'postgresql',
  generationId: string,
  calls: string[],
): ManagedDaemonProviderSession {
  const work = createApplicationWork()
  return Object.freeze({
    provider,
    generationId,
    closeApplicationWork() {
      calls.push(`close-work:${provider}`)
      work.control.close()
    },
    async drainApplicationWork(deadline: number) {
      calls.push(`drain-work:${provider}`)
      return await work.control.drain(deadline)
    },
    reopenApplicationWork() {
      calls.push(`reopen-work:${provider}`)
      work.control.reopen()
    },
    async pause() {
      calls.push(`pause:${provider}`)
    },
    async resume() {
      calls.push(`resume:${provider}`)
    },
    async close() {
      calls.push(`close:${provider}`)
    },
  })
}

describe('RFC-712 the controller and the runtime session forward the work admission', () => {
  test('the controller reaches the current session, for the paused operation only', async () => {
    const calls: string[] = []
    const controller = createDaemonProviderSessionController({
      initial: managedSession('sqlite', 's1', calls),
      factory: { create: async () => managedSession('postgresql', 'p1', calls) },
    })
    const lifecycle: DaemonProviderSessionLifecycleInput = {
      operationId: 'op',
      provider: 'sqlite',
      generationId: 's1',
    }
    controller.closeApplicationWork(lifecycle)
    expect(await controller.drainApplicationWork(lifecycle, Date.now())).toEqual({ drained: true })
    controller.reopenApplicationWork(lifecycle)
    await controller.pauseBackgroundWriters(lifecycle)
    expect(() => controller.closeApplicationWork({ ...lifecycle, operationId: 'other' })).toThrow(
      'daemon provider session belongs to op',
    )
    expect(() => controller.closeApplicationWork({ ...lifecycle, generationId: 'stale' })).toThrow(
      'does not match',
    )
    expect(calls).toEqual([
      'close-work:sqlite',
      'drain-work:sqlite',
      'reopen-work:sqlite',
      'pause:sqlite',
    ])
  })

  test('the runtime session closes the work at creation and on pause, reopens it in resume before the HTTP gate', async () => {
    const work = createApplicationWork()
    const events: string[] = []
    const session = await runtimeSession({
      applicationWork: work.control,
      admission: {
        closeWriterAdmission() {
          events.push(`writer:close:${admitsWork(work.work)}`)
        },
        openWriterAdmission() {
          events.push(`writer:open:${admitsWork(work.work)}`)
        },
        closeWebSocketAdmission() {},
        openWebSocketAdmission() {},
      },
    })
    expect(admitsWork(work.work)).toBe(false)
    session.reopenApplicationWork()
    expect(admitsWork(work.work), 'a frozen session admits no work').toBe(false)
    await session.resume(lifecycleInput)
    expect(admitsWork(work.work)).toBe(true)
    expect(events.at(-1)).toBe('writer:open:true')
    session.closeApplicationWork()
    expect(admitsWork(work.work)).toBe(false)
    session.reopenApplicationWork()
    expect(admitsWork(work.work), 'a running session reopens').toBe(true)
    await session.pause(lifecycleInput)
    expect(admitsWork(work.work)).toBe(false)
    await session.close({ reason: 'daemon-shutdown' })
  })

  test('pause awaits beforePause before it freezes (I-19)', async () => {
    const events: string[] = []
    const detached = Promise.withResolvers<void>()
    const session = await runtimeSession({
      beforePause: async () => {
        events.push('before-pause')
        await detached.promise
        events.push('detached-settled')
      },
      admission: {
        closeWriterAdmission() {
          events.push('writer:close')
        },
        openWriterAdmission() {},
        closeWebSocketAdmission() {},
        openWebSocketAdmission() {},
      },
    })
    await session.resume(lifecycleInput)
    events.length = 0
    const pausing = session.pause(lifecycleInput)
    await Bun.sleep(5)
    expect(events).toEqual(['before-pause'])
    detached.resolve()
    await pausing
    expect(events).toEqual(['before-pause', 'detached-settled', 'writer:close'])
    await session.close({ reason: 'daemon-shutdown' })
  })
})

describe('RFC-712 the lifecycle program: a pause waits for a running detached step (I-19)', () => {
  test('beforePause waits for resource-reverify while it runs, not while it waits for authority', async () => {
    const reverify = Promise.withResolvers<void>()
    const authority = Promise.withResolvers<never>()
    let reverifyStarted = false
    const { input } = lifecycleProgramInput({
      'resource-reverify': async () => {
        reverifyStarted = true
        await reverify.promise
      },
    })
    const program = composeDaemonLifecycle(input)
    const options = program.sessionOptions({
      authority: {
        current: () => ({ kind: 'active' }) as never,
        whenActive: () => authority.promise,
      },
      onActivationFailure() {},
    })
    void program.runPhase('post-ready')
    await Bun.sleep(5)
    expect(reverifyStarted).toBe(false)
    // Blocked on authority: not executing, so a pause does not wait for it.
    await options.beforePause!()
    authority.resolve(undefined as never)
    await Bun.sleep(5)
    expect(reverifyStarted).toBe(true)
    let paused = false
    const pausing = Promise.resolve(options.beforePause!()).then(() => {
      paused = true
    })
    await Bun.sleep(5)
    expect(paused).toBe(false)
    reverify.resolve()
    await pausing
    expect(paused).toBe(true)
  })
})

function lifecycleProgramInput(steps: Record<string, () => Promise<void>>) {
  const fixture = lifecycleFixture()
  for (const [id, step] of Object.entries(steps)) {
    ;(fixture.input.steps as Record<string, unknown>)[id] = step
  }
  return fixture
}

describe('RFC-712 one maintenance control-request classification', () => {
  const cases: ReadonlyArray<readonly [string, boolean]> = [
    ['/api/database', true],
    ['/api/database/migrations/op', true],
    ['/api/health', true],
    ['/api/maintenance/status', true],
    ['/api/tasks', false],
    ['/api/mcp', false],
    ['/ws/tasks', false],
    ['/webhooks/gitlab/aw_whk_token', true],
    ['/', true],
    ['/.well-known/agent-workflow.json', true],
  ]
  for (const [path, control] of cases) {
    test(`${path} → ${control ? 'control' : 'business'}`, () => {
      expect(isDatabaseMaintenanceControlRequest(new Request(`http://localhost${path}`))).toBe(
        control,
      )
    })
  }

  test('both gates read the one classification; neither keeps a copy', () => {
    const migration = read(
      'modules/system-operations/infrastructure/databaseMigrationDaemonAdmission.ts',
    )
    const session = read('modules/system-operations/infrastructure/providerSessionHttpAdmission.ts')
    // Each gate's whole condition is the shared classification — no extra clause can make the two disagree.
    expect(migration).toContain(
      'if (isDatabaseMaintenanceControlRequest(request)) return await next()',
    )
    expect(session).toContain(
      'if (open || isDatabaseMaintenanceControlRequest(request)) return await next()',
    )
    for (const source of [migration, session]) {
      expect(source.match(/isDatabaseMaintenanceControlRequest\(/g)).toHaveLength(1)
      expect(source).not.toMatch(/function is\w*ControlRequest\(/)
      expect(source).not.toContain("path === '/api/maintenance/status'")
    }
  })
})
