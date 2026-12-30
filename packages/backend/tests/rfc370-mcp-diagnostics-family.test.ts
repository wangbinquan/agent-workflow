// RFC-370: ordinary diagnostics use one selected prototype family and opaque
// execution identities. (RFC-370 v2 P1 retired the root-completeness AST pins that
// reconstructed the pre-RFC-370 daemon roots through inverse transforms.)
import { uncheckedRounds } from './helpers/jobOutcomes'
import { insertOne } from '@/platform/persistence/singleInsert'
import { createMcpRuntimeTestsRealtimeTopic } from '@/modules/resource-catalog/composition'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { eq } from 'drizzle-orm'
import type { Mcp } from '@agent-workflow/shared'
import { SYSTEM_USER_ID } from '@agent-workflow/shared'
import { buildActor } from './helpers/auth/actor'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { AuthorityClaimRegistry } from './helpers/operationContext'
import { composeMcpCatalog } from '@/modules/resource-catalog/composition/mcpOperations'
import { composeResourceCatalogFor } from '@/modules/resource-catalog/composition/providerResourceCatalog'
import { composeMcpRuntimeTestProvider } from '@/modules/resource-catalog/composition/mcpRuntimeTestPersistence'
import { createMcpDiagnosticsApplication } from '@/modules/resource-catalog/composition/mcpDiagnostics'
import { createLocalMcpDiagnosticsApplication } from '@/modules/resource-catalog/composition/localMcpDiagnostics'
import { createLocalMcpDiagnosticsEffects } from '@/modules/resource-catalog/infrastructure/local/mcpDiagnosticsEffects'
import type { McpDiagnosticsApplication } from '@/modules/resource-catalog/application/mcps/runtimeDiagnostics'
import type {
  McpDiagnosticsEffects,
  McpDiagnosticRuntime,
  McpDiagnosticRunResult,
  McpDiagnosticTurnStart,
  ResolvedTestRuntime,
} from '@/modules/resource-catalog/application/mcps/runtimeDiagnosticsEffects'
import type {
  McpRuntimeTestPersistence,
  McpRuntimeTestSessionRecord,
  McpRuntimeTestTurnRecord,
} from '@/modules/resource-catalog/application/mcps/runtimeTestPersistence'
import { ResourceOperationCoordinator } from '@/modules/resource-catalog/infrastructure/resourceOperationCoordinator'
import { mcpOperationConfigHashOf } from '@/modules/resource-catalog/domain/mcpOperationRevision'
import { describeEachProvider } from './helpers/eachProvider'
import { createDatabaseHostedExecutionControl } from '@/modules/system-operations/infrastructure/hostedExecutionControl'
import { composeLocalMcpDiagnosticRunnerSelection } from '@/bootstrap/runFamilyProviders'
import { QUIET_ACL_CHANGE_NOTICE } from './helpers/webSocketRevalidation'
import { createAccountDirectoryReads } from './helpers/accountDirectoryReads'
import { composeResourceAclContributions } from '@/bootstrap/resourceAclContributions'

const actor = buildActor({
  user: {
    id: SYSTEM_USER_ID,
    username: SYSTEM_USER_ID,
    displayName: 'System',
    role: 'admin',
    status: 'active',
  },
  source: 'daemon',
})
const applications: McpDiagnosticsApplication[] = []
// Dispose inside the test callback, before provider cleanup restores bindings.
function applicationTest(name: string, action: () => Promise<void>) {
  test(name, async () => {
    try {
      await action()
    } finally {
      for (const app of applications.splice(0)) await app.dispose()
    }
  })
}

