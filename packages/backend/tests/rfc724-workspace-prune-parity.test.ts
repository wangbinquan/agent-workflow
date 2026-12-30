// RFC-724 T1 (AC-3 / AC-4 / AC-5, exit rules P3 / P4 / P5) — task-workspace reclamation parity transcript.
//
// Why this file exists: RFC-724 moves the task-workspace reclamation protocol — worktree and iso candidates, the task
// row's lease and the terminal-maintenance claim, the deletion order, the final stamp, crash recovery, the webhook-
// terminal take-over, the legacy unstamped-row heal and the claim finalization — out of source-control into
// task-execution, with the `worktreeGc` / `workspaceRecovery` job handlers. None of that may change behaviour. Every
// scenario below runs through the real compositions (`tests/helpers/rfc724PruneDriver.ts` is the only seam that
// differs between HEAD and the moved code) over a scripted filesystem, and its transcript — the filesystem effect calls
// with their arguments, the row differences of `tasks` and the two terminal-maintenance tables, the receipts and the log
// lines — must equal the one recorded on HEAD 2ce6277fa (`RFC724_PARITY_RECORD=1`) in
// `tests/fixtures/rfc724-workspace-prune-parity.json`, on both engines.
//
// P4 (upgrade in flight): the `P4 stop` cases leave a claim in each state with HEAD's code; the rows they left are
// stored verbatim in the fixture (`inflight`). The `P4 continue` cases insert those HEAD-written rows and let the current
// code's recovery and finalization complete them.
//
// RFC-746 gave `worktreeGc` a sixth phase after the recorded five: the partial step now continues, and the step added at
// the end deletes nothing, because the job of this scenario — like every job queued before RFC-746 — does not say how long
// script environments are kept.
//
// RFC-747: a receipt now also names the first task it could not clean up after (`failure`). The recording is of the code
// before that, so the names are taken out of the transcript and compared with `NAMED_FAILURES`; everything else must
// still equal the recording.
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { asc, eq } from 'drizzle-orm'

import { describeEachProvider } from './helpers/eachProvider'
import { nodeRunFixture, taskFixture, workflowFixture } from './helpers/model'
import {
  composePruneDriver,
  type PruneDriverFilesystem,
  type PruneDriverTerminalMaintenance,
} from './helpers/rfc724PruneDriver'
import { createHostedWorkspaceMaintenance } from '@/modules/source-control/infrastructure/crewstation/workspaceMaintenance'
import { DrizzleTerminalMaintenancePersistence } from '@/modules/task-execution/infrastructure/terminalMaintenancePersistence'
import type { WorkspaceHelper } from '@/platform/crewstation/workspaceProtocol'
import {
  configureLogger,
  resetLoggerForTest,
  setLoggerStdoutWriterForTest,
} from '@/platform/logging/logger'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { wsRef } from './helpers/workspaceRefs'

const FIXTURE = resolve(import.meta.dir, 'fixtures', 'rfc724-workspace-prune-parity.json')
const RECORD = process.env.RFC724_PARITY_RECORD === '1'
// WORKSPACE_PRUNING_LEASE_MS (30 min) — its declaration moves, so the value is restated here.
const LEASE = 30 * 60 * 1_000
const DAY = 24 * 60 * 60 * 1_000
const WF = '01JR724WF00000000000000000'
const id = (n: number) => `01JR724T${String(n).padStart(18, '0')}`

interface Recording {
  transcripts: Record<string, unknown>
  inflight: Record<string, InflightRows>
}
interface InflightRows {
  readonly tasks: readonly Record<string, unknown>[]
  readonly claims: readonly Record<string, unknown>[]
  readonly members: readonly Record<string, unknown>[]
  readonly present: readonly string[]
  readonly iso: readonly string[]
}

function readRecording(): Recording {
  if (!existsSync(FIXTURE)) return { transcripts: {}, inflight: {} }
  return JSON.parse(readFileSync(FIXTURE, 'utf8')) as Recording
}

function writeRecording(update: (recording: Recording) => void): void {
  const recording = readRecording()
  update(recording)
  const sorted = (value: Record<string, unknown>) =>
    Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
  writeFileSync(
    FIXTURE,
    JSON.stringify(
      {
        transcripts: sorted(recording.transcripts),
        inflight: sorted(recording.inflight as Record<string, unknown>),
      },
      null,
      2,
    ) + '\n',
  )
}

// ── Scripted filesystem: records every effect call with its arguments ───────────────────────────

interface Script {
  present: Set<string>
  iso: string[]
  merged: Set<string>
  failRemove: Set<string>
  scratch: { taskId: string; path: string }[]
  leaves: { taskId: string; path: string }[]
  aged: Set<string>
  materializing: Set<string>
  partial: { scanned: number; removed: number }
  /** Holds the first removal of a task until released (an in-flight removal on one instance). */
  hold?: { taskId: string; entered: () => void; release: Promise<void>; used: boolean }
}

function script(over: Partial<Script> = {}): Script {
  return {
    present: new Set(),
    iso: [],
    merged: new Set(),
    failRemove: new Set(),
    scratch: [],
    leaves: [],
    aged: new Set(),
    materializing: new Set(),
    partial: { scanned: 0, removed: 0 },
    ...over,
  }
}

const plain = (value: unknown): unknown =>
  value === undefined ? null : (JSON.parse(JSON.stringify(value)) as unknown)

