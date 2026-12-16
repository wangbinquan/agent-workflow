// RFC-713 (RFC-294 P1, review-2026-12-16 R43; design §0 第 4 条, §3) — a provider switch's freeze covers Intent turns.
//
// Before RFC-713 every Intent turn was fire-and-forget (`void fireTurn`, `void dispatchIntentTurn`): the freeze finished
// in 0–1 ms while a turn ran, and the turn then wrote five rows into the frozen source (`intent_turns` ×2,
// `intent_drafts`, `intent_sessions` ×2) on both engines. Now every turn runs as the application's abortable work: the
// freeze aborts it and waits for it to settle (`intent-run-provider-switch`, retryable); a launch the closed admission
// refuses settles its reservation inside the same request; a queued working-set change a refused successor left behind
// stays `queued` and is resumed by the serving application's queued resumption (a restarted handle re-lists it; a
// second application resumes it exactly once). A daemon shutdown is told apart (`intent-run-daemon-restart`, the code
// its next boot recovery would record anyway), and outside a switch turns, user cancels and the admission's count are
// unchanged.
//
// Both engines, the real HTTP application and the real migration admission wired to the application's work admission
// the way the daemon wires it (closed, then drained, before the pause). The oracle is the statement recorder from
// `frozen` until the held runtime is released and has settled: no insert / update / delete / replace may reach the
// source.
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asc, eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import { DEFAULT_CONFIG, type Config } from '@agent-workflow/shared'
import { createDatabaseMigrationDaemonAdmission } from '@/modules/system-operations/infrastructure/databaseMigrationDaemonAdmission'
import { standaloneSelections } from '@/bootstrap/standalone'
import { composeLocalSystemAgentRunFamilySelection } from '@/bootstrap/runFamilyProviders'
import { launchReservedIntentTurn } from '@/modules/intent/application/dispatcher'
import { createIntentSessionAndReserveTurn } from '@/modules/intent/application/session'
import { intentResourceVisibility } from '@/modules/intent/application/resourceCatalog'
import { composeIntentQueuedResumption } from '@/modules/intent/composition/queuedResumption'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { emptySystemAgentOutputEvidence } from '@/modules/task-execution/application/systemAgentRun'
import type {
  SystemAgentRunOptions,
  SystemAgentRunResult,
} from '@/modules/task-execution/infrastructure/local/nativeSystemAgentRun'
import { describeEachProvider, type ProviderHarness } from './helpers/eachProvider'
import { eventually } from './helpers/eventually'
import {
  registerProviderHttpApplicationLifetime,
  type ProviderHttpApplication,
} from './helpers/providerHttpApplication'
import { createUser } from './helpers/userFixture'
import { createSession } from './helpers/auth/sessionStore'
import { seedBuiltinRuntimes, updateRuntime } from './helpers/runtimeRegistryApplication'
import { runtimeRegistryPersistence } from './helpers/runtimeRegistryPersistence'

const TOKEN = 'rfc713-intent-token'
const open = registerProviderHttpApplicationLifetime()
// Application homes outlive their applications' disposal (which restores the home's config file).
const homes: string[] = []
afterAll(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

const WRITE = /^(insert|update|delete|replace)\b/i
function writesOf(statements: ReadonlyArray<{ readonly sql: string }>): string[] {
  return statements
    .map((statement) => statement.sql.trim().replace(/\s+/g, ' '))
    .filter((sql) => WRITE.test(sql))
    .map((sql) => sql.slice(0, 70))
}

const CHANGESET = JSON.stringify({
  $schema_version: 1,
  ops: [
    {
      opId: 'op-1',
      action: 'create',
      resourceType: 'agent',
      tempRef: '$new:auditor',
      payload: { name: 'auditor', description: 'audits', outputs: ['findings'], bodyMd: 'x' },
    },
  ],
})

function runResult(opts: SystemAgentRunOptions, status: 'ok' | 'aborted'): SystemAgentRunResult {
  const nonce = /nonce="([^"]+)"/.exec(opts.prompt)?.[1] ?? ''
  return {
    status,
    exitCode: status === 'ok' ? 0 : null,
    eventText:
      status === 'ok'
        ? `<workflow-output nonce="${nonce}"><port name="summary">built</port><port name="changeset">${CHANGESET}</port></workflow-output>`
        : '',
    stderrTail: '',
    durationMs: 3,
    scratchDir: '/tmp/rfc713-intent',
    scratchRetained: false,
    outputEvidence: emptySystemAgentOutputEvidence(),
  } as SystemAgentRunResult
}