class PortableDiagnostics implements McpDiagnosticsEffects {
  #clock = 1000
  #starts = new WeakMap<object, Parameters<McpDiagnosticsEffects['captureTurnStart']>[0]>()
  #executions = new Map<string, object>()
  readonly calls: string[] = []
  readonly reaped: string[] = []
  readonly runtime: ResolvedTestRuntime
  hold = false
  failResolution: Error | null = null
  constructor(
    readonly persistence: McpRuntimeTestPersistence,
    row: McpDiagnosticRuntime,
  ) {
    this.runtime = {
      row,
      label: 'selected-runtime-display-only',
      target: { kind: 'mcp-diagnostic-runtime-target', reference: Object.freeze({}) },
      snapshotJson: JSON.stringify({ protocol: row.protocol, selected: 'portable-diagnostics' }),
    }
  }
  #receiver() {
    expect<PortableDiagnostics>(this).toBeInstanceOf(PortableDiagnostics)
  }
  now() {
    this.#receiver()
    return this.#clock
  }
  setTimeout(callback: () => void, delay: number) {
    this.#receiver()
    const timer = setTimeout(callback, delay)
    return { cancel: () => clearTimeout(timer), unref: () => timer.unref() }
  }
  setInterval(callback: () => void, delay: number) {
    this.#receiver()
    const timer = setInterval(callback, delay)
    return { cancel: () => clearInterval(timer), unref: () => timer.unref() }
  }
  async resolveRuntime(name: string | null) {
    this.#receiver()
    this.calls.push('resolve:' + name)
    if (this.failResolution !== null) throw this.failResolution
    return this.runtime
  }
  supportsSession() {
    this.#receiver()
    return true
  }
  createNativeSessionId(runtime: ResolvedTestRuntime) {
    this.#receiver()
    expect(runtime).toBe(this.runtime)
    return '2fb0be7c-1147-4b61-987e-bbd826b48505'
  }
  workspaceReference(id: string) {
    this.#receiver()
    return 'selected-workspace:' + id
  }
  workspaceExists(session: { readonly id: string; readonly scratchRoot: string }) {
    this.#receiver()
    return session.scratchRoot === 'selected-workspace:' + session.id
  }
  cleanupWorkspace() {
    this.#receiver()
    return { cleanupState: 'complete' as const, cleanupErrorCode: null }
  }
  async currentMcpHash(mcp: Mcp) {
    this.#receiver()
    return mcpOperationConfigHashOf(mcp)
  }
  broadcast(id: string) {
    this.#receiver()
    this.calls.push('broadcast:' + id)
  }
  hasExecution(turn: McpRuntimeTestTurnRecord) {
    this.#receiver()
    return this.#executions.has(turn.id)
  }
  registerExecution(id: string) {
    this.#receiver()
    this.#executions.set(id, Object.freeze({}))
  }
  async reapTurn(turn: McpRuntimeTestTurnRecord, readNow: () => number) {
    this.#receiver()
    expect(readNow()).toBe(this.#clock)
    this.reaped.push(turn.id)
    this.#executions.delete(turn.id)
    return 'killed' as const
  }
  async recoverReapedTurn(input: Parameters<McpDiagnosticsEffects['recoverReapedTurn']>[0]) {
    this.#receiver()
    input.readNow()
    return true
  }
  captureTurnStart(
    input: Parameters<McpDiagnosticsEffects['captureTurnStart']>[0],
  ): McpDiagnosticTurnStart {
    this.#receiver()
    this.calls.push('capture:' + input.turn.id)
    const reference = Object.freeze({})
    this.#starts.set(reference, input)
    return { kind: 'mcp-diagnostic-turn-start', reference }
  }
  async runTurn(
    input: Parameters<McpDiagnosticsEffects['runTurn']>[0],
  ): Promise<McpDiagnosticRunResult> {
    this.#receiver()
    expect(input.runtime).toBe(this.runtime)
    const start = this.#starts.get(input.turnStart.reference)
    if (start === undefined) throw new Error('wrong selected start participant')
    expect(start.session).toBe(input.session)
    expect(start.turn).toBe(input.turn)
    await input.assertSpawnAllowed()
    // The fixture projects the original SQL receipt with no PID. Its selected
    // execution identity stays private, rather than occupying the PID column.
    const admitted = await this.persistence.recordSpawn({
      sessionId: start.session.id,
      turnId: start.turn.id,
      pid: null,
      spawnedAt: start.readNow(),
      spawnBinaryPath: input.runtime.label,
      fenceAt: start.readNow(),
    })
    if (!admitted) throw new Error('mcp-test-spawn-canceled-before-prompt')
    this.registerExecution(input.turn.id)
    this.calls.push('run:' + input.turn.id)
    const sessionId = input.session.runtimeSessionId!
    await input.sink.setRootSessionId(sessionId)
    await input.sink.append({
      ts: this.#clock,
      kind: 'text',
      payload: JSON.stringify({
        type: 'text',
        sessionID: sessionId,
        messageID: input.turn.id,
        part: { type: 'text', text: 'selected response' },
      }),
      sessionId,
      parentSessionId: null,
      source: 'stream',
      externalEventId: input.turn.id,
    })
    if (this.hold && !input.signal.aborted)
      await new Promise<void>((yes) =>
        input.signal.addEventListener('abort', () => yes(), { once: true }),
      )
    this.#executions.delete(input.turn.id)
    return {
      status: input.signal.aborted ? 'aborted' : 'ok',
      exitCode: input.signal.aborted ? null : 0,
      stderrTail: '',
      durationMs: 1,
      capturedSessionId: sessionId,
      verifyAfterCapture: async () => {
        this.#receiver()
        this.calls.push('verify:' + input.turn.id)
        return undefined
      },
    }
  }
  failedResult(
    _session: McpRuntimeTestSessionRecord,
    aborted: boolean,
    durationMs: number,
  ): McpDiagnosticRunResult {
    this.#receiver()
    return {
      status: aborted ? 'aborted' : 'spawn-failed',
      exitCode: null,
      stderrTail: '',
      durationMs,
      verifyAfterCapture: async () => undefined,
    }
  }
}