function scriptedFilesystem(state: Script, calls: unknown[][]): PruneDriverFilesystem {
  type Fs = PruneDriverFilesystem
  return {
    exists(path: string) {
      calls.push(['exists', path])
      return state.present.has(path)
    },
    isMaterializingTask(taskId: string) {
      calls.push(['isMaterializingTask', taskId])
      return state.materializing.has(taskId)
    },
    async removeWorkspace(...args: Parameters<Fs['removeWorkspace']>) {
      const [task, repositories] = args
      calls.push(['removeWorkspace', plain(task), plain(repositories)])
      if (state.hold !== undefined && state.hold.taskId === task.id && !state.hold.used) {
        state.hold.used = true
        state.hold.entered()
        await state.hold.release
      }
      if (state.failRemove.has(task.id)) throw new Error(`scripted-remove-failure:${task.id}`)
      const existed = state.present.has(task.worktreePath)
      state.present.delete(task.worktreePath)
      for (const repository of repositories) state.present.delete(repository.worktreePath)
      return existed
    },
    async removeIsoContainer(...args: Parameters<Fs['removeIsoContainer']>) {
      const [task, taskId] = args
      calls.push(['removeIsoContainer', plain(task), taskId])
      if (state.failRemove.has(taskId)) throw new Error(`scripted-iso-failure:${taskId}`)
      const existed = state.iso.includes(taskId)
      state.iso = state.iso.filter((candidate) => candidate !== taskId)
      return existed
    },
    async isMerged(worktreePath: string, baseBranch: string, branch: string) {
      calls.push(['isMerged', worktreePath, baseBranch, branch])
      return state.merged.has(`${worktreePath}|${baseBranch}|${branch}`)
    },
    // RFC-727: the filesystem's paths are the adapter's references (the scripted state keeps plain paths).
    listScratchDirectories() {
      calls.push(['listScratchDirectories'])
      return { found: state.scratch.map((entry) => ({ ...entry, path: wsRef(entry.path) })) }
    },
    listWorktreeLeaves() {
      calls.push(['listWorktreeLeaves'])
      return { found: state.leaves.map((entry) => ({ ...entry, path: wsRef(entry.path) })) }
    },
    listIsoTaskIds() {
      calls.push(['listIsoTaskIds'])
      return { found: [...state.iso] }
    },
    async removeAgedPath(path: string, now: number, minAgeMs: number) {
      calls.push(['removeAgedPath', path, now, minAgeMs])
      return state.aged.has(path)
    },
    async runPartialCloneGc(now: number, cloneTimeoutMs: number) {
      calls.push(['runPartialCloneGc', now, cloneTimeoutMs])
      return state.partial
    },
  }
}

// ── Rows: the three tables the protocol touches ────────────────────────────────────────────────

const num = (value: unknown) => (value === null || value === undefined ? null : Number(value))

async function rows(db: PersistenceDb) {
  const {
    tasks,
    taskExecutionMaintenanceClaims: claims,
    taskExecutionMaintenanceMembers: members,
  } = tablesOf(db)
  const taskRows = await db
    .select({
      id: tasks.id,
      status: tasks.status,
      workspacePruningAt: tasks.workspacePruningAt,
      workspacePruneCause: tasks.workspacePruneCause,
      workspacePrunedAt: tasks.workspacePrunedAt,
      lifecycleEventRevision: tasks.lifecycleEventRevision,
      deletedAt: tasks.deletedAt,
    })
    .from(tasks)
    .orderBy(asc(tasks.id))
  const claimRows = await db.select().from(claims).orderBy(asc(claims.createdAt), asc(claims.id))
  const memberRows = await db
    .select()
    .from(members)
    .orderBy(asc(members.claimId), asc(members.taskId))
  return {
    tasks: taskRows.map((row) => ({
      ...row,
      workspacePruningAt: num(row.workspacePruningAt),
      workspacePrunedAt: num(row.workspacePrunedAt),
      lifecycleEventRevision: num(row.lifecycleEventRevision),
      deletedAt: num(row.deletedAt),
    })),
    claims: claimRows.map((row) => plain(row) as Record<string, unknown>),
    members: memberRows.map((row) => plain(row) as Record<string, unknown>),
  }
}

type Snapshot = Awaited<ReturnType<typeof rows>>

/** Claim ids are random; alias them by (creation time, root task, operation, state, revision). */
function aliases(after: Snapshot): Map<string, string> {
  const ordered = [...after.claims].sort((left, right) =>
    JSON.stringify([
      num(left.createdAt),
      left.rootTaskId,
      left.operation,
      left.state,
      left.revision,
    ]).localeCompare(
      JSON.stringify([
        num(right.createdAt),
        right.rootTaskId,
        right.operation,
        right.state,
        right.revision,
      ]),
    ),
  )
  return new Map(ordered.map((row, index) => [String(row.id), `claim#${index}`]))
}

function normalizeClaim(row: Record<string, unknown>, names: Map<string, string>) {
  return {
    ...row,
    id: names.get(String(row.id)) ?? '<unknown-claim>',
    createdAt: num(row.createdAt),
    updatedAt: num(row.updatedAt),
    revision: num(row.revision),
  }
}

function normalizeMember(row: Record<string, unknown>, names: Map<string, string>) {
  return {
    ...row,
    claimId: names.get(String(row.claimId)) ?? '<unknown-claim>',
    releasedAt: num(row.releasedAt),
    expectedTaskRevision: num(row.expectedTaskRevision),
    expectedOwnerRevision: num(row.expectedOwnerRevision),
    expectedTopologyRevision: num(row.expectedTopologyRevision),
  }
}

/** Claim ids also reach log fields and error messages; replace them by their aliases everywhere. */
function claimIdsAliased(names: Map<string, string>, value: unknown): unknown {
  if (typeof value === 'string') {
    let out = value
    for (const [claimId, alias] of names) out = out.split(claimId).join(alias)
    return out
  }
  if (Array.isArray(value)) return value.map((item) => claimIdsAliased(names, item))
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, claimIdsAliased(names, v)]))
  return value
}

function diffTable(
  before: readonly Record<string, unknown>[],
  after: readonly Record<string, unknown>[],
  key: (row: Record<string, unknown>) => string,
) {
  const left = new Map(before.map((row) => [key(row), row]))
  const right = new Map(after.map((row) => [key(row), row]))
  const out: unknown[] = []
  for (const [k, row] of right) {
    const previous = left.get(k)
    if (previous === undefined) {
      out.push({ added: k, row })
      continue
    }
    const changed: Record<string, unknown> = {}
    for (const field of Object.keys(row)) {
      if (JSON.stringify(previous[field]) !== JSON.stringify(row[field]))
        changed[field] = [previous[field], row[field]]
    }
    if (Object.keys(changed).length > 0) out.push({ changed: k, fields: changed })
  }
  for (const k of left.keys()) if (!right.has(k)) out.push({ removed: k })
  return out
}