type Resolvers = ReturnType<typeof Promise.withResolvers<void>>

interface Hold {
  readonly entered: Resolvers
  readonly release: Resolvers
}

/** The runtime every family of the application runs: answers a changeset, unless the next run was asked to hold. */
function createRunner() {
  const state = { calls: 0, aborts: 0 }
  let next: Hold | null = null
  const runFn = async (opts: SystemAgentRunOptions): Promise<SystemAgentRunResult> => {
    state.calls += 1
    const hold = next
    if (hold !== null) {
      next = null
      hold.entered.resolve()
      const signal = opts.abortSignal
      const aborted = new Promise<'aborted'>((resolve) => {
        if (signal?.aborted === true) resolve('aborted')
        signal?.addEventListener('abort', () => resolve('aborted'), { once: true })
      })
      const outcome = await Promise.race([
        hold.release.promise.then(() => 'released' as const),
        aborted,
      ])
      if (outcome === 'aborted') {
        state.aborts += 1
        return runResult(opts, 'aborted')
      }
    }
    return runResult(opts, 'ok')
  }
  return {
    state,
    runFn,
    /** Hold the next run until `release` (or its abort signal). */
    holdNext(): Hold {
      const hold: Hold = {
        entered: Promise.withResolvers<void>(),
        release: Promise.withResolvers<void>(),
      }
      next = hold
      return hold
    },
  }
}

interface IntentSwitchFixture {
  readonly app: ProviderHttpApplication
  readonly admission: ReturnType<typeof createDatabaseMigrationDaemonAdmission>
  readonly runner: ReturnType<typeof createRunner>
  readonly ownerId: string
  readonly token: string
  readonly request: (method: string, path: string, body?: unknown) => Promise<Response>
}