async function fixture(db: PersistenceDb, protocol: McpDiagnosticRuntime['protocol'] = 'opencode') {
  const { runtimes, mcps } = tablesOf(db)
  await insertOne(db, runtimes, {
    id: 'portable-runtime',
    name: 'portable',
    protocol,
    enabled: true,
  })
  await insertOne(db, mcps, {
    id: 'portable-mcp',
    name: 'portable',
    description: '',
    type: 'local',
    config: JSON.stringify({ command: ['unused-mcp'] }),
    enabled: true,
    ownerUserId: SYSTEM_USER_ID,
    visibility: 'private',
  })
  const catalog = composeMcpCatalog({
    aclChangeNotice: QUIET_ACL_CHANGE_NOTICE,
    db,
    coordinator: new ResourceOperationCoordinator(),
    nextMutationTimestamp: async (mcp) => mcp.updatedAt + 1,
    runtime: { prepareDelete: async () => {}, reconcileDurableIntents: async () => {} },
    lifecycle: { transitionMutation: async () => {}, deletePrepared: async () => {} },
    resourceCatalog: composeResourceCatalogFor({
      aclContributions: composeResourceAclContributions(),
      accounts: createAccountDirectoryReads,
      db,
    }),
  })
  const authority = new AuthorityClaimRegistry().mintDirectAuthority(
    { userId: actor.user.id, source: actor.source },
    { ...actor, userId: actor.user.id },
  ).actor
  const mcp = await catalog.queries.get(authority, { id: 'portable-mcp' })
  if (mcp === null) throw new Error('missing real MCP fixture')
  const row: McpDiagnosticRuntime = {
    id: 'portable-runtime',
    name: 'portable',
    protocol,
    binaryPath: null,
    enabled: true,
    configDirEnv: null,
    configDirName: null,
    probeFence: 0,
    model: null,
    variant: null,
    temperature: null,
    steps: null,
    maxSteps: null,
    isSandbox: false,
  }
  const provider = composeMcpRuntimeTestProvider(db),
    effects = new PortableDiagnostics(provider.persistence, row)
  const app = createMcpDiagnosticsApplication({
    ...provider,
    effects,
    loadMcp: async () => mcp,
    rounds: uncheckedRounds(),
  })
  applications.push(app)
  return { db, mcp, row, provider, effects, app }
}
async function waitFor(check: () => Promise<boolean>) {
  const deadline = Date.now() + 2000
  while (!(await check())) {
    if (Date.now() >= deadline) throw new Error('MCP selected family did not settle')
    await new Promise<void>((yes) => setTimeout(yes, 5))
  }
}
function request(mcp: Mcp) {
  return {
    expectedMcpConfigHash: mcpOperationConfigHashOf(mcp),
    runtimeName: 'portable',
    message: 'selected execution',
    clientCreateId: 'portable-create',
    clientMessageId: 'portable-message',
  }
}