function diffRows(before: Snapshot, after: Snapshot) {
  const names = aliases(after)
  return {
    tasks: diffTable(before.tasks, after.tasks, (row) => String(row.id)),
    claims: diffTable(
      before.claims.map((row) => normalizeClaim(row, names)),
      after.claims.map((row) => normalizeClaim(row, names)),
      (row) => String(row.id),
    ),
    members: diffTable(
      before.members.map((row) => normalizeMember(row, names)),
      after.members.map((row) => normalizeMember(row, names)),
      (row) => `${String(row.claimId)}|${String(row.taskId)}`,
    ),
  }
}

// ── Log lines ────────────────────────────────────────────────────────────────────────────────

let logLines: Record<string, unknown>[] = []
beforeEach(() => {
  logLines = []
  configureLogger({ jsonMode: true, level: 'info' })
  setLoggerStdoutWriterForTest((line) => {
    try {
      const { ts: _ts, ...rest } = JSON.parse(line) as Record<string, unknown>
      logLines.push(rest)
    } catch {
      logLines.push({ raw: line })
    }
  })
})
afterEach(() => resetLoggerForTest())

const wall = (value: unknown): unknown => {
  if (typeof value === 'number' && value > 1e12) return '<wall>'
  if (Array.isArray(value)) return value.map(wall)
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, wall(v)]))
  return value
}

async function settle<T>(run: () => Promise<T>): Promise<Settled> {
  try {
    return { ok: plain(await run()) }
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  }
}

type Settled = { readonly ok: unknown } | { readonly error: string }

function withoutFailure(settled: Settled): {
  readonly result: Settled
  readonly failure?: unknown
} {
  if (!('ok' in settled) || settled.ok === null || typeof settled.ok !== 'object')
    return { result: settled }
  if (Array.isArray(settled.ok) || !('failure' in settled.ok)) return { result: settled }
  const { failure, ...receipt } = settled.ok
  return { result: { ok: receipt }, failure }
}

const named = (n: number, message: string, code = 'job-failed') => ({ piece: id(n), code, message })
const stoppedIso = (before: string) => ({
  'run until the stop': named(1, `rfc724-stopped-before:${before}`),
})
/** Scenario, step, and the task its receipt names. A step that is not here names none. */
const NAMED_FAILURES: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  'worktree deletion failure then recovery': {
    'worktree with failing deletion': named(1, `scripted-remove-failure:${id(1)}`),
  },
  'iso full matrix': {
    'iso (9 active)': named(11, `scripted-iso-failure:${id(11)}`),
    'iso again': named(11, `scripted-iso-failure:${id(11)}`),
    'recovery completes the kept iso claim': named(
      7,
      `task '${id(7)}' no longer owns a workspace-prune tombstone`,
      'WorkspaceMaintenanceConflictError',
    ),
  },
  'recovery protocol conflicts': {
    recover: named(1, "workspace maintenance claim 'claim#0' has an invalid plan"),
  },
  'P4 stop iso-container claimed': stoppedIso('io-complete'),
  'P4 stop iso-container recovery-required': stoppedIso('io-complete'),
  'P4 stop iso-container io-complete': stoppedIso('db-finalized'),
  'P4 stop iso-container db-finalized': stoppedIso('completed'),
  'P4 stop iso-container cleanup-pending': stoppedIso('completed'),
}

// ── Crash injection: a step that throws once, as if the process stopped there ──────────────────

function crashing(
  real: PruneDriverTerminalMaintenance,
  at: 'io-complete' | 'db-finalized' | 'completed',
): PruneDriverTerminalMaintenance {
  let armed = true
  const fire = () => {
    if (!armed) return
    armed = false
    throw new Error(`rfc724-stopped-before:${at}`)
  }
  return {
    snapshotMembers: (ids) => real.snapshotMembers(ids),
    claim: (input) => real.claim(input),
    listRecoverable: (input) => real.listRecoverable(input),
    async transition(input) {
      if (input.to === at) fire()
      return await real.transition(input)
    },
    async complete(input) {
      if (at === 'completed') fire()
      return await real.complete(input)
    },
  }
}

// ── Seeds ────────────────────────────────────────────────────────────────────────────────────

interface Seed {
  readonly n: number
  readonly status?: 'done' | 'failed' | 'canceled' | 'interrupted' | 'running'
  readonly spaceKind?: 'remote' | 'scratch' | 'local'
  readonly worktreePath?: string
  readonly repoPath?: string
  readonly finishedAt?: number | null
  readonly workspacePruningAt?: number | null
  readonly workspacePruneCause?: 'webhook-terminal' | null
  readonly workspacePrunedAt?: number | null
  readonly eventSubscriptionId?: string | null
  readonly repos?: readonly { mountPath: string; repoPath: string; branch: string }[]
}

async function seed(db: PersistenceDb, s: Seed): Promise<string> {
  const taskId = id(s.n)
  const worktreePath = s.worktreePath ?? `/w/${s.n}`
  await taskFixture(db, {
    id: taskId,
    name: `rfc724-${s.n}`,
    workflowId: WF,
    workflowSnapshot: '{}',
    repoPath: s.repoPath ?? `/r/${s.n}`,
    worktreePath,
    baseBranch: 'main',
    branch: `agent-workflow/${s.n}`,
    status: s.status ?? 'done',
    inputs: '{}',
    spaceKind: s.spaceKind ?? 'remote',
    startedAt: 1,
    finishedAt: s.finishedAt === undefined ? 2 : s.finishedAt,
    workspacePruningAt: s.workspacePruningAt ?? null,
    workspacePruneCause: s.workspacePruneCause ?? null,
    workspacePrunedAt: s.workspacePrunedAt ?? null,
    eventSubscriptionId: s.eventSubscriptionId ?? null,
    ...(s.repos === undefined
      ? {}
      : {
          repos: s.repos.map((repo, index) => ({
            repoIndex: index,
            mountPath: repo.mountPath,
            repoPath: repo.repoPath,
            branch: repo.branch,
            baseBranch: 'main',
            worktreePath: `${worktreePath}/${repo.mountPath}`,
          })),
        }),
  })
  return taskId
}

