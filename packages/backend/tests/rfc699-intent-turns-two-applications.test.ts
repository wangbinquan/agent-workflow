// RFC-699 — two applications on one database keep their own intent turn activity and apply locks (RFC-294 S20, intent).
//
// Why this file exists: before RFC-699 intent's turn state was module state — one `Semaphore(2)` and one abort table per
// process — and so was the apply lock, so every application of a process shared them: the SQLite test pool composes many
// applications per process, and an RFC-349 provider switch composes a candidate application next to the frozen source,
// whose orphaned turns then held the candidate's runtime slots and answered its cancels. Each application now builds
// one turn activity (`composeDaemonIntentModules`) and hands it to its routes and its dispatcher; each apply engine
// builds its own session lock. Here two intent bundles are composed the way the daemon composes one, on the same
// database, on both engines, and driven over their HTTP routes (`app.request`, no listener):
// · the cap is the application's: while two turns of A are in their runtimes a turn of B enters its own, and A's third
//   waits until one of A's ends (then it starts — today's FIFO cap of 2 within one application);
// · a cancel reaches its own application's runs only: B's cancel of a session whose turn runs in A settles the durable
//   row (the reservation fallback) and leaves A's runtime running; A's cancel aborts it — also when the turn was
//   launched by A's queued-resumption job, so the routes and the dispatcher hold the same instance;
// · the apply lock is the engine's: in one engine a second apply of a session waits for the first (a replay of the same
//   mutation then returns its receipt, another mutation 409s), in another engine it does not wait;
// · runtime anchors: one bundle hands the same instance to its routes and its dispatcher, another bundle another.
// The wiring guard (and the per-instance unit cases) is `rfc699-intent-turn-activity-instance-boundary.test.ts`.
import { openApplicationWork } from './helpers/applicationWorkFixture'
import { afterEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono, type Context } from 'hono'
import { eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import { DEFAULT_CONFIG, canonicalIntentJson, type Config } from '@agent-workflow/shared'
import { composeDurableWorkOwnerAdmission } from '@/modules/identity-access/composition/authentication'
import { actorOfDirectAuthority } from '@/modules/identity-access/infrastructure/local/localCredentialAdmission'
import { admitDurableWorkOwner } from '@/modules/identity-access/infrastructure/local/localCredentialAdmission'
import {
  composeDaemonIntentModules,
  type DaemonIntentInput,
} from '@/bootstrap/daemonModules/intent'
import { composeLocalSystemAgentRunFamilySelection } from '@/bootstrap/runFamilyProviders'
import {
  composeIntentApplyOperations,
  composeLocalIntentArtifacts,
  createIntentSessionsRealtimeTopic,
} from '@/modules/intent/composition/apply'
import { mountIntentSessionRoutes } from '@/modules/intent/composition/routes'
import { intentResourceVisibility } from '@/modules/intent/application/resourceCatalog'
import { insertUserTurnAndReserve } from '@/modules/intent/application/session'
import { createIntentSession } from './helpers/intentSession'
import { cancelIntentTurn } from '@/modules/intent/application/turnEngine'
import { submitIntentWorkingSetChange } from '@/modules/intent/application/workingSet'
import { composeLocalIntentResourceArtifacts } from '@/modules/resource-catalog/composition/intentApply'
import { emptySystemAgentOutputEvidence } from '@/modules/task-execution/application/systemAgentRun'
import type {
  SystemAgentRunOptions,
  SystemAgentRunResult,
} from '@/modules/task-execution/infrastructure/local/nativeSystemAgentRun'
import { errorHandler } from '@/platform/http/errorResponse'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { employeeAutomationFixture } from './helpers/daemonEmployeeAutomationBundle'
import { describeEachProvider, type ProviderDatabaseHarness } from './helpers/eachProvider'
import { eventually } from './helpers/eventually'
import {
  composeStandaloneIntentApply,
  composeStandaloneIntentArtifacts,
} from './helpers/intentApply'
import { createAgent } from './helpers/model/resourceWrites'
import { seedBuiltinRuntimes } from './helpers/runtimeRegistryApplication'
import { runtimeRegistryPersistence } from './helpers/runtimeRegistryPersistence'
import { createUser } from './helpers/userFixture'

const homes: string[] = []
afterEach(() => {
  for (const path of homes.splice(0)) rmSync(path, { recursive: true, force: true })
})

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((accept) => {
    resolve = accept
  })
  return { promise, resolve }
}
/** Long enough for a turn whose slot is free to reach its runtime; a slot-blocked turn never does. */
const settleTime = () => new Promise((resolve) => setTimeout(resolve, 250))
async function within<T>(promise: Promise<T>, what: string, ms = 10_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${what} did not happen within ${ms}ms`)), ms)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

interface RuntimeGate {
  readonly entered: ReturnType<typeof deferred>
  readonly release: ReturnType<typeof deferred>
  hasEntered: boolean
  aborted: boolean
}

/** Two intent bundles on one database; every runtime run waits on the gate named by its session's marker. */
function setup(harness: ProviderDatabaseHarness) {
  const appHome = mkdtempSync(join(tmpdir(), 'rfc699-'))
  homes.push(appHome)
  const f = employeeAutomationFixture(harness, appHome)
  const gates = new Map<string, RuntimeGate>()
  const gate = (marker: string): RuntimeGate => {
    let found = gates.get(marker)
    if (found === undefined) {
      found = { entered: deferred(), release: deferred(), hasEntered: false, aborted: false }
      gates.set(marker, found)
    }
    return found
  }
  // The first run of a session waits on the gate named by its marker, a later run of the same session (a successor) on
  // `${marker}#n`, so a case can let two runs of one session settle one after the other.
  const runs = new Map<string, number>()
  const runFn = async (opts: SystemAgentRunOptions): Promise<SystemAgentRunResult> => {
    const doc = opts.seedFiles?.find((file) => file.path === 'INTENT.md')?.content ?? ''
    const marker = /r699m-[a-z0-9]+/.exec(doc)?.[0] ?? 'unmarked'
    const run = (runs.get(marker) ?? 0) + 1
    runs.set(marker, run)
    const held = gate(run === 1 ? marker : `${marker}#${run}`)
    opts.abortSignal?.addEventListener('abort', () => {
      held.aborted = true
    })
    held.hasEntered = true
    held.entered.resolve()
    await held.release.promise
    const nonce = /nonce="([^"]+)"/.exec(opts.prompt)?.[1] ?? ''
    return {
      status: opts.abortSignal?.aborted === true ? 'aborted' : 'ok',
      exitCode: 0,
      eventText: `<workflow-output nonce="${nonce}"><port name="summary">s</port><port name="questions">[{"id":"q1","question":"Next?","options":["a","b"],"multiSelect":false}]</port></workflow-output>`,
      stderrTail: '',
      durationMs: 1,
      scratchDir: '/tmp/rfc699-fixture',
      scratchRetained: false,
      outputEvidence: emptySystemAgentOutputEvidence(),
    }
  }
  const selection = composeLocalSystemAgentRunFamilySelection({
    appHome: () => appHome,
    fixture: { runFn },
  })
  const config: Config = { ...DEFAULT_CONFIG }
  const input: DaemonIntentInput = {
    db: harness.db,
    realtime: createIntentSessionsRealtimeTopic(),
    applicationWork: openApplicationWork(),
    appHome,
    configuration: { read: () => config },
    log: { warn: () => {} },
    core: f.core.identityAccess,
    ownerAdmission: composeDurableWorkOwnerAdmission(f.core.identityAccess),
    accounts: f.core.accountReads,
    resources: f.tasks.resourceCatalog,
    observation: { intentSystemAgentBinding: selection, intentHttpSystemAgentBinding: selection },
    digitalEmployee: f.employee,
    adapters: {
      intentArtifacts: composeLocalIntentArtifacts({
        appHome,
        resources: composeLocalIntentResourceArtifacts({ db: harness.db, appHome }),
      }),
      httpTurnFixture: runFn,
    },
  }
  return { f, input, gate, appHome }
}