describeEachProvider('RFC-370 selected complete MCP diagnostics family', (harness) => {
  for (const protocol of ['opencode', 'claude-code'] as const) {
    applicationTest(
      protocol + ' uses inherited effects, target/start identity, real receipts and capture',
      async () => {
        const h = await fixture(harness.db, protocol),
          input = request(h.mcp)
        const receipt = await h.app.create(actor, h.mcp, input)
        await waitFor(
          async () => (await h.app.get(actor, h.mcp.id, receipt.sessionId)).inFlightTurnId === null,
        )
        const replay = await h.app.create(actor, h.mcp, input)
        expect(replay).toEqual(receipt)
        expect(h.effects.calls.filter((call) => call.startsWith('run:'))).toEqual([
          'run:' + receipt.acceptedTurnId,
        ])
        expect(h.effects.calls).toContain('verify:' + receipt.acceptedTurnId)
        const saved = await h.provider.persistence.loadSession(receipt.sessionId)
        expect(saved?.runtimeBinaryPath).toBe('selected-runtime-display-only')
        expect(saved?.scratchRoot).toBe('selected-workspace:' + receipt.sessionId)
        const turn = await h.provider.persistence.loadTurn(receipt.acceptedTurnId)
        expect(turn?.pid).toBeNull()
        expect(turn?.status).toBe('succeeded')
        expect((await h.app.get(actor, h.mcp.id, receipt.sessionId)).nativeSessionReady).toBe(true)
      },
    )
  }
  applicationTest('selected resolution failures reserve no session or turn', async () => {
    const h = await fixture(harness.db),
      error = new Error('selected target unavailable')
    h.effects.failResolution = error
    await expect(h.app.create(actor, h.mcp, request(h.mcp))).rejects.toBe(error)
    const { mcpRuntimeTestSessions, mcpRuntimeTestTurns } = tablesOf(harness.db)
    expect(await harness.db.select().from(mcpRuntimeTestSessions)).toEqual([])
    expect(await harness.db.select().from(mcpRuntimeTestTurns)).toEqual([])
    expect(h.effects.calls.some((call) => call.startsWith('capture:'))).toBe(false)
  })
  applicationTest(
    'cancel reaches the same selected invocation and preserves durable canceled state',
    async () => {
      const h = await fixture(harness.db)
      h.effects.hold = true
      const receipt = await h.app.create(actor, h.mcp, request(h.mcp))
      await waitFor(async () => h.effects.calls.includes('run:' + receipt.acceptedTurnId))
      await h.app.cancel(actor, h.mcp.id, receipt.sessionId, { turnId: receipt.acceptedTurnId })
      await waitFor(
        async () => (await h.app.get(actor, h.mcp.id, receipt.sessionId)).inFlightTurnId === null,
      )
      expect((await h.provider.persistence.loadTurn(receipt.acceptedTurnId))?.status).toBe(
        'canceled',
      )
    },
  )
  applicationTest(
    'boot recovery selects opaque execution existence even when the legacy PID is null',
    async () => {
      const h = await fixture(harness.db)
      const receipt = await h.provider.persistence.create({
        mcpId: h.mcp.id,
        ownerUserId: actor.user.id,
        clientCreateId: 'boot-create',
        requestDigest: createHash('sha256').update('boot').digest('hex'),
        sessionId: 'portable-boot',
        turnId: 'portable-boot-turn',
        mcpConfigHash: mcpOperationConfigHashOf(h.mcp),
        runtimeRowId: h.row.id,
        runtimeName: h.row.name,
        runtimeProtocol: h.row.protocol,
        runtimeSnapshotJson: h.effects.runtime.snapshotJson,
        runtimeBinaryPath: h.effects.runtime.label,
        runtimeSessionId: null,
        scratchRoot: 'selected-workspace:portable-boot',
        message: 'boot',
        clientMessageId: 'boot-message',
        now: 1000,
        hardDeadlineAt: 301000,
        receiptExpiresAt: 601000,
      })
      expect((await h.provider.persistence.loadTurn(receipt.acceptedTurnId))?.pid).toBeNull()
      h.effects.registerExecution(receipt.acceptedTurnId)
      await h.app.start()
      expect(h.effects.reaped).toEqual([receipt.acceptedTurnId])
      expect((await h.provider.persistence.loadSession(receipt.sessionId))?.cleanupState).not.toBe(
        'quarantined',
      )
    },
  )
  for (const mode of ['quarantine', 'fence'] as const) {
    applicationTest(
      `hosted diagnostic ${mode} uses durable receipts without inventing a PID`,
      async () => {
        const h = await fixture(harness.db)
        const now = Date.now()
        const lease = { epoch: 1, leaseId: 'lease', instanceId: 'holder' }
        const control = createDatabaseHostedExecutionControl({ db: harness.db })
        for (const phase of ['preparing', 'active'] as const)
          await control.write({ ...lease, owner: lease.instanceId, phase, expiresAt: now + 60_000 })
        const provider = composeMcpRuntimeTestProvider(harness.db, (tx) =>
          control.assertHeld(tx, lease),
        )
        const receipt = await provider.persistence.create({
          mcpId: h.mcp.id,
          ownerUserId: actor.user.id,
          clientCreateId: 'hosted-create',
          requestDigest: createHash('sha256').update(mode).digest('hex'),
          sessionId: 'hosted-session',
          turnId: 'hosted-turn',
          mcpConfigHash: mcpOperationConfigHashOf(h.mcp),
          runtimeRowId: h.row.id,
          runtimeName: h.row.name,
          runtimeProtocol: h.row.protocol,
          runtimeSnapshotJson: h.effects.runtime.snapshotJson,
          runtimeBinaryPath: 'cs-agent:opencode',
          runtimeSessionId: null,
          scratchRoot: 'cs-workspace:mcp-test/diagnostic',
          message: 'diagnose',
          clientMessageId: 'hosted-message',
          now,
          hardDeadlineAt: now + 30_000,
          receiptExpiresAt: now + 60_000,
        })
        const ref = { sessionId: receipt.sessionId, turnId: receipt.acceptedTurnId }
        await provider.persistence.admitTurn({ ...ref, now, idleDeadlineAt: now + 30_000 })
        expect(
          await provider.persistence.recordSpawn({
            ...ref,
            pid: null,
            spawnedAt: now,
            spawnBinaryPath: null,
            fenceAt: now,
          }),
        ).toBe(true)
        if (mode === 'quarantine') {
          await provider.persistence.recoverBootSession({
            sessionId: ref.sessionId,
            expectedTurnId: ref.turnId,
            resumable: false,
            quarantine: true,
            reapOutcome: 'kill-failed',
            now,
            idleDeadlineAt: now + 30_000,
          })
          expect(await provider.persistence.prepareCleanup(ref.sessionId, now)).toMatchObject({
            sessionId: ref.sessionId,
            cleanupState: 'quarantined',
          })
          expect(
            await provider.persistence.finishCleanup({
              sessionId: ref.sessionId,
              now,
              cleanupState: 'quarantined',
              cleanupErrorCode: 'mcp-test-boot-reap-kill-failed',
            }),
          ).toBe(true)
          const [candidate] = await provider.persistence.listQuarantinedCandidates()
          expect(candidate?.turn?.id).toBe(ref.turnId)
          expect(candidate?.turn?.pid).toBeNull()
          expect(
            await provider.persistence.recoverQuarantined({
              ...ref,
              expectedPid: null,
              expectedSpawnedAt: now + 1,
              now,
            }),
          ).toBe(false)
          expect(
            await provider.persistence.recoverQuarantined({
              ...ref,
              expectedPid: null,
              expectedSpawnedAt: now,
              now,
            }),
          ).toBe(true)
          expect((await provider.persistence.loadSession(ref.sessionId))?.cleanupState).toBe(
            'pending',
          )
        } else {
          const token = await provider.leaseOperations.claimNew({
            protocol: 'opencode',
            runtimeSessionId: 'hosted-native',
            testSessionId: ref.sessionId,
            turnId: ref.turnId,
            leaseNonceDigest: createHash('sha256').update('nonce').digest('hex'),
            leasedAt: now,
          })
          const before = await provider.persistence.loadTurn(ref.turnId)
          await control.write({
            epoch: 2,
            leaseId: 'new-lease',
            owner: 'new-holder',
            phase: 'preparing',
            expiresAt: now + 60_000,
          })
          await expect(
            provider.persistence.recordSpawn({
              ...ref,
              pid: null,
              spawnedAt: now + 1,
              spawnBinaryPath: null,
              fenceAt: now + 1,
            }),
          ).rejects.toThrow('no longer holds')
          await expect(
            provider.persistence.requestRunningTurnCancel(ref.turnId, now + 1),
          ).rejects.toThrow('no longer holds')
          await expect(
            provider.persistence.markCaptureTerminal({ ...ref, state: 'complete', reason: null }),
          ).rejects.toThrow('no longer holds')
          await expect(provider.leaseOperations.release(token)).rejects.toThrow('no longer holds')
          expect(await provider.persistence.loadTurn(ref.turnId)).toEqual(before)
          expect(await provider.persistence.loadSession(ref.sessionId)).not.toBeNull()
          const reader = createMcpDiagnosticsApplication({
            ...provider,
            effects: h.effects,
            loadMcp: async () => h.mcp,
            rounds: uncheckedRounds(),
            maintainOnRead: false,
          })
          applications.push(reader)
          expect((await reader.get(actor, h.mcp.id, ref.sessionId)).id).toBe(ref.sessionId)
          expect((await reader.latest(actor, h.mcp.id))?.id).toBe(ref.sessionId)
          await reader.sessionView(actor, h.mcp.id, ref.sessionId)
          expect(await provider.persistence.loadTurn(ref.turnId)).toEqual(before)
          expect(h.effects.reaped).toEqual([])
        }
      },
    )
  }
  applicationTest(
    'native now callback still receives the actual cold application snapshot',
    async () => {
      const h = await fixture(harness.db),
        receivers: unknown[] = []
      const native = createLocalMcpDiagnosticsApplication({
        updates: createMcpRuntimeTestsRealtimeTopic(),
        rounds: uncheckedRounds(),
        ...h.provider,
        execution: composeLocalMcpDiagnosticRunnerSelection({}),
        loadMcp: async () => h.mcp,
        loadRuntime: async () => h.row,
        isRuntimeEligible: () => true,
        configuration: { read: () => ({}) },
        appHome: '/unused/native-mcp',
        now: function (this: unknown) {
          receivers.push(this)
          return 1000
        },
      })
      applications.push(native)
      await native.start()
      expect(receivers.length).toBeGreaterThan(0)
      expect(receivers.every((receiver) => receiver === native)).toBe(true)
      expect(Reflect.get(Reflect.get(native, 'deps'), 'persistence')).toBe(h.provider.persistence)
    },
  )
  applicationTest(
    'native reap and quarantine qualification preserve receipt-before-clock reads',
    async () => {
      const h = await fixture(harness.db),
        order: string[] = [],
        receiver = Object.freeze({ native: true })
      const receipt = await h.app.create(actor, h.mcp, request(h.mcp))
      await waitFor(
        async () => (await h.app.get(actor, h.mcp.id, receipt.sessionId)).inFlightTurnId === null,
      )
      const saved = await h.provider.persistence.loadTurn(receipt.acceptedTurnId)
      if (saved === null) throw new Error('missing real turn')
      const turn = {
        ...saved,
        get pid() {
          order.push('pid')
          return 42
        },
        get startedAt() {
          order.push('startedAt')
          return 900
        },
        get spawnBinaryPath() {
          order.push('binary')
          return '/original/executable'
        },
        get id() {
          order.push('id')
          return saved.id
        },
      }
      const effects = createLocalMcpDiagnosticsEffects(
        {
          updates: createMcpRuntimeTestsRealtimeTopic(),
          configuration: { read: () => ({}) },
          appHome: '/unused/native-mcp',
          execution: composeLocalMcpDiagnosticRunnerSelection({}),
          loadRuntime: async () => h.row,
          isRuntimeEligible: () => true,
          killStaleRunProcessTree: async function (this: unknown, run, options) {
            expect(this).toBe(receiver)
            expect(run).toEqual({
              pid: 42,
              startedAt: 900,
              spawnBinaryPath: '/original/executable',
            })
            expect(options).toEqual({ now: 1000 })
            order.push('reap')
            return 'killed'
          },
        },
        {
          applicationReceiver: () => receiver,
          persistence: {
            recordSpawn: async () => {
              throw new Error('not a start')
            },
            recoverQuarantined: async (input) => {
              expect(input).toEqual({
                sessionId: receipt.sessionId,
                turnId: saved.id,
                expectedPid: 42,
                now: 1000,
              })
              order.push('recover')
              return true
            },
          },
        },
      )
      expect(
        await effects.reapTurn(turn, () => {
          order.push('clock')
          return 1000
        }),
      ).toBe('killed')
      expect(order).toEqual(['pid', 'startedAt', 'binary', 'clock', 'reap'])
      order.length = 0
      const session = await h.provider.persistence.loadSession(receipt.sessionId)
      if (session === null) throw new Error('missing real session')
      expect(
        await effects.recoverReapedTurn({
          session,
          turn,
          readNow: () => {
            order.push('clock')
            return 1000
          },
        }),
      ).toBe(true)
      expect(order).toEqual(['id', 'pid', 'clock', 'recover'])
      const { mcpRuntimeTestTurns } = tablesOf(harness.db)
      expect(
        await harness.db
          .select()
          .from(mcpRuntimeTestTurns)
          .where(eq(mcpRuntimeTestTurns.id, saved.id)),
      ).toHaveLength(1)
    },
  )
})