async function seedWorkflow(db: PersistenceDb): Promise<void> {
  await workflowFixture(db, {
    id: WF,
    name: 'rfc724 parity',
    definition: '{}',
    createdAt: 1,
    updatedAt: 1,
  })
}

const gc = (
  phase: 'worktree' | 'iso' | 'scratch' | 'orphan' | 'partial',
  now: number,
  over: {
    activeTaskIds?: readonly string[]
    worktreeAutoGc?: { enabled: boolean; olderThanDays?: number; onlyMerged?: boolean }
  } = {},
) => ({
  phase,
  activeTaskIds: [...(over.activeTaskIds ?? [])],
  worktreeAutoGc: over.worktreeAutoGc ?? { enabled: true },
  gitCloneTimeoutMs: 30_000,
  now,
})

// ── Scenario runner ──────────────────────────────────────────────────────────────────────────

interface Context {
  readonly db: PersistenceDb
  readonly state: Script
  readonly calls: unknown[][]
  readonly terminalMaintenance: DrizzleTerminalMaintenancePersistence
  driver(over?: {
    terminalMaintenance?: PruneDriverTerminalMaintenance
    filesystem?: PruneDriverFilesystem
  }): ReturnType<typeof composePruneDriver>
}

function record(name: string, transcript: unknown): void {
  const normalized = plain(wall(transcript))
  if (RECORD) {
    writeRecording((recording) => {
      recording.transcripts[name] = normalized
    })
    return
  }
  const expected = readRecording().transcripts[name]
  expect(expected, `missing HEAD recording for '${name}'`).toBeDefined()
  expect(normalized).toEqual(expected)
}