async function owner(f: ReturnType<typeof setup>['f'], db: ProviderDatabaseHarness['db']) {
  const user = await createUser(db, {
    username: `rfc699-${ulid().toLowerCase()}`,
    displayName: 'RFC-699 owner',
    role: 'user',
    password: 'longEnoughPassword',
  })
  const admitted = await admitDurableWorkOwner(f.core.identityAccess, user.id)
  if (admitted === null) throw new Error('fixture owner missing')
  return actorOfDirectAuthority(admitted)
}
type Actor = Awaited<ReturnType<typeof owner>>
type Bundle = ReturnType<typeof composeDaemonIntentModules>

function http(bundle: Bundle, actor: Actor) {
  const app = new Hono()
  app.onError(errorHandler)
  app.use('*', async (c: Context, next) => {
    c.set('actor', actor)
    await next()
  })
  mountIntentSessionRoutes(app, bundle.routes)
  return app
}
async function startSession(app: Hono, marker: string): Promise<string> {
  const response = await app.request('/api/intent-sessions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message: `build ${marker}` }),
  })
  expect(response.status, await response.clone().text()).toBe(201)
  return ((await response.json()) as { id: string }).id
}
async function cancelTurn(app: Hono, sessionId: string): Promise<unknown> {
  const response = await app.request(`/api/intent-sessions/${sessionId}/cancel-turn`, {
    method: 'POST',
  })
  expect(response.status, await response.clone().text()).toBe(200)
  return await response.json()
}
async function settled(bundle: Bundle, sessionIds: readonly string[]): Promise<void> {
  for (const id of sessionIds)
    await eventually(
      () => bundle.persistence.findSession(id),
      (row) => row !== null && row.inFlightTurnId === null,
      { timeoutMs: 20_000, what: `session ${id} settled` },
    )
}
async function agentTurns(harness: ProviderDatabaseHarness, sessionId: string) {
  const { intentTurns } = tablesOf(harness.db)
  const rows = await harness.db
    .select()
    .from(intentTurns)
    .where(eq(intentTurns.sessionId, sessionId))
  return rows
    .filter((row) => row.role === 'agent')
    .sort((x, y) => x.seq - y.seq)
    .map((row) => ({
      kind: row.kind,
      content: JSON.parse(row.contentJson) as Record<string, unknown>,
    }))
}
async function lastAgentTurn(harness: ProviderDatabaseHarness, sessionId: string) {
  return (await agentTurns(harness, sessionId)).at(-1)!
}

