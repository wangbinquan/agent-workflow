// RFC-710 — the materialization leases belong to the deployment profile, not to the process (RFC-294 S20,
// platform/workspace).
//
// Why this file exists: before RFC-710 the lease table (task id → lease) was module state, so every application of one
// process shared it. A lease protects directories under the application home (`scratch/{taskId}`, the worktrees) and
// the unadmitted preparation rows of that home from the workspace maintenance; the source and candidate applications of
// an RFC-349 provider switch share that home, and work that outlives the switch freeze (MCP tool calls, webhook-ingress
// launches — RFC-706 design gate S1) can hold a lease while the candidate's maintenance runs. So each deployment profile
// builds one table (its host state `hostState.materializingSpaces`) and the applications it is handed to share it: the
// writers (the route workspace's preparations, the source-control materializer), the session's maintenance snapshot and
// the profile's own maintenance predicate. Here whole applications are composed the way the daemon composes one
// (`composeDaemonApplication` through the test entry), on one database, on both engines; a scratch launch is driven over
// HTTP (`POST /api/tasks`) and held inside its materialization; the maintenance runs the worker's workspace GC (built as
// `maintenanceWorkerGraph.ts` builds it, over the admission snapshot the session hands it) and the daemon realm's own
// maintenance command (over the profile's predicate). The RFC-294 plan §7.1 AC-15 physical-resource row:
// · one profile and one home handed to two applications (the provider-switch shape): A's lease is in the profile's table,
//   B's maintenance snapshot carries it and B's cleanup — the worker GC over the snapshot and B's own filesystem
//   predicate — skips A's unadmitted preparation and its scratch directory even past the 24 h floor; the lease is gone
//   once A's task row commits;
// · two profiles and two homes composed separately: neither the table nor the target is shared;
// · takeover: a restart (a new profile over the same home) starts with an empty table; the cleanup's 24 h floor keeps
//   young work, a day later the durable claim compensates it, and the stale holder is refused by the preparation
//   journal's compare-and-swap — a held launch answers 409 `workspace-preparation-owner-changed`, and a holder that had
//   already prepared gets the same 409 from its `admit` (no test asserted this before RFC-710);
// · the table itself: each call builds a fresh plain map (two tables share nothing).
// The wiring guard is `rfc710-materializing-spaces-host-instance-boundary.test.ts` (sources only, in the read-only pool).
import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ulid } from 'ulid'
import type { Hono } from 'hono'
import { standaloneSelections } from '@/bootstrap/standalone'
import { standaloneMaintenanceWorkerEffects } from '@/bootstrap/standaloneMaintenanceWorker'
import { snapshotMaintenanceTaskIds } from '@/bootstrap/daemonSession'
import { composeRepositoryWorkspacePorts } from '@/bootstrap/repositoryWorkspacePorts'
import type { DeploymentSelections } from '@/bootstrap/deploymentProfile'
import {
  composeLocalRepositoryPreparationEffects,
  composeLocalScratchWorkspaceEffects,
  composeRepositoryPreparation,
} from '@/modules/source-control/composition/repositoryPreparation'
import { composeWorkspaceMaintenanceCommand } from '@/modules/source-control/composition/workspaceMaintenance'
import type { SchedulerDriverPort } from '@/modules/task-execution/public/commands'
import { composeWorkspaceAnchorQueries } from '@/modules/task-execution/composition'
import {
  composeWorkspacePreparationMaintenance,
  createWorkerWorkspaceMaintenanceCommand,
} from '@/modules/task-execution/composition/workspacePreparationMaintenance'
import { withTaskExecutionWrite } from '@/modules/task-execution/infrastructure/ownedTaskExecution'
import { prepareScratchWorkspace } from '@/modules/task-execution/infrastructure/scratchWorkspacePreparation'
import { createWorkspacePreparationJournal } from '@/modules/task-execution/infrastructure/workspacePreparationJournal'
import type { DomainError } from '@/platform/errors/domainErrors'
import { httpStatusOf } from '@/platform/http/errorStatus'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { createMaterializingSpaces } from '@/platform/workspace/materializingSpaces'
import { describeEachProvider } from './helpers/eachProvider'
import { readTaskFixtures, workflowFixture } from './helpers/model'
import { registerProviderHttpApplicationLifetime } from './helpers/providerHttpApplication'