async function openIntentFixture(
  h: ProviderHarness,
  options: {
    /** The background pause / resume the runtime session would run around the application's handles. */
    readonly pause?: (app: ProviderHttpApplication) => Promise<void>
    /** Runs before the work admission reopens (the session starts its handles first, then reopens). */
    readonly resume?: (app: ProviderHttpApplication) => Promise<void>
    readonly seed?: boolean
    readonly ownerId?: string
  } = {},
): Promise<IntentSwitchFixture> {
  const appHome = mkdtempSync(join(tmpdir(), 'aw-rfc713-intent-'))
  homes.push(appHome)
  const runner = createRunner()
  const composed: { app?: ProviderHttpApplication } = {}
  const work = () => {
    if (composed.app === undefined) throw new Error('application not composed yet')
    return composed.app.applicationWork
  }
  // The daemon's wiring: the migration admission reaches the serving application's work admission through the session
  // controller; here the one application stands for the controller's `current()`.
  const admission = createDatabaseMigrationDaemonAdmission({
    initialProvider: h.capabilities.provider,
    initialGenerationId: 'g1',
    closeApplicationWork: () => work().close(),
    drainApplicationWork: ({ deadline }) => work().drain(deadline),
    reopenApplicationWork: () => work().reopen(),
    pauseBackgroundWriters: async () => {
      if (composed.app !== undefined) await options.pause?.(composed.app)
    },
    switchProviderComposition: async () => {},
    resumeBackgroundWriters: async () => {
      if (composed.app !== undefined) await options.resume?.(composed.app)
      work().reopen()
    },
  })
  const app = await open(h.applicationBinding, {
    token: TOKEN,
    dbVersion: 1,
    opencodeVersion: '1.14.25',
    appHome,
    configPath: join(appHome, 'config.json'),
    sourceWriteWindow: { writable: () => admission.live().phase === 'open' },
    intentTestDependencies: { runFn: runner.runFn },
    // Every system agent family (the HTTP one and the queued-resumption worker one) runs the fixture: a resumed turn
    // must never reach a real runtime binary on this machine.
    deploymentSelections: {
      ...standaloneSelections({ appHome }),
      systemAgentRunFamily: (input) =>
        composeLocalSystemAgentRunFamilySelection({ ...input, fixture: { runFn: runner.runFn } }),
    },
  })
  composed.app = app
  if (options.seed !== false) {
    await seedBuiltinRuntimes(runtimeRegistryPersistence(h.db))
    await updateRuntime(runtimeRegistryPersistence(h.db), 'opencode', { model: 'openai/gpt-5' })
  }
  const ownerId =
    options.ownerId ??
    (
      await createUser(h.db, {
        username: `rfc713-${ulid().toLowerCase()}`,
        displayName: 'RFC-713',
        role: 'user',
        password: 'longEnoughPassword',
      })
    ).id
  const token = (await createSession({ db: h.db, userId: ownerId })).token
  const request = async (method: string, path: string, body?: unknown): Promise<Response> => {
    const raw = new Request(`http://localhost${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    return await admission.runBusinessRequest(raw, async () => await app.app.fetch(raw))
  }
  return { app, admission, runner, ownerId, token, request }
}

const FREEZE = { operationId: 'op-713', sourceGenerationId: 'g1', timeoutMs: 5_000 } as const
const REOPEN = { operationId: 'op-713', sourceGenerationId: 'g1' } as const

interface TurnView {
  readonly id: string
  readonly seq: number
  readonly role: string
  readonly kind: string
  readonly code: string | null
}

async function turnsOf(h: ProviderHarness, sessionId: string): Promise<TurnView[]> {
  const { intentTurns } = tablesOf(h.db)
  const rows = await h.db
    .select({
      id: intentTurns.id,
      seq: intentTurns.seq,
      role: intentTurns.role,
      kind: intentTurns.kind,
      content: intentTurns.contentJson,
    })
    .from(intentTurns)
    .where(eq(intentTurns.sessionId, sessionId))
    .orderBy(asc(intentTurns.seq))
  return rows.map((row) => {
    let code: string | null = null
    try {
      const content = JSON.parse(row.content) as { code?: unknown }
      code = typeof content.code === 'string' ? content.code : null
    } catch {
      code = null
    }
    return { id: row.id, seq: Number(row.seq), role: row.role, kind: row.kind, code }
  })
}

async function inFlightOf(h: ProviderHarness, sessionId: string): Promise<string | null> {
  const { intentSessions } = tablesOf(h.db)
  const [row] = await h.db
    .select({ inFlight: intentSessions.inFlightTurnId })
    .from(intentSessions)
    .where(eq(intentSessions.id, sessionId))
  return row?.inFlight ?? null
}

async function workingSetOf(
  h: ProviderHarness,
  sessionId: string,
): Promise<{ state: string; resultingTurnId: string | null }[]> {
  const { intentWorkingSetChanges } = tablesOf(h.db)
  return await h.db
    .select({
      state: intentWorkingSetChanges.state,
      resultingTurnId: intentWorkingSetChanges.resultingTurnId,
    })
    .from(intentWorkingSetChanges)
    .where(eq(intentWorkingSetChanges.sessionId, sessionId))
}

const lastAgentTurn = (turns: readonly TurnView[]): TurnView | undefined =>
  [...turns].reverse().find((turn) => turn.role === 'agent')

async function createSessionThrough(
  fx: IntentSwitchFixture,
  message = 'build me an auditor',
): Promise<{ id: string; turnSeq: number; contextRevision: number }> {
  const created = await fx.request('POST', '/api/intent-sessions', { message })
  expect(created.status).toBe(201)
  return (await created.json()) as { id: string; turnSeq: number; contextRevision: number }
}

/** An agent the owner can mount into a session's working set. */
async function createMountableAgent(fx: IntentSwitchFixture): Promise<string> {
  const response = await fx.request('POST', '/api/agents', {
    name: `ctx-${ulid().toLowerCase().slice(-8)}`,
    description: 'Reusable context',
    outputs: ['findings'],
    bodyMd: 'Audit.',
  })
  expect(response.status).toBe(201)
  return ((await response.json()) as { id: string }).id
}

async function queueWorkingSetChange(
  fx: IntentSwitchFixture,
  session: { id: string; turnSeq: number; contextRevision: number },
  agentId: string,
): Promise<void> {
  const queued = await fx.request('POST', `/api/intent-sessions/${session.id}/working-set`, {
    clientMutationId: ulid(),
    expectedTurnSeq: session.turnSeq,
    expectedContextRevision: session.contextRevision,
    mode: 'after-current',
    delta: { additions: [{ resourceType: 'agent', resourceId: agentId }], removals: [] },
  })
  expect(queued.status).toBe(202)
  expect((await queued.json()) as { state: string }).toMatchObject({ state: 'queued' })
}

describeEachProvider('RFC-713 a provider switch covers Intent turns', (h) => {
  test('a turn running at the freeze is aborted and settles before frozen; nothing writes afterwards; Retry runs it again', async () => {
    const fx = await openIntentFixture(h)
    const hold = fx.runner.holdNext()
    const session = await createSessionThrough(fx)
    await hold.entered.promise
    expect(fx.app.applicationWork.inFlight()).toEqual({ 'intent-turn': 1 })

    const started = Date.now()
    await fx.admission.migration.freezeAndDrain(FREEZE)
    const drainMs = Date.now() - started
    expect(fx.admission.live().phase).toBe('frozen')
    // Settled before `frozen`: the drain waited for the aborted turn.
    const atFrozen = await turnsOf(h, session.id)
    expect(lastAgentTurn(atFrozen)).toMatchObject({
      kind: 'error',
      code: 'intent-run-provider-switch',
    })
    expect(await inFlightOf(h, session.id)).toBeNull()
    expect(fx.app.applicationWork.inFlight()).toEqual({})

    const recording = h.recordStatements()
    hold.release.resolve()
    await Bun.sleep(400)
    recording.stop()
    console.log(
      JSON.stringify({ engine: h.capabilities.provider, case: 'intent-running-turn', drainMs }),
    )
    expect(writesOf(recording.statements)).toEqual([])
    expect(fx.runner.state.aborts).toBe(1)
    expect(await turnsOf(h, session.id)).toEqual(atFrozen)

    // The switch fails and the source reopens: the user retries the interrupted turn.
    await fx.admission.migration.reopenSqlite(REOPEN)
    expect(fx.admission.live().phase).toBe('open')
    expect(fx.app.applicationWork.isOpen()).toBe(true)
    const detail = (await (
      await fx.request('GET', `/api/intent-sessions/${session.id}`)
    ).json()) as {
      session: { contextRevision: number }
      retrySource: { turnId: string; turnSeq: number } | null
    }
    expect(detail.retrySource).not.toBeNull()
    const retried = await fx.request('POST', `/api/intent-sessions/${session.id}/retry`, {
      clientMutationId: ulid(),
      sourceTurnId: detail.retrySource!.turnId,
      expectedTurnSeq: detail.retrySource!.turnSeq,
      expectedContextRevision: detail.session.contextRevision,
    })
    expect(retried.status).toBe(202)
    const settleStarted = Date.now()
    const after = await eventually(
      () => turnsOf(h, session.id),
      (turns) => lastAgentTurn(turns)?.kind === 'changeset',
      { what: 'the retried turn settles' },
    )
    console.log(
      JSON.stringify({
        engine: h.capabilities.provider,
        case: 'intent-retry-after-reopen',
        settleMs: Date.now() - settleStarted,
      }),
    )
    expect(after.filter((turn) => turn.role === 'agent').map((turn) => turn.kind)).toEqual([
      'error',
      'changeset',
    ])
    expect(await inFlightOf(h, session.id)).toBeNull()
  })

  test('a launch the closed admission refuses settles its reservation inside the request (create and message)', async () => {
    const fx = await openIntentFixture(h)
    // An idle session to send a message to (created while open; its turn settles).
    const existing = await createSessionThrough(fx, 'first')
    await eventually(
      () => turnsOf(h, existing.id),
      (turns) => lastAgentTurn(turns)?.kind === 'changeset',
      { what: 'the first turn settles' },
    )
    const callsBefore = fx.runner.state.calls

    // The freeze closed the admission while these requests were in flight (the business gate admitted them).
    fx.app.applicationWork.close()
    const created = await fx.app.app.fetch(
      new Request('http://localhost/api/intent-sessions', {
        method: 'POST',
        headers: { authorization: `Bearer ${fx.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ message: 'build me an auditor' }),
      }),
    )
    expect(created.status).toBe(201)
    const sessionId = ((await created.json()) as { id: string }).id
    // Already settled when the response arrives: nothing is left in flight.
    expect(lastAgentTurn(await turnsOf(h, sessionId))).toMatchObject({
      kind: 'error',
      code: 'intent-run-provider-switch',
    })
    expect(await inFlightOf(h, sessionId)).toBeNull()
    const recording = h.recordStatements()
    await Bun.sleep(200)
    recording.stop()
    expect(writesOf(recording.statements)).toEqual([])

    const messaged = await fx.app.app.fetch(
      new Request(`http://localhost/api/intent-sessions/${existing.id}/messages`, {
        method: 'POST',
        headers: { authorization: `Bearer ${fx.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ message: 'and one more thing' }),
      }),
    )
    expect(messaged.status).toBe(202)
    expect(lastAgentTurn(await turnsOf(h, existing.id))).toMatchObject({
      kind: 'error',
      code: 'intent-run-provider-switch',
    })
    expect(await inFlightOf(h, existing.id)).toBeNull()
    const afterMessage = h.recordStatements()
    await Bun.sleep(200)
    afterMessage.stop()
    expect(writesOf(afterMessage.statements)).toEqual([])
    // The runtime never ran for either refused turn.
    expect(fx.runner.state.calls).toBe(callsBefore)
    expect(fx.app.applicationWork.inFlight()).toEqual({})
  })

  test('a queued working-set change stays queued through the freeze; the restarted queued resumption re-lists it and runs it', async () => {
    let handle: { stop(): void; drain(): Promise<void> } | null = null
    const fx = await openIntentFixture(h, {
      // The session's pause stops the application's queued-resumption handle and drains it.
      pause: async () => {
        handle?.stop()
        await handle?.drain()
        handle = null
      },
      // The session's resume starts the handles before it reopens the work admission: the restarted handle's first
      // launch may meet the still-closed admission (the boot race) and must retry, not settle the change.
      resume: async (app) => {
        handle = app.runtime.intentModules.queuedResumption.runtimeFactory.start()
        await Bun.sleep(150)
      },
    })
    handle = fx.app.runtime.intentModules.queuedResumption.runtimeFactory.start()
    const agentId = await createMountableAgent(fx)
    const hold = fx.runner.holdNext()
    const session = await createSessionThrough(fx, 'build with late context')
    await hold.entered.promise
    await queueWorkingSetChange(fx, session, agentId)

    await fx.admission.migration.freezeAndDrain(FREEZE)
    expect(fx.admission.live().phase).toBe('frozen')
    expect(lastAgentTurn(await turnsOf(h, session.id))).toMatchObject({
      kind: 'error',
      code: 'intent-run-provider-switch',
    })
    // The refused successor left the change queued: nothing reserved that nobody runs.
    expect(await workingSetOf(h, session.id)).toEqual([{ state: 'queued', resultingTurnId: null }])
    expect(await inFlightOf(h, session.id)).toBeNull()
    const recording = h.recordStatements()
    hold.release.resolve()
    await Bun.sleep(400)
    recording.stop()
    expect(writesOf(recording.statements)).toEqual([])
    expect(await workingSetOf(h, session.id)).toEqual([{ state: 'queued', resultingTurnId: null }])

    const callsBefore = fx.runner.state.calls
    const reopened = Date.now()
    await fx.admission.migration.reopenSqlite(REOPEN)
    const applied = await eventually(
      () => workingSetOf(h, session.id),
      (changes) => changes[0]?.state === 'applied',
      { what: 'the queued change is resumed after reopen', timeoutMs: 8_000 },
    )
    console.log(
      JSON.stringify({
        engine: h.capabilities.provider,
        case: 'intent-queued-resumed-after-reopen',
        resumedMs: Date.now() - reopened,
      }),
    )
    expect(applied[0]?.resultingTurnId).not.toBeNull()
    await eventually(
      () => turnsOf(h, session.id),
      (turns) => lastAgentTurn(turns)?.kind === 'changeset',
      { what: 'the successor turn settles' },
    )
    expect(fx.runner.state.calls).toBe(callsBefore + 1)
    expect(await inFlightOf(h, session.id)).toBeNull()
    const pendingHandle = handle as { stop(): void; drain(): Promise<void> } | null
    pendingHandle?.stop()
    await pendingHandle?.drain()
  })

  // Design gate: a freeze that fails in its drain reopens the work admission without restarting any handle, so the
  // restart's re-list never runs; the refused successor must reach the running queued resumption (`deferQueued`).
  test('a freeze that fails in its drain reopens without a handle restart; the deferred successor still runs', async () => {
    const fx = await openIntentFixture(h)
    const handle = fx.app.runtime.intentModules.queuedResumption.runtimeFactory.start()
    try {
      const agentId = await createMountableAgent(fx)
      const hold = fx.runner.holdNext()
      const session = await createSessionThrough(fx, 'build with late context')
      await hold.entered.promise
      await queueWorkingSetChange(fx, session, agentId)
      // A business request still in flight holds the drain past its deadline.
      const held = Promise.withResolvers<Response>()
      const inFlight = fx.admission.runBusinessRequest(
        new Request('http://localhost/api/tasks'),
        () => held.promise,
      )
      const failure = await fx.admission.migration
        .freezeAndDrain({ ...FREEZE, timeoutMs: 300 })
        .then(
          () => null,
          (error: unknown) => error,
        )
      expect(failure).toMatchObject({ code: 'database-admission-drain-timeout' })
      expect(fx.admission.live().phase).toBe('open')
      expect(fx.app.applicationWork.isOpen()).toBe(true)
      expect(lastAgentTurn(await turnsOf(h, session.id))).toMatchObject({
        kind: 'error',
        code: 'intent-run-provider-switch',
      })
      const applied = await eventually(
        () => workingSetOf(h, session.id),
        (changes) => changes[0]?.state === 'applied',
        { what: 'the deferred successor runs once the admission reopened', timeoutMs: 8_000 },
      )
      expect(applied[0]?.resultingTurnId).not.toBeNull()
      await eventually(
        () => turnsOf(h, session.id),
        (turns) => lastAgentTurn(turns)?.kind === 'changeset',
        { what: 'the successor turn settles' },
      )
      held.resolve(new Response('ok'))
      await inFlight
    } finally {
      handle.stop()
      await handle.drain()
    }
  })

  test('a second application on the same database resumes the change the frozen source left queued, exactly once', async () => {
    const source = await openIntentFixture(h)
    const agentId = await createMountableAgent(source)
    const hold = source.runner.holdNext()
    const session = await createSessionThrough(source, 'build with late context')
    await hold.entered.promise
    await queueWorkingSetChange(source, session, agentId)
    await source.admission.migration.freezeAndDrain(FREEZE)
    hold.release.resolve()
    expect(await workingSetOf(h, session.id)).toEqual([{ state: 'queued', resultingTurnId: null }])

    // The candidate: another application on the same database. Its boot recovery lists the queued sessions and hands
    // them to its queued resumption — twice here (a notification racing a second one), still exactly one successor.
    const candidate = await openIntentFixture(h, { seed: false, ownerId: source.ownerId })
    const intent = candidate.app.runtime.intentModules
    const handle = intent.queuedResumption.runtimeFactory.start()
    try {
      const queued = await intent.persistence.listQueuedWorkingSetSessionIds()
      expect(queued).toContain(session.id)
      intent.queuedResumption.enqueue(queued)
      intent.queuedResumption.enqueue(queued)
      const applied = await eventually(
        () => workingSetOf(h, session.id),
        (changes) => changes[0]?.state === 'applied',
        { what: 'the candidate resumes the queued change', timeoutMs: 8_000 },
      )
      expect(applied[0]?.resultingTurnId).not.toBeNull()
      await eventually(
        () => turnsOf(h, session.id),
        (turns) => lastAgentTurn(turns)?.kind === 'changeset',
        { what: 'the successor settles on the candidate' },
      )
      await Bun.sleep(200)
      expect(candidate.runner.state.calls).toBe(1)
      const agentTurns = (await turnsOf(h, session.id)).filter((turn) => turn.role === 'agent')
      expect(agentTurns.map((turn) => [turn.kind, turn.code])).toEqual([
        ['error', 'intent-run-provider-switch'],
        ['changeset', null],
      ])
      // The frozen source never ran it.
      expect(source.runner.state.calls).toBe(1)
    } finally {
      handle.stop()
      await handle.drain()
    }
  })

  test('a daemon shutdown is told apart: the running turn settles intent-run-daemon-restart, as a refused launch does', async () => {
    const fx = await openIntentFixture(h)
    const hold = fx.runner.holdNext()
    const session = await createSessionThrough(fx)
    await hold.entered.promise
    fx.app.applicationWork.close('daemon-shutdown')
    const turns = await eventually(
      () => turnsOf(h, session.id),
      (rows) => lastAgentTurn(rows)?.kind === 'error',
      { what: 'the aborted turn settles' },
    )
    expect(lastAgentTurn(turns)).toMatchObject({ kind: 'error', code: 'intent-run-daemon-restart' })
    expect(fx.runner.state.aborts).toBe(1)
    hold.release.resolve()

    const refused = await fx.app.app.fetch(
      new Request('http://localhost/api/intent-sessions', {
        method: 'POST',
        headers: { authorization: `Bearer ${fx.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ message: 'during shutdown' }),
      }),
    )
    expect(refused.status).toBe(201)
    const refusedId = ((await refused.json()) as { id: string }).id
    expect(lastAgentTurn(await turnsOf(h, refusedId))).toMatchObject({
      kind: 'error',
      code: 'intent-run-daemon-restart',
    })
    expect(await inFlightOf(h, refusedId)).toBeNull()
  })

  test('a reservation launched while closed (the chained graph-repair path) is settled and announced', async () => {
    const fx = await openIntentFixture(h)
    const intent = fx.app.runtime.intentModules
    const actor = await intent.dispatch.ownerAdmission.admitOwner(fx.ownerId)
    expect(actor).not.toBeNull()
    const { session, reservation } = await createIntentSessionAndReserveTurn(
      intent.persistence,
      intentResourceVisibility(intent.resourceCatalogFor(actor!)),
      actor!,
      { message: 'reserved, not yet launched' },
    )
    expect(await inFlightOf(h, session.id)).toBe(reservation.turnId)
    fx.app.applicationWork.close()
    const published: { type: string; turnId?: string }[] = []
    const deferred: string[] = []
    const launched = await launchReservedIntentTurn(
      {
        ...intent.dispatch,
        configSnapshot: DEFAULT_CONFIG as Config,
        events: {
          publish: (event) => {
            published.push(event as { type: string; turnId?: string })
          },
        },
        deferQueued: (sessionId) => {
          deferred.push(sessionId)
        },
      },
      session.id,
      actor!,
      reservation,
    )
    expect(launched).toBe(false)
    // Implementation gate: a change queued behind the settled reservation (a graph repair keeps the in-flight slot) is
    // handed to the queued resumption, like a refused successor.
    expect(deferred).toEqual([session.id])
    const agent = (await turnsOf(h, session.id)).find((turn) => turn.id === reservation.turnId)
    expect(agent).toMatchObject({ kind: 'error', code: 'intent-run-provider-switch' })
    expect(await inFlightOf(h, session.id)).toBeNull()
    expect(published).toEqual([
      expect.objectContaining({ type: 'intent.turn.finished', turnId: reservation.turnId }),
    ])
    expect(fx.runner.state.calls).toBe(0)
  })

  test('outside a switch: turns settle as before, a user cancel stays intent-run-aborted, the admission counts each turn', async () => {
    const fx = await openIntentFixture(h)
    const hold = fx.runner.holdNext()
    const session = await createSessionThrough(fx)
    await hold.entered.promise
    expect(fx.app.applicationWork.inFlight()).toEqual({ 'intent-turn': 1 })
    hold.release.resolve()
    await eventually(
      () => turnsOf(h, session.id),
      (turns) => lastAgentTurn(turns)?.kind === 'changeset',
      { what: 'the turn settles' },
    )
    await eventually(
      async () => fx.app.applicationWork.inFlight(),
      (inFlight) => Object.keys(inFlight).length === 0,
      { what: 'the admission count returns to zero' },
    )

    const cancelHold = fx.runner.holdNext()
    const canceled = await createSessionThrough(fx, 'cancel me')
    await cancelHold.entered.promise
    const cancel = await fx.request('POST', `/api/intent-sessions/${canceled.id}/cancel-turn`, {})
    expect(cancel.status).toBe(200)
    expect((await cancel.json()) as { aborted: boolean }).toEqual({ aborted: true })
    const turns = await eventually(
      () => turnsOf(h, canceled.id),
      (rows) => lastAgentTurn(rows)?.kind === 'error',
      { what: 'the canceled turn settles' },
    )
    expect(lastAgentTurn(turns)).toMatchObject({ kind: 'error', code: 'intent-run-aborted' })
    expect(fx.admission.live().phase).toBe('open')
    expect(fx.app.applicationWork.isOpen()).toBe(true)
    await eventually(
      async () => fx.app.applicationWork.inFlight(),
      (inFlight) => Object.keys(inFlight).length === 0,
      { what: 'the canceled turn leaves the admission' },
    )
  })
})