describeEachProvider(
  'RFC-699 two applications keep their own intent turn state and apply locks',
  (harness) => {
    test('the runtime cap is per application: A’s two running turns leave B’s slots free, A’s third waits for one of A’s', async () => {
      const { f, input, gate } = setup(harness)
      const actor = await owner(f, harness.db)
      await seedBuiltinRuntimes(runtimeRegistryPersistence(harness.db))
      await f.employee.platformTools.load()
      await f.employee.module.maintenance.ready()
      const A = composeDaemonIntentModules(input)
      const B = composeDaemonIntentModules(input)
      // Runtime anchors: one instance per bundle, the same one for its routes and its dispatcher.
      expect(A.routes.turnActivity).toBe(A.dispatch.turnActivity)
      expect(B.routes.turnActivity).toBe(B.dispatch.turnActivity)
      expect(A.routes.turnActivity).not.toBe(B.routes.turnActivity)
      const httpA = http(A, actor),
        httpB = http(B, actor)

      const a1 = await startSession(httpA, 'r699m-a1')
      const a2 = await startSession(httpA, 'r699m-a2')
      await within(gate('r699m-a1').entered.promise, 'A’s first turn entering its runtime')
      await within(gate('r699m-a2').entered.promise, 'A’s second turn entering its runtime')
      // B's turn enters while A holds both of A's slots.
      const b1 = await startSession(httpB, 'r699m-b1')
      await within(gate('r699m-b1').entered.promise, 'B’s turn entering while A holds two')
      // A's third waits: both of A's slots are held (it has already minted its running row).
      const a3 = await startSession(httpA, 'r699m-a3')
      await eventually(
        () => A.persistence.findSession(a3),
        (row) => row !== null && row.inFlightTurnId !== null,
      )
      await settleTime()
      expect(gate('r699m-a3').hasEntered).toBe(false)
      // One of A's ends: the waiting turn starts (FIFO, within the application).
      gate('r699m-a1').release.resolve()
      await within(gate('r699m-a3').entered.promise, 'A’s third turn after one of A’s ended')

      for (const marker of ['r699m-a2', 'r699m-a3', 'r699m-b1']) gate(marker).release.resolve()
      await settled(A, [a1, a2, a3, b1])
      for (const id of [a1, a2, a3, b1])
        expect((await lastAgentTurn(harness, id)).kind).toBe('questions')
    }, 60_000)

    test('a cancel reaches only its own application’s runs; the queued-resumption job and the routes share one instance', async () => {
      const { f, input, gate } = setup(harness)
      const actor = await owner(f, harness.db)
      await seedBuiltinRuntimes(runtimeRegistryPersistence(harness.db))
      await f.employee.platformTools.load()
      await f.employee.module.maintenance.ready()
      const A = composeDaemonIntentModules(input)
      const B = composeDaemonIntentModules(input)
      const httpA = http(A, actor),
        httpB = http(B, actor)

      // A turn launched over A's routes: B's cancel settles the durable row only; A's runtime keeps running.
      const a1 = await startSession(httpA, 'r699m-c1')
      await within(gate('r699m-c1').entered.promise, 'A’s turn entering its runtime')
      expect(await cancelTurn(httpB, a1)).toEqual({ aborted: true })
      expect((await A.persistence.findSession(a1))?.inFlightTurnId).toBeNull()
      expect(await lastAgentTurn(harness, a1)).toEqual({
        kind: 'error',
        content: { code: 'intent-run-aborted' },
      })
      await settleTime()
      expect(gate('r699m-c1').aborted).toBe(false)
      // B has nothing in flight for it any more; once A's run ends, neither has A.
      expect(await cancelTurn(httpB, a1)).toEqual({ aborted: false })
      gate('r699m-c1').release.resolve()
      // A's run ends on a superseded row (its result never installs) and leaves A's table.
      await eventually(
        () => lastAgentTurn(harness, a1),
        (turn) => turn.content.code === 'intent-context-superseded',
        { what: 'A’s run of the cancelled turn settling' },
      )
      expect(await cancelTurn(httpA, a1)).toEqual({ aborted: false })

      // A turn A's queued-resumption job launches (the dispatcher's instance) is aborted by A's routes, not by B's.
      const visibility = intentResourceVisibility(A.resourceCatalogFor(actor))
      const agent = await createAgent(
        harness.db,
        {
          name: `rfc699-${ulid().toLowerCase()}`,
          description: '',
          outputs: [],
          syncOutputsOnIterate: true,
          permission: {},
          skills: [],
          dependsOn: [],
          mcp: [],
          plugins: [],
          frontmatterExtra: {},
          bodyMd: 'queued fixture',
        },
        { ownerUserId: actor.user.id },
      )
      const { session } = await createIntentSession(A.persistence, visibility, actor, {
        message: 'queue r699m-q1',
      })
      await insertUserTurnAndReserve(
        A.persistence,
        actor,
        session.id,
        'message',
        { message: 'r' },
        50,
      )
      const running = (await A.persistence.findSession(session.id))!
      const queued = await submitIntentWorkingSetChange(
        A.persistence,
        visibility,
        actor,
        session.id,
        {
          clientMutationId: ulid(),
          expectedTurnSeq: running.turnSeq,
          expectedContextRevision: running.contextRevision,
          mode: 'after-current',
          delta: { additions: [{ resourceType: 'agent', resourceId: agent.id }], removals: [] },
        },
        50,
      )
      expect(queued.change.state).toBe('queued')
      // The reservation never reached a runtime: no controller anywhere, the durable fallback settles it.
      expect(await cancelIntentTurn(A.routes.turnActivity, A.persistence, actor, session.id)).toBe(
        true,
      )
      const job = A.queuedResumption.runtimeFactory.start()
      try {
        A.queuedResumption.enqueue([session.id])
        await within(gate('r699m-q1').entered.promise, 'the queued successor entering its runtime')
        expect(await cancelTurn(httpB, session.id)).toEqual({ aborted: true })
        await settleTime()
        expect(gate('r699m-q1').aborted).toBe(false)
      } finally {
        job.stop()
        await job.drain()
      }
      // B's fallback settled the row; A's routes still hold the dispatcher's controller and abort the runtime.
      expect(await cancelTurn(httpA, session.id)).toEqual({ aborted: true })
      expect(gate('r699m-q1').aborted).toBe(true)

      // A turn of A cancelled over A's routes: the abort reaches the runtime.
      const a2 = await startSession(httpA, 'r699m-c2')
      await within(gate('r699m-c2').entered.promise, 'A’s second turn entering its runtime')
      expect(await cancelTurn(httpA, a2)).toEqual({ aborted: true })
      expect(gate('r699m-c2').aborted).toBe(true)

      for (const marker of ['r699m-q1', 'r699m-c2']) gate(marker).release.resolve()
      await settled(A, [session.id, a2])
      expect(await lastAgentTurn(harness, a2)).toEqual({
        kind: 'error',
        content: { code: 'intent-run-aborted' },
      })
    }, 60_000)

    // Design gate N6: no behaviour test covered the working-set interrupt's cancel (only the guard caught it on another
    // instance). It aborts its own application's live run and only settles the durable row over another application.
    test('the working-set interrupt aborts its own application’s live run, not another application’s', async () => {
      const { f, input, gate } = setup(harness)
      const actor = await owner(f, harness.db)
      await seedBuiltinRuntimes(runtimeRegistryPersistence(harness.db))
      await f.employee.platformTools.load()
      await f.employee.module.maintenance.ready()
      const A = composeDaemonIntentModules(input)
      const B = composeDaemonIntentModules(input)
      const httpA = http(A, actor),
        httpB = http(B, actor)
      const agent = await createAgent(
        harness.db,
        {
          name: `rfc699-${ulid().toLowerCase()}`,
          description: '',
          outputs: [],
          syncOutputsOnIterate: true,
          permission: {},
          skills: [],
          dependsOn: [],
          mcp: [],
          plugins: [],
          frontmatterExtra: {},
          bodyMd: 'interrupt fixture',
        },
        { ownerUserId: actor.user.id },
      )
      const interrupt = async (app: Hono, sessionId: string) => {
        const row = (await A.persistence.findSession(sessionId))!
        const response = await app.request(`/api/intent-sessions/${sessionId}/working-set`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            clientMutationId: ulid(),
            expectedTurnSeq: row.turnSeq,
            expectedContextRevision: row.contextRevision,
            mode: 'interrupt',
            delta: { additions: [{ resourceType: 'agent', resourceId: agent.id }], removals: [] },
          }),
        })
        expect(response.status, await response.clone().text()).toBe(201)
      }

      // Over B's routes: B has no controller for A's run, so A's runtime keeps running (B settles the row durably and
      // launches the successor in its own application).
      const a1 = await startSession(httpA, 'r699m-w1')
      await within(gate('r699m-w1').entered.promise, 'A’s turn entering its runtime')
      await interrupt(httpB, a1)
      await within(
        gate('r699m-w1#2').entered.promise,
        'the successor B launched entering its runtime',
      )
      await settleTime()
      expect(gate('r699m-w1').aborted).toBe(false)

      // Over A's routes: the interrupt reaches A's runtime.
      const a2 = await startSession(httpA, 'r699m-w2')
      await within(gate('r699m-w2').entered.promise, 'A’s second turn entering its runtime')
      await interrupt(httpA, a2)
      expect(gate('r699m-w2').aborted).toBe(true)

      // One settle of a1 at a time: A's run lands on its superseded row first, then B's successor settles the session.
      // (Released together, the two settles of one session race; on PostgreSQL the superseded one can write back the
      // in-flight turn it read before the successor's settle committed, and a1 would stay in flight.)
      gate('r699m-w1').release.resolve()
      await eventually(
        () => agentTurns(harness, a1),
        (turns) => turns[0]?.content.code === 'intent-context-superseded',
        { what: 'A’s run of the interrupted turn settling' },
      )
      for (const marker of ['r699m-w1#2', 'r699m-w2', 'r699m-w2#2']) gate(marker).release.resolve()
      await settled(A, [a1, a2])
    }, 60_000)

    test('the apply lock is the engine’s: a second apply of a session waits in one engine, not in another', async () => {
      const { f, input, appHome } = setup(harness)
      const actor = await owner(f, harness.db)
      const authority = f.core.identityAccess.directAuthority.authorityForLegacyProjection(actor)
      const A = composeDaemonIntentModules(input)
      const B = composeDaemonIntentModules(input)
      expect(A.routes.intentApply).toBe(A.applyOperations)
      expect(A.applyOperations).not.toBe(B.applyOperations)

      // Two engines composed the way the bundle composes its one, each holding its first apply after the commit.
      const engine = () => {
        const standalone = composeStandaloneIntentApply({ db: harness.db, appHome })
        const lifecycle = composeStandaloneIntentArtifacts({ db: harness.db, appHome })
        const hold = { entered: deferred(), release: deferred(), armed: true }
        const apply = composeIntentApplyOperations({
          db: harness.db,
          resources: standalone.resources,
          artifacts: {
            compensate: (artifact) => lifecycle.compensate(artifact),
            async rollForward(artifacts, log) {
              if (hold.armed) {
                hold.armed = false
                hold.entered.resolve()
                await hold.release.promise
              }
              return await lifecycle.rollForward(artifacts, log)
            },
          },
        })
        return { apply, hold }
      }
      const draftSession = async (name: string) => {
        const { session } = await createIntentSession(
          A.persistence,
          intentResourceVisibility(A.resourceCatalogFor(actor)),
          actor,
          { message: 'commit draft' },
        )
        const canonical = canonicalIntentJson({
          $schema_version: 1,
          ops: [
            {
              opId: 'op-1',
              action: 'create',
              resourceType: 'agent',
              tempRef: '$new:agent',
              payload: { name, description: '', outputs: [], bodyMd: 'rfc699' },
            },
          ],
        })
        const draftHash = `sha256:${createHash('sha256').update(canonical).digest('hex')}`
        const draftId = ulid()
        const { intentDrafts, intentSessions } = tablesOf(harness.db)
        await insertOne(harness.db, intentDrafts, {
          id: draftId,
          sessionId: session.id,
          revision: 1,
          changesetJson: canonical,
          validationJson: '{"errors":[],"credentialFindings":[]}',
          draftHash,
          contextRevision: 0,
          createdAt: Date.now(),
        })
        await harness.db
          .update(intentSessions)
          .set({ currentDraftId: draftId })
          .where(eq(intentSessions.id, session.id))
        return { sessionId: session.id, draftHash }
      }
      const commit = (
        target: ReturnType<typeof engine>['apply'],
        draft: { sessionId: string; draftHash: string },
        clientMutationId: string,
      ) =>
        target
          .apply({
            actor,
            authority,
            command: {
              sessionId: draft.sessionId,
              clientMutationId,
              draftRevision: 1,
              draftHash: draft.draftHash,
              decisions: [],
            },
          })
          .then(
            (receipt) => ({ ok: true as const, journalId: receipt.journalId }),
            (error: { code?: string; message?: string }) => ({
              ok: false as const,
              code: error.code,
              message: error.message,
            }),
          )
      const stale = {
        ok: false as const,
        code: 'intent-baseline-stale',
        message: 'the session context moved since this draft was generated; rebase and regenerate',
      }

      // One engine: the replay of the same mutation and another mutation both wait for the held apply.
      const one = engine()
      const first = await draftSession('rfc699-applied-one')
      const mutation = ulid()
      const held = commit(one.apply, first, mutation)
      await within(one.hold.entered.promise, 'the first apply reaching its roll-forward')
      let replayDone = false,
        otherDone = false
      const replay = commit(one.apply, first, mutation).then((result) => {
        replayDone = true
        return result
      })
      const other = commit(one.apply, first, ulid()).then((result) => {
        otherDone = true
        return result
      })
      await settleTime()
      expect([replayDone, otherDone]).toEqual([false, false])
      one.hold.release.resolve()
      const committed = await held
      expect(committed.ok).toBe(true)
      expect(await replay).toEqual(committed)
      expect(await other).toEqual(stale)

      // Two engines: the second engine's apply of the same session does not wait for the first engine's.
      const two = [engine(), engine()] as const
      const second = await draftSession('rfc699-applied-two')
      const holding = commit(two[0].apply, second, ulid())
      await within(
        two[0].hold.entered.promise,
        'the first engine’s apply reaching its roll-forward',
      )
      two[1].hold.armed = false
      expect(
        await within(commit(two[1].apply, second, ulid()), 'the other engine’s apply'),
      ).toEqual(stale)
      two[0].hold.release.resolve()
      expect((await holding).ok).toBe(true)
    }, 60_000)
  },
)