const TOKEN = 'rfc710-daemon-token'
const DAY = 24 * 60 * 60 * 1000
const EMPTY = { $schema_version: 5, inputs: [], nodes: [], edges: [] }
const open = registerProviderHttpApplicationLifetime()
// The applications restore their configuration files when the lifetime disposes them after each case, so the homes go
// only after the last case.
const HOMES: string[] = []
afterAll(() => {
  for (const home of HOMES) rmSync(home, { recursive: true, force: true })
})

function gate() {
  const entered = Promise.withResolvers<void>()
  const passed = Promise.withResolvers<void>()
  return {
    entered: entered.promise,
    async arrive(): Promise<void> {
      entered.resolve()
      await passed.promise
    },
    pass: () => passed.resolve(),
  }
}
type Gate = ReturnType<typeof gate>
/**
 * Waits until the launch is held inside its materialization. A launch that settles first (it failed before reaching the
 * scratch effects) fails the case with its answer instead of leaving it to the per-test timeout (RFC-710 implementation
 * gate N2).
 */
async function reached(
  entered: Promise<void>,
  launch: Response | Promise<Response>,
): Promise<void> {
  const early = await Promise.race([entered.then(() => null), launch])
  if (early !== null)
    throw new Error(
      `rfc710: the launch answered ${early.status} before reaching the scratch effects: ${await early.clone().text()}`,
    )
}
interface Held {
  readonly gate: Gate | null
  readonly taskIds: string[]
  /** Whether the profile's table held the task's lease when the scratch effects were entered (the route's own lease). */
  readonly leasedOnEntry?: boolean[]
}

/**
 * The standalone scratch effects, held after the scratch repository exists (the materialization is in flight). On entry
 * — before the source-control materializer takes the same key — it notes whether the profile's table already holds the
 * route workspace's own lease (otherwise the materializer's write would mask a route workspace wired to another table).
 */
function heldScratch(
  held: Held,
  leases: DeploymentSelections['hostState']['materializingSpaces'],
): DeploymentSelections['scratchWorkspaceEffects'] {
  return (input) => {
    const local = composeLocalScratchWorkspaceEffects(input)
    return Object.freeze({
      ...local,
      async prepare(request: Parameters<typeof local.prepare>[0]) {
        held.leasedOnEntry?.push(leases.has(request.taskId))
        const space = await local.prepare(request)
        held.taskIds.push(request.taskId)
        if (held.gate !== null) await held.gate.arrive()
        return space
      },
    })
  }
}

/** A launch that is never driven: the coordinator hands it to this scheduler, which does nothing. */
function idleScheduler(): SchedulerDriverPort {
  return {
    async drive() {},
    async cancelChild() {},
    async resumeChild() {},
    isTaskActive: () => false,
  }
}

/**
 * The workspace GC the maintenance worker runs (`maintenanceWorkerGraph.ts`): the standalone worker effects over the
 * database and home, the task-execution preparation phase over a binding of the worker realm, and the protected set taken
 * from each job's payload (the session's admission snapshot).
 */
function workerMaintenance(db: PersistenceDb, appHome: string) {
  const effects = standaloneMaintenanceWorkerEffects.workspaceMaintenance({ db, appHome })
  return createWorkerWorkspaceMaintenanceCommand((isMaterializingTask) =>
    composeWorkspacePreparationMaintenance({
      db,
      appHome,
      repositoryPreparation: composeRepositoryPreparation({
        taskPorts: composeRepositoryWorkspacePorts(db),
        db,
        appHome,
        materializingSpaces: createMaterializingSpaces(),
        scratchEffects: effects.scratch,
        preparationEffects: effects.preparation,
      }),
      maintenance: composeWorkspaceMaintenanceCommand({
        anchors: composeWorkspaceAnchorQueries(db),
        filesystem: effects.filesystem(isMaterializingTask),
      }),
    }),
  )
}
const scratchGc = (activeTaskIds: readonly string[], now: number) => ({
  phase: 'scratch' as const,
  activeTaskIds: [...activeTaskIds],
  worktreeAutoGc: { enabled: true },
  gitCloneTimeoutMs: 60_000,
  now,
})