// RFC-713 design §0 第 4 条: the queued resumption's own lifetime — deferral, retention across a stop, the re-list.
describe('RFC-713 queued Intent resumption: deferred sessions and the re-list on restart', () => {
  const config: Config = { ...structuredClone(DEFAULT_CONFIG) }

  test('sessions the closed admission deferred are retried until accepted; the first start never re-lists', async () => {
    const calls: (readonly string[])[] = []
    let refusals = 2
    let relists = 0
    const bindings = composeIntentQueuedResumption({
      configuration: { read: () => config },
      async resume(sessionIds) {
        calls.push([...sessionIds])
        if (refusals > 0) {
          refusals -= 1
          return sessionIds
        }
        return []
      },
      relist: async () => {
        relists += 1
        return ['listed']
      },
      onError(error) {
        throw error
      },
      retryMs: 20,
    })
    const handle = bindings.runtimeFactory.start()
    try {
      bindings.enqueue(['s1'])
      await eventually(
        async () => calls.length,
        (count) => count >= 3,
        { what: 'two retries after two refusals' },
      )
      await Bun.sleep(60)
      expect(calls).toEqual([['s1'], ['s1'], ['s1']])
      expect(relists).toBe(0)
    } finally {
      handle.stop()
      await handle.drain()
    }
  })

  test('a stop keeps what is still deferred; the next start admits it with the re-listed sessions', async () => {
    const calls: (readonly string[])[] = []
    let refuse = true
    const bindings = composeIntentQueuedResumption({
      configuration: { read: () => config },
      async resume(sessionIds) {
        calls.push([...sessionIds])
        return refuse ? sessionIds : []
      },
      relist: async () => ['listed', 's1'],
      onError(error) {
        throw error
      },
      retryMs: 20,
    })
    const first = bindings.runtimeFactory.start()
    bindings.enqueue(['s1'])
    await eventually(
      async () => calls.length,
      (count) => count >= 2,
      { what: 'the deferred session is retried while the handle runs' },
    )
    first.stop()
    await first.drain()
    const afterStop = calls.length
    await Bun.sleep(80)
    // Stopped: no further attempt.
    expect(calls.length).toBe(afterStop)

    refuse = false
    const second = bindings.runtimeFactory.start()
    try {
      await eventually(
        async () => calls.length,
        (count) => count > afterStop,
        { what: 'the restart admits the retained and re-listed sessions' },
      )
      await Bun.sleep(60)
      // One batch: the retained session and the re-listed ones, deduplicated, accepted at once.
      expect(calls.slice(afterStop)).toEqual([['s1', 'listed']])
    } finally {
      second.stop()
      await second.drain()
    }
  })

  test('without a re-list (an older composition) a restart admits only what it retained', async () => {
    const calls: (readonly string[])[] = []
    const bindings = composeIntentQueuedResumption({
      configuration: { read: () => config },
      async resume(sessionIds) {
        calls.push([...sessionIds])
      },
      onError(error) {
        throw error
      },
    })
    const first = bindings.runtimeFactory.start()
    first.stop()
    await first.drain()
    const second = bindings.runtimeFactory.start()
    await Bun.sleep(50)
    second.stop()
    await second.drain()
    expect(calls).toEqual([])
  })
})