describeEachProvider('RFC-724 workspace-prune parity transcript', (h) => {
  const context = (state: Script): Context => {
    const calls: unknown[][] = []
    const terminalMaintenance = new DrizzleTerminalMaintenancePersistence(h.db)
    return {
      db: h.db,
      state,
      calls,
      terminalMaintenance,
      driver: (over = {}) =>
        composePruneDriver({
          db: h.db,
          filesystem: over.filesystem ?? scriptedFilesystem(state, calls),
          terminalMaintenance: over.terminalMaintenance ?? terminalMaintenance,
        }),
    }
  }

  // The candidate order of a phase comes from an unordered SELECT, so each engine keeps its own recording; the moved
  // code runs the same SQL and must reproduce its engine's sequence.
  const engine = () => h.capabilities.provider
  async function scenario(
    scenarioName: string,
    state: Script,
    arrange: (c: Context) => Promise<void>,
    act: (
      c: Context,
      step: (label: string, run: () => Promise<unknown>) => Promise<void>,
    ) => Promise<void>,
  ): Promise<void> {
    await seedWorkflow(h.db)
    const c = context(state)
    await arrange(c)
    const before = await rows(h.db)
    c.calls.length = 0
    logLines = []
    const steps: unknown[] = []
    const failures: Record<string, unknown> = {}
    await act(c, async (label, run) => {
      const { result, failure } = withoutFailure(await settle(run))
      steps.push({ label, result })
      if (failure !== undefined) failures[label] = failure
    })
    const after = await rows(h.db)
    expect(claimIdsAliased(aliases(after), failures)).toEqual(NAMED_FAILURES[scenarioName] ?? {})
    record(
      `${scenarioName} [${engine()}]`,
      claimIdsAliased(aliases(after), {
        steps,
        fs: c.calls,
        rows: diffRows(before, after),
        logs: logLines,
        present: [...c.state.present].sort(),
        iso: [...c.state.iso].sort(),
      }),
    )
  }

  // ── Worktree phase ──

  test('worktree: single root, multi-repo, scratch, merged / unmerged, age, active, missing, unbound, lease', async () => {
    const state = script({
      present: new Set([
        '/w/1',
        '/w/2',
        '/w/2/app',
        '/w/2/lib',
        '/w/3',
        '/w/3/app',
        '/w/3/lib',
        '/w/4',
        '/w/5',
        '/w/6',
        '/w/7',
        '/w/8',
        '/w/14',
        '/w/15',
      ]),
      merged: new Set([
        '/w/2/app|main|agent-workflow/2',
        '/w/2/lib|main|agent-workflow/2',
        '/w/3/app|main|agent-workflow/3',
        '/w/5|main|agent-workflow/5',
        '/w/7|main|agent-workflow/7',
      ]),
    })
    await scenario(
      'worktree full matrix (onlyMerged, olderThanDays)',
      state,
      async ({ db }) => {
        const now = 100 * DAY
        await seed(db, { n: 1, finishedAt: now - 2 * DAY })
        await seed(db, {
          n: 2,
          finishedAt: now - 2 * DAY,
          repos: [
            { mountPath: 'app', repoPath: '/r/2/app', branch: 'agent-workflow/2' },
            { mountPath: 'lib', repoPath: '/r/2/lib', branch: 'agent-workflow/2' },
          ],
        })
        await seed(db, {
          n: 3,
          finishedAt: now - 2 * DAY,
          repos: [
            { mountPath: 'app', repoPath: '/r/3/app', branch: 'agent-workflow/3' },
            { mountPath: 'lib', repoPath: '/r/3/lib', branch: 'agent-workflow/3' },
          ],
        })
        await seed(db, { n: 4, spaceKind: 'scratch', finishedAt: now - 2 * DAY })
        await seed(db, { n: 5, finishedAt: now - 2 * DAY })
        await seed(db, { n: 6, finishedAt: now - 2 * DAY })
        await seed(db, { n: 7, finishedAt: now - 1_000 })
        await seed(db, { n: 8, finishedAt: now - 2 * DAY })
        await seed(db, { n: 9, finishedAt: now - 2 * DAY })
        await seed(db, { n: 10, finishedAt: now - 2 * DAY, workspacePruningAt: now - 5 })
        await seed(db, { n: 11, worktreePath: '', finishedAt: now - 2 * DAY })
        await seed(db, {
          n: 12,
          worktreePath: '',
          finishedAt: now - 2 * DAY,
          workspacePruningAt: now - 5,
        })
        await seed(db, { n: 13, status: 'running', finishedAt: null })
        await seed(db, { n: 14, finishedAt: now - 2 * DAY, workspacePruningAt: now - 1_000 })
        await seed(db, {
          n: 15,
          finishedAt: now - 2 * DAY,
          workspacePruningAt: now - LEASE - 1,
        })
        await seed(db, { n: 16, finishedAt: now - 2 * DAY, workspacePrunedAt: 7 })
        await seed(db, { n: 17, status: 'failed', finishedAt: now - 2 * DAY })
        await seed(db, { n: 18, status: 'canceled', finishedAt: now - 2 * DAY })
      },
      async (c, step) => {
        const now = 100 * DAY
        const driver = c.driver()
        await step('worktree onlyMerged + olderThanDays 1 (6 active)', () =>
          driver.runGcPhase(
            gc('worktree', now, {
              activeTaskIds: [id(6)],
              worktreeAutoGc: { enabled: true, olderThanDays: 1, onlyMerged: true },
            }),
          ),
        )
        await step('worktree again, no filters', () => driver.runGcPhase(gc('worktree', now + 1)))
      },
    )
  })

  test('worktree: disabled, empty and zero-age settings', async () => {
    const state = script({ present: new Set(['/w/1']) })
    await scenario(
      'worktree disabled and olderThanDays 0',
      state,
      async ({ db }) => {
        await seed(db, { n: 1, finishedAt: 1_000 })
      },
      async (c, step) => {
        const driver = c.driver()
        await step('disabled', () =>
          driver.runGcPhase(gc('worktree', 2_000, { worktreeAutoGc: { enabled: false } })),
        )
        await step('olderThanDays 0 removes regardless of age', () =>
          driver.runGcPhase(
            gc('worktree', 1_001, { worktreeAutoGc: { enabled: true, olderThanDays: 0 } }),
          ),
        )
      },
    )
  })

  test('worktree: deletion failure keeps both claims and recovery completes them', async () => {
    const state = script({ present: new Set(['/w/1']), failRemove: new Set([id(1)]) })
    await scenario(
      'worktree deletion failure then recovery',
      state,
      async ({ db }) => {
        await seed(db, { n: 1 })
      },
      async (c, step) => {
        const driver = c.driver()
        await step('worktree with failing deletion', () => driver.runGcPhase(gc('worktree', 5_000)))
        c.state.failRemove.clear()
        await step('periodic recovery', () => driver.recover({ activeTaskIds: [], now: 6_000 }))
        await step('worktree after recovery', () => driver.runGcPhase(gc('worktree', 7_000)))
      },
    )
  })

  // ── Iso phase ──

  test('iso: terminal, non-terminal, interrupted, live child, stamped, no row, foreign claim, held lease, active, failure', async () => {
    const state = script({
      iso: [id(1), id(2), id(3), id(4), id(6), id(7), id(8), id(9), id(10), id(11), id(99)],
      failRemove: new Set([id(11)]),
    })
    await scenario(
      'iso full matrix',
      state,
      async ({ db, terminalMaintenance }) => {
        await seed(db, { n: 1 })
        await seed(db, { n: 2, status: 'running', finishedAt: null })
        await seed(db, { n: 3, status: 'interrupted' })
        await seed(db, { n: 4 })
        await seed(db, { n: 5, status: 'running', finishedAt: null })
        await nodeRunFixture(db, {
          id: '01JR724NR00000000000000004',
          taskId: id(4),
          nodeId: 'call',
          status: 'running',
          childTaskId: id(5),
        })
        await seed(db, { n: 6, workspacePrunedAt: 9 })
        await seed(db, { n: 7 })
        const members = await terminalMaintenance.snapshotMembers([id(7)])
        await terminalMaintenance.claim({
          rootTaskId: id(7),
          operation: 'workspace-gc',
          members,
          cleanupPlanJson: JSON.stringify({ v: 1, kind: 'workspace-prune', taskId: id(7) }),
          now: 50,
        })
        await seed(db, { n: 8, workspacePruningAt: 40 })
        await seed(db, { n: 9 })
        await seed(db, { n: 10, status: 'failed' })
        await seed(db, { n: 11, status: 'canceled' })
      },
      async (c, step) => {
        const driver = c.driver()
        await step('iso (9 active)', () =>
          driver.runGcPhase(gc('iso', 3_000, { activeTaskIds: [id(9)] })),
        )
        await step('iso again', () => driver.runGcPhase(gc('iso', 3_001)))
        c.state.failRemove.clear()
        await step('recovery completes the kept iso claim', () =>
          driver.recover({ activeTaskIds: [], now: 3_002 }),
        )
      },
    )
  })

  test('iso: empty listing', async () => {
    await scenario(
      'iso empty listing',
      script(),
      async ({ db }) => {
        await seed(db, { n: 1 })
      },
      async (c, step) => {
        await step('iso', () => c.driver().runGcPhase(gc('iso', 1_000)))
      },
    )
  })

  // ── Finalization command ──

  test('finalize: claimed, again, not claimed, foreign claim, member conflict, failure, missing row, not terminal', async () => {
    const state = script({ present: new Set(['/w/1', '/w/3', '/w/4', '/w/5', '/w/7']) })
    await scenario(
      'finalize matrix',
      state,
      async ({ db, terminalMaintenance }) => {
        await seed(db, { n: 1, workspacePruningAt: 100 })
        await seed(db, { n: 2 })
        await seed(db, { n: 3, workspacePruningAt: 100 })
        const isoMembers = await terminalMaintenance.snapshotMembers([id(3)])
        await terminalMaintenance.claim({
          rootTaskId: id(3),
          operation: 'workspace-gc',
          members: isoMembers,
          cleanupPlanJson: JSON.stringify({ v: 1, kind: 'iso-container', taskId: id(3) }),
          now: 60,
        })
        await seed(db, { n: 4, workspacePruningAt: 100 })
        const deleteMembers = await terminalMaintenance.snapshotMembers([id(4)])
        await terminalMaintenance.claim({
          rootTaskId: id(4),
          operation: 'delete',
          members: deleteMembers,
          cleanupPlanJson: JSON.stringify({ v: 1, kind: 'delete', taskId: id(4) }),
          now: 61,
        })
        await seed(db, { n: 5, workspacePruningAt: 100 })
        await seed(db, { n: 7, status: 'running', finishedAt: null, workspacePruningAt: 100 })
      },
      async (c, step) => {
        const driver = c.driver()
        await step('claimed → removed', () => driver.finalize(id(1), 200))
        await step('again → already pruned', () => driver.finalize(id(1), 201))
        await step('not claimed', () => driver.finalize(id(2), 202))
        await step('foreign iso claim → busy', () => driver.finalize(id(3), 203))
        await step('member held by delete → busy', () => driver.finalize(id(4), 204))
        c.state.failRemove.add(id(5))
        await step('deletion failure throws, claim kept', () => driver.finalize(id(5), 205))
        c.state.failRemove.clear()
        await step('finalize again completes', () => driver.finalize(id(5), 206))
        await step('missing row', () => driver.finalize(id(6), 207))
        await step('not terminal', () => driver.finalize(id(7), 208))
        await step('at defaults to now', async () => {
          await driver.finalize(id(2))
          return 'ok'
        })
      },
    )
  })

  test('finalize: two concurrent calls on one instance', async () => {
    const state = script({ present: new Set(['/w/1']) })
    await scenario(
      'finalize concurrent in-flight',
      state,
      async ({ db }) => {
        await seed(db, { n: 1, workspacePruningAt: 100 })
      },
      async (c, step) => {
        const driver = c.driver()
        await step(
          'two at once',
          async () => await Promise.all([driver.finalize(id(1), 300), driver.finalize(id(1), 301)]),
        )
      },
    )
  })

  // ── Recovery ──

  test('recovery: webhook claims at boot vs periodic, active skip, legacy heal', async () => {
    const state = script({ present: new Set(['/w/1', '/w/2', '/w/3', '/w/5', '/w/8']) })
    await scenario(
      'recovery webhook and legacy heal',
      state,
      async ({ db }) => {
        const now = 10 * LEASE
        const webhook = {
          workspacePruneCause: 'webhook-terminal' as const,
          eventSubscriptionId: '01JR724SUB0000000000000000',
        }
        await seed(db, { n: 1, ...webhook, workspacePruningAt: now - 1_000 })
        await seed(db, { n: 2, ...webhook, workspacePruningAt: now - LEASE - 1 })
        await seed(db, { n: 3, ...webhook, workspacePruningAt: now - LEASE - 2 })
        await seed(db, {
          n: 4,
          ...webhook,
          status: 'failed',
          workspacePruningAt: now - LEASE - 3,
        })
        await seed(db, { n: 5, ...webhook, spaceKind: 'local', workspacePruningAt: now - LEASE })
        await seed(db, { n: 6, status: 'failed' })
        await seed(db, { n: 7, status: 'canceled', worktreePath: '' })
        await seed(db, { n: 8 })
        await seed(db, { n: 9, status: 'running', finishedAt: null })
      },
      async (c, step) => {
        const now = 10 * LEASE
        const driver = c.driver()
        await step('periodic (stale only, 3 active)', () =>
          driver.recover({ activeTaskIds: [id(3)], now }),
        )
        await step('boot (all)', () =>
          driver.recover({ activeTaskIds: [], now: now + 1, webhookClaims: 'all' }),
        )
        await step('boot again', () =>
          driver.recover({ activeTaskIds: [], now: now + 2, webhookClaims: 'all' }),
        )
      },
    )
  })

  test('recovery: invalid plan, foreign kind, task disappeared, tombstone lost', async () => {
    const state = script({ present: new Set(['/w/2', '/w/4']) })
    await scenario(
      'recovery protocol conflicts',
      state,
      async ({ db, terminalMaintenance }) => {
        await seed(db, { n: 1 })
        const m1 = await terminalMaintenance.snapshotMembers([id(1)])
        await terminalMaintenance.claim({
          rootTaskId: id(1),
          operation: 'workspace-gc',
          members: m1,
          cleanupPlanJson: JSON.stringify({ v: 2, kind: 'workspace-prune', taskId: id(1) }),
          now: 10,
        })
        await seed(db, { n: 2 })
        const m2 = await terminalMaintenance.snapshotMembers([id(2)])
        await terminalMaintenance.claim({
          rootTaskId: id(2),
          operation: 'workspace-gc',
          members: m2,
          cleanupPlanJson: JSON.stringify({ v: 1, kind: 'workspace-prune', taskId: id(2) }),
          now: 11,
        })
        await seed(db, { n: 4, workspacePruningAt: 5 })
        const m4 = await terminalMaintenance.snapshotMembers([id(4)])
        await terminalMaintenance.claim({
          rootTaskId: id(4),
          operation: 'workspace-gc',
          members: m4,
          cleanupPlanJson: JSON.stringify({ v: 1, kind: 'workspace-prune', taskId: id(4) }),
          now: 12,
        })
        // The tombstone was lost after the claim (an operator reset): io-complete cannot stamp.
        await db
          .update(tablesOf(db).tasks)
          .set({ workspacePruningAt: null })
          .where(eq(tablesOf(db).tasks.id, id(4)))
      },
      async (c, step) => {
        await step('recover', () => c.driver().recover({ activeTaskIds: [], now: 1_000 }))
      },
    )
  })

  test('in flight on one instance: a second finalize and a recovery pass leave the claimed task alone', async () => {
    let entered!: () => void
    const inside = new Promise<void>((resolve) => {
      entered = resolve
    })
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const state = script({
      present: new Set(['/w/1']),
      hold: { taskId: id(1), entered, release: held, used: false },
    })
    await scenario(
      'in-flight finalize and recovery on one instance',
      state,
      async ({ db }) => {
        await seed(db, { n: 1, workspacePruningAt: 100 })
      },
      async (c, step) => {
        const driver = c.driver()
        const first = driver.finalize(id(1), 400)
        await inside
        await step('second finalize while the first removes', () => driver.finalize(id(1), 401))
        await step('recovery while the first removes', () =>
          driver.recover({ activeTaskIds: [], now: 402 }),
        )
        release()
        await step('first finalize completes', async () => {
          await first
          return 'returned'
        })
      },
    )
  })

  test('iso: a refused terminal-maintenance claim releases the transient iso lease', async () => {
    await scenario(
      'iso refused claim releases the lease',
      script({ iso: [id(1)] }),
      async ({ db, terminalMaintenance }) => {
        await seed(db, { n: 1 })
        const members = await terminalMaintenance.snapshotMembers([id(1)])
        await terminalMaintenance.claim({
          rootTaskId: id(1),
          operation: 'delete',
          members,
          cleanupPlanJson: JSON.stringify({ v: 1, kind: 'delete', taskId: id(1) }),
          now: 70,
        })
      },
      async (c, step) => {
        await step('iso', () => c.driver().runGcPhase(gc('iso', 600)))
      },
    )
  })

  // ── Jobs: the six-phase cursor and the recovery job through the bootstrap table ──

  test('jobs: worktreeGc six phases with cursor, workspaceRecovery counters', async () => {
    const state = script({
      present: new Set(['/w/1']),
      iso: [id(2)],
      scratch: [
        { taskId: id(1), path: '/scratch/1' },
        { taskId: 'orphan-a', path: '/scratch/orphan-a' },
        { taskId: 'orphan-b', path: '/scratch/orphan-b' },
        { taskId: 'leased', path: '/scratch/leased' },
      ],
      leaves: [
        { taskId: id(2), path: '/worktrees/r/2' },
        { taskId: 'orphan-c', path: '/worktrees/r/orphan-c' },
      ],
      aged: new Set(['/scratch/orphan-a', '/worktrees/r/orphan-c']),
      materializing: new Set(['leased']),
      partial: { scanned: 3, removed: 1 },
    })
    await scenario(
      'jobs worktreeGc chain and workspaceRecovery',
      state,
      async ({ db }) => {
        await seed(db, { n: 1 })
        await seed(db, { n: 2 })
      },
      async (c, step) => {
        const driver = c.driver()
        let cursor: unknown
        for (const phase of [
          'worktree',
          'iso',
          'scratch',
          'orphan',
          'partial',
          'script-environments',
        ]) {
          await step(`worktreeGc ${phase}`, async () => {
            const result = await driver.runJob(
              'worktreeGc',
              { worktreeAutoGc: { enabled: true }, activeTaskIds: ['active-x'] },
              cursor,
            )
            cursor = result.continuation?.cursor
            return result
          })
        }
        await step('worktreeGc invalid cursor', () =>
          driver.runJob('worktreeGc', { worktreeAutoGc: { enabled: true } }, { version: 2 }),
        )
        await step('workspaceRecovery', () =>
          driver.runJob('workspaceRecovery', { activeTaskIds: [] }),
        )
      },
    )
  })

  test('direct phases: scratch, orphan and partial with anchors and leases', async () => {
    const state = script({
      scratch: [
        { taskId: id(1), path: '/scratch/1' },
        { taskId: 'orphan-a', path: '/scratch/orphan-a' },
        { taskId: 'young', path: '/scratch/young' },
        { taskId: 'leased', path: '/scratch/leased' },
        { taskId: 'active', path: '/scratch/active' },
      ],
      leaves: [
        { taskId: id(1), path: '/worktrees/r/1' },
        { taskId: 'orphan-c', path: '/worktrees/r/orphan-c' },
      ],
      aged: new Set(['/scratch/orphan-a', '/worktrees/r/orphan-c']),
      materializing: new Set(['leased']),
      partial: { scanned: 4, removed: 2 },
    })
    await scenario(
      'scratch orphan partial phases',
      state,
      async ({ db }) => {
        await seed(db, { n: 1 })
      },
      async (c, step) => {
        const driver = c.driver()
        for (const phase of ['scratch', 'orphan', 'partial'] as const)
          await step(phase, () =>
            driver.runGcPhase(gc(phase, 9 * DAY, { activeTaskIds: ['active'] })),
          )
      },
    )
  })

  // ── Hosted (CrewStation) filesystem adapter driven through the same protocol ──

  test('hosted adapter: helper commands and arguments for worktree, iso, finalize and recovery', async () => {
    const helperCalls: unknown[] = []
    const probes: Record<string, string> = { [id(1)]: 'running', [id(3)]: 'running' }
    const helper: WorkspaceHelper = {
      async call<T>(taskId: string, operation: string, value: unknown): Promise<T> {
        helperCalls.push([taskId, operation, plain(value)])
        const method = (value as { method?: string }).method
        if (operation === 'exists') return true as T
        if (method === 'listIsoTaskIds') return (taskId === id(1) ? [id(1), id(2)] : [id(4)]) as T
        if (method === 'listScratchDirectories' || method === 'listWorktreeLeaves') return [] as T
        if (method === 'runPartialCloneGc') return { scanned: 0, removed: 0 } as T
        return true as T
      },
    }
    const hosted = createHostedWorkspaceMaintenance({
      helper,
      workspaces: {
        find: async (taskId) =>
          probes[taskId] === undefined ? null : { taskId, businessTaskId: `cs-${taskId}` },
        probe: async (taskId) => (probes[taskId] ?? 'absent') as never,
        listRunning: async () =>
          Object.keys(probes).map((taskId) => ({ taskId, businessTaskId: `cs-${taskId}` })),
      },
      isMaterializingTask: () => false,
    })
    const ref = (owner: number, path: string) => `cs-workspace:${id(owner)}${path}`
    await scenario(
      'hosted adapter protocol',
      script(),
      async ({ db }) => {
        await seed(db, {
          n: 1,
          worktreePath: ref(1, `/worktrees/${id(1)}`),
          repoPath: ref(1, '/repos/repo'),
        })
        await seed(db, {
          n: 3,
          worktreePath: ref(3, `/worktrees/${id(3)}`),
          repoPath: ref(3, '/repos/repo'),
          workspacePruningAt: 100,
        })
        await seed(db, {
          n: 5,
          worktreePath: ref(1, '/worktrees/borrowed'),
          repoPath: ref(1, '/r'),
        })
      },
      async (c, step) => {
        const driver = c.driver({ filesystem: hosted as unknown as PruneDriverFilesystem })
        await step('worktree', () => driver.runGcPhase(gc('worktree', 1_000)))
        await step('iso', () => driver.runGcPhase(gc('iso', 1_001)))
        await step('finalize', () => driver.finalize(id(3), 1_002))
        await step('recover', () => driver.recover({ activeTaskIds: [], now: 1_003 }))
        c.calls.push(...helperCalls.map((call) => ['helper', call]))
      },
    )
  })

  // ── P4: claims HEAD's code leaves in each state, completed by the current code ──

  interface Stop {
    readonly kind: 'workspace-prune' | 'iso-container'
    readonly state:
      | 'claimed'
      | 'io-complete'
      | 'db-finalized'
      | 'cleanup-pending'
      | 'recovery-required'
  }
  const STOPS: readonly Stop[] = [
    { kind: 'workspace-prune', state: 'claimed' },
    { kind: 'workspace-prune', state: 'io-complete' },
    { kind: 'workspace-prune', state: 'db-finalized' },
    { kind: 'workspace-prune', state: 'cleanup-pending' },
    { kind: 'workspace-prune', state: 'recovery-required' },
    { kind: 'iso-container', state: 'claimed' },
    { kind: 'iso-container', state: 'io-complete' },
    { kind: 'iso-container', state: 'db-finalized' },
    { kind: 'iso-container', state: 'cleanup-pending' },
    { kind: 'iso-container', state: 'recovery-required' },
  ]
  const stopName = (stop: Stop) => `${stop.kind} ${stop.state}`
  const stopSeed = (stop: Stop): Seed => ({
    n: 1,
    workspacePruningAt: stop.kind === 'workspace-prune' ? 100 : null,
  })

  for (const stop of STOPS) {
    test(`P4 stop: ${stopName(stop)}`, async () => {
      const state = script({
        present: new Set(['/w/1']),
        iso: stop.kind === 'iso-container' ? [id(1)] : [],
      })
      await scenario(
        `P4 stop ${stopName(stop)}`,
        state,
        async ({ db }) => {
          await seed(db, stopSeed(stop))
        },
        async (c, step) => {
          const at =
            stop.state === 'claimed' || stop.state === 'recovery-required'
              ? 'io-complete'
              : stop.state === 'io-complete'
                ? 'db-finalized'
                : 'completed'
          const driver = c.driver({ terminalMaintenance: crashing(c.terminalMaintenance, at) })
          await step('run until the stop', () =>
            stop.kind === 'workspace-prune'
              ? driver.finalize(id(1), 500)
              : driver.runGcPhase(gc('iso', 500)),
          )
          if (stop.state === 'cleanup-pending' || stop.state === 'recovery-required') {
            const [held] = await c.terminalMaintenance.listRecoverable({
              operation: 'workspace-gc',
            })
            if (held === undefined) throw new Error('rfc724: no held claim to move')
            await step(`move to ${stop.state}`, async () => {
              await c.terminalMaintenance.transition({
                claim: held.claim,
                to: stop.state,
                now: 501,
              })
              return stop.state
            })
          }
          const left = await rows(c.db)
          if (RECORD && readRecording().inflight[`${stopName(stop)} [${engine()}]`] === undefined) {
            writeRecording((recording) => {
              recording.inflight[`${stopName(stop)} [${engine()}]`] = {
                tasks: left.tasks,
                claims: left.claims,
                members: left.members,
                present: [...c.state.present].sort(),
                iso: [...c.state.iso].sort(),
              }
            })
          }
        },
      )
    })

    for (const via of stop.kind === 'workspace-prune'
      ? (['finalize', 'recover'] as const)
      : (['recover'] as const))
      test(`P4 continue: ${stopName(stop)} written by HEAD, completed via ${via}`, async () => {
        const inflight = readRecording().inflight[`${stopName(stop)} [${engine()}]`]
        expect(inflight, `missing HEAD in-flight rows for '${stopName(stop)}'`).toBeDefined()
        const rowsLeft = inflight as InflightRows
        const state = script({ present: new Set(rowsLeft.present), iso: [...rowsLeft.iso] })
        await scenario(
          `P4 continue ${stopName(stop)} via ${via}`,
          state,
          async ({ db }) => {
            await seed(db, stopSeed(stop))
            const { tasks, taskExecutionMaintenanceClaims, taskExecutionMaintenanceMembers } =
              tablesOf(db)
            for (const task of rowsLeft.tasks) {
              await db
                .update(tasks)
                .set({
                  workspacePruningAt: task.workspacePruningAt as number | null,
                  workspacePruneCause: task.workspacePruneCause as 'webhook-terminal' | null,
                  workspacePrunedAt: task.workspacePrunedAt as number | null,
                })
                .where(eq(tasks.id, String(task.id)))
            }
            for (const claim of rowsLeft.claims)
              await db
                .insert(taskExecutionMaintenanceClaims)
                .values(claim as typeof taskExecutionMaintenanceClaims.$inferInsert)
            for (const member of rowsLeft.members)
              await db
                .insert(taskExecutionMaintenanceMembers)
                .values(member as typeof taskExecutionMaintenanceMembers.$inferInsert)
          },
          async (c, step) => {
            const driver = c.driver()
            if (via === 'finalize')
              await step('finalize', async () => {
                await driver.finalize(id(1), 900)
                return 'returned'
              })
            await step('recover', () => driver.recover({ activeTaskIds: [], now: 901 }))
            await step('recover again', () => driver.recover({ activeTaskIds: [], now: 902 }))
            await step('iso pass', () => driver.runGcPhase(gc('iso', 903)))
          },
        )
      })
  }
})