describeEachProvider('RFC-710 materialization leases across applications on one database', (h) => {
  let home: string
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'aw-rfc710-'))
    HOMES.push(home)
  })

  const profile = (appHome: string, held: Held) => {
    const selections = standaloneSelections({ appHome })
    return {
      ...selections,
      scratchWorkspaceEffects: heldScratch(held, selections.hostState.materializingSpaces),
    }
  }
  const compose = (selections: DeploymentSelections, appHome: string) =>
    open(h.applicationBinding, {
      token: TOKEN,
      dbVersion: 1,
      appHome,
      deploymentSelections: selections,
      schedulerDriver: idleScheduler(),
    })
  async function seedWorkflow(): Promise<string> {
    const id = ulid()
    await workflowFixture(h.db, {
      id,
      name: `rfc710-${id}`,
      definition: JSON.stringify(EMPTY),
      version: 1,
      visibility: 'public',
    })
    return id
  }
  const launchScratch = (app: Hono, workflowId: string) =>
    app.request('/api/tasks', {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ workflowId, name: 'rfc710 scratch', scratch: true, inputs: {} }),
    })
  const preparationState = async (taskId: string) =>
    (await createWorkspacePreparationJournal(h.db).read(taskId))?.state ?? null

  test('one profile and home handed to two applications: A’s lease is in B’s maintenance snapshot and B’s cleanup skips it', async () => {
    const held = { gate: gate(), taskIds: [] as string[], leasedOnEntry: [] as boolean[] }
    const shared = profile(home, held)
    const a = await compose(shared, home)
    const b = await compose(shared, home)
    const workflowId = await seedWorkflow()
    const launch = launchScratch(a.app, workflowId)
    await reached(held.gate.entered, launch)
    const [taskId] = held.taskIds
    if (taskId === undefined) throw new Error('rfc710: the scratch launch was not held')
    const leases = shared.hostState.materializingSpaces
    const scratchDir = join(home, 'scratch', taskId)
    try {
      // A's launch wrote the profile's table: its route workspace before the materialization, then the source-control
      // materializer under the same key.
      expect(held.leasedOnEntry).toEqual([true])
      expect([...leases.keys()]).toEqual([taskId])
      expect(existsSync(scratchDir)).toBe(true)
      expect(await preparationState(taskId)).toBe('preparing')
      // B drives nothing, yet the snapshot B's session takes — B's active tasks over the profile's table, the one the
      // session reads from its host state (that wiring is locked by the guard, rfc382 and rfc391, not here) — carries
      // A's lease.
      expect(b.runtime.taskExecutionModules.activeTaskIds()).not.toContain(taskId)
      const snapshot = snapshotMaintenanceTaskIds(
        b.runtime.taskExecutionModules.activeTaskIds,
        leases,
      )
      expect(snapshot).toContain(taskId)
      // The worker's GC over that snapshot a day later leaves the unadmitted preparation and its directory alone…
      const later = Date.now() + DAY + 60_000
      expect(await workerMaintenance(h.db, home).runGcPhase(scratchGc(snapshot, later))).toEqual({
        scanned: 2,
        removed: 0,
        skipped: 2,
      })
      expect(existsSync(scratchDir)).toBe(true)
      expect(await preparationState(taskId)).toBe('preparing')
      // …and so does B's own maintenance with nothing protected: the profile's predicate reads the same table. RFC-724: the
      // scratch phase is Source Control's command over the profile's filesystem (B's application holds only the
      // reclamation, which never asks whether a task is materializing).
      expect(
        await composeWorkspaceMaintenanceCommand({
          anchors: composeWorkspaceAnchorQueries(h.db),
          filesystem: shared.workspaceMaintenanceFilesystem,
        }).runGcPhase(scratchGc([], later)),
      ).toEqual({
        scanned: 1,
        removed: 0,
        skipped: 1,
      })
      expect(existsSync(scratchDir)).toBe(true)
    } finally {
      held.gate.pass()
    }
    // A's task row commits: the lease is released, and B's next snapshot no longer carries it.
    const response = await launch
    expect(response.status).toBe(201)
    expect(((await response.json()) as { id: string }).id).toBe(taskId)
    expect(leases.size).toBe(0)
    expect(
      snapshotMaintenanceTaskIds(b.runtime.taskExecutionModules.activeTaskIds, leases),
    ).not.toContain(taskId)
    expect(await preparationState(taskId)).toBe('admitted')
  })

  test('two profiles and homes composed separately share neither the table nor the target', async () => {
    const homeA = join(home, 'a')
    const homeB = join(home, 'b')
    for (const appHome of [homeA, homeB]) mkdirSync(appHome)
    const heldA = { gate: gate(), taskIds: [] as string[] }
    const profileA = profile(homeA, heldA)
    const profileB = profile(homeB, { gate: null, taskIds: [] })
    const a = await compose(profileA, homeA)
    const b = await compose(profileB, homeB)
    const workflowId = await seedWorkflow()
    const launch = launchScratch(a.app, workflowId)
    await reached(heldA.gate.entered, launch)
    const [taskId] = heldA.taskIds
    if (taskId === undefined) throw new Error('rfc710: the scratch launch was not held')
    try {
      expect([...profileA.hostState.materializingSpaces.keys()]).toEqual([taskId])
      expect(profileB.hostState.materializingSpaces.size).toBe(0)
      const snapshotB = snapshotMaintenanceTaskIds(
        b.runtime.taskExecutionModules.activeTaskIds,
        profileB.hostState.materializingSpaces,
      )
      expect(snapshotB).not.toContain(taskId)
      // B's cleanup scans B's home only: A's preparation (keyed by A's home) and directory are not its target.
      expect(
        await workerMaintenance(h.db, homeB).runGcPhase(
          scratchGc(snapshotB, Date.now() + DAY + 60_000),
        ),
      ).toEqual({ scanned: 0, removed: 0, skipped: 0 })
      expect(existsSync(join(homeA, 'scratch', taskId))).toBe(true)
      expect(await preparationState(taskId)).toBe('preparing')
    } finally {
      heldA.gate.pass()
    }
    expect((await launch).status).toBe(201)
    expect(profileA.hostState.materializingSpaces.size).toBe(0)
  })

  test('takeover: the restarted profile’s table is empty, the age floor keeps young work, the stale launch gets the durable 409', async () => {
    const held = { gate: gate(), taskIds: [] as string[] }
    const before = profile(home, held)
    const a = await compose(before, home)
    const workflowId = await seedWorkflow()
    const launch = launchScratch(a.app, workflowId)
    await reached(held.gate.entered, launch)
    const [taskId] = held.taskIds
    if (taskId === undefined) throw new Error('rfc710: the scratch launch was not held')
    const scratchDir = join(home, 'scratch', taskId)
    let response: Response
    try {
      expect(before.hostState.materializingSpaces.has(taskId)).toBe(true)
      // The restart: the same home under the profile the next daemon process builds — its table starts empty.
      const after = profile(home, { gate: null, taskIds: [] })
      const b = await compose(after, home)
      const snapshot = snapshotMaintenanceTaskIds(
        b.runtime.taskExecutionModules.activeTaskIds,
        after.hostState.materializingSpaces,
      )
      expect(snapshot).not.toContain(taskId)
      // Young work survives on the cleanup's 24 h floor alone (the preparation row and the scratch directory)…
      expect(
        await workerMaintenance(h.db, home).runGcPhase(scratchGc(snapshot, Date.now())),
      ).toEqual({
        scanned: 2,
        removed: 0,
        skipped: 2,
      })
      expect(existsSync(scratchDir)).toBe(true)
      expect(await preparationState(taskId)).toBe('preparing')
      // …a day later the takeover compensates it through the durable claim.
      expect(
        await workerMaintenance(h.db, home).runGcPhase(
          scratchGc(snapshot, Date.now() + DAY + 60_000),
        ),
      ).toEqual({ scanned: 1, removed: 1, skipped: 0 })
      expect(existsSync(scratchDir)).toBe(false)
      expect(await preparationState(taskId)).toBe('cleaned')
    } finally {
      held.gate.pass()
      response = await launch
    }
    // The stale holder resumes: the journal's compare-and-swap refuses it, no task row, its lease released.
    expect(response.status).toBe(409)
    expect(((await response.json()) as { code: string }).code).toBe(
      'workspace-preparation-owner-changed',
    )
    expect(await readTaskFixtures(h.db, { id: taskId })).toEqual([])
    expect(before.hostState.materializingSpaces.size).toBe(0)
    expect(existsSync(scratchDir)).toBe(false)
  })

  test('takeover between preparation and admission: the stale holder’s admit gets the durable 409', async () => {
    // The production preparation the route workspace calls, over one host's table and the local effects.
    const leases = createMaterializingSpaces()
    const preparationInput = {
      taskPorts: composeRepositoryWorkspacePorts(h.db),
      db: h.db,
      appHome: home,
      materializingSpaces: leases,
    }
    const binding = composeRepositoryPreparation({
      ...preparationInput,
      scratchEffects: composeLocalScratchWorkspaceEffects(preparationInput),
      preparationEffects: composeLocalRepositoryPreparationEffects(preparationInput),
    })
    const taskId = ulid()
    const prepared = await prepareScratchWorkspace({
      db: h.db,
      binding,
      appHome: home,
      materializingSpaces: leases,
      taskId,
      gitCommitIdentity: null,
      signal: new AbortController().signal,
    })
    expect(leases.has(taskId)).toBe(true)
    expect(await preparationState(taskId)).toBe('prepared')
    // The restart: the next process's table is empty; a day later its maintenance compensates the prepared row.
    const snapshot = snapshotMaintenanceTaskIds(() => [], createMaterializingSpaces())
    expect(
      await workerMaintenance(h.db, home).runGcPhase(
        scratchGc(snapshot, Date.now() + DAY + 60_000),
      ),
    ).toEqual({ scanned: 1, removed: 1, skipped: 0 })
    expect(await preparationState(taskId)).toBe('cleaned')
    // The stale holder's admission is refused by the journal's compare-and-swap (409); its rollback finds it cleaned.
    const refused = await withTaskExecutionWrite(h.db, (tx) => prepared.admit(tx)).then(
      () => null,
      (error: unknown) => error,
    )
    expect(refused).toMatchObject({
      code: 'workspace-preparation-owner-changed',
      category: 'conflict',
    })
    expect(httpStatusOf(refused as DomainError)).toBe(409)
    expect(await prepared.rollback()).toEqual({ taskId, complete: true, failures: [] })
    expect(leases.has(taskId)).toBe(false)
  })
})

describe('RFC-710 the lease table itself', () => {
  test('each call builds a fresh plain map; two tables share nothing', () => {
    const a = createMaterializingSpaces()
    const b = createMaterializingSpaces()
    expect(a).not.toBe(b)
    expect(a).toBeInstanceOf(Map)
    // A plain map: the census reads the factory; a frozen holder would hide module state from it.
    expect(Object.isFrozen(a)).toBe(false)
    a.set('task', { dir: '/home', startedAt: 1 })
    expect(a.has('task')).toBe(true)
    expect(b.has('task')).toBe(false)
    expect(snapshotMaintenanceTaskIds(() => ['driving', 'task'], a)).toEqual(['driving', 'task'])
    expect(snapshotMaintenanceTaskIds(() => ['driving'], b)).toEqual(['driving'])
  })
})
