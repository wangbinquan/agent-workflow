// RFC-633 — fixtures of the statistics projection's write-pipeline tests (`rfc633-projection-*`,
// design/RFC-633-observability-complete-live-statistics/design.md §14 items 2–7):
//   - a projected unit built from hand-made facts by the real `flattenUnit`, and the outcome the
//     store writes for it;
//   - the six projection tables read back as plain rows (numbers as numbers on both engines), and
//     rows seeded directly where a test needs a state the pipeline would take long to reach;
//   - assemblers that hand the projector whatever facts a test set for a unit (or fail for it);
//   - a store that records every call, for the background loops;
//   - a hand-moved clock.
import { eq } from 'drizzle-orm'

import type {
  CaseKindAssembler,
  TaskKindAssembler,
  UnitAssembly,
} from '@/modules/run-observability/application/projection/assembly'
import type {
  ClaimedUnit,
  ProjectionOutcome,
  ProjectionStore,
  UnitMark,
} from '@/modules/run-observability/application/projection/ports'
import { terminalAtOf } from '@/modules/run-observability/application/projection/workflowAssembly'
import type { ProcessUnitFacts } from '@/modules/run-observability/domain/process/model'
import { unitNumbers } from '@/modules/run-observability/domain/process/unitSummary'
import {
  flattenUnit,
  type FlattenInput,
} from '@/modules/run-observability/domain/projection/flatten'
import type { ProjectedUnit } from '@/modules/run-observability/domain/projection/rows'
import type {
  ProjectionMarkReason,
  ProjectionUnitKind,
} from '@/modules/run-observability/domain/projection/vocabulary'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'

export const SECOND = 1_000
export const MINUTE = 60 * SECOND
export const HOUR_MS = 60 * MINUTE
export const DAY_MS = 24 * HOUR_MS
/** Monday 2026-11-02 00:00 UTC: far from 0, so a missing time never passes for a real one. */
export const T0 = Date.UTC(2026, 10, 2)

/** A clock a test moves by hand. */
export function handClock(start: number = T0) {
  let now = start
  return {
    now: () => now,
    set(at: number) {
      now = at
    },
    advance(ms: number) {
      now += ms
      return now
    },
  }
}

export const mark = (
  unitId: string,
  reason: ProjectionMarkReason,
  unitKind: ProjectionUnitKind = 'task',
): UnitMark => ({ unitId, unitKind, reason })

/** The rows `flattenUnit` makes of the facts (a task unit unless the unit has no task). */
export function projectedOf(
  facts: ProcessUnitFacts,
  over: Partial<Omit<FlattenInput, 'facts' | 'numbers'>> = {},
  now: number = T0,
): ProjectedUnit {
  return flattenUnit({
    unitKind: facts.unit.taskId === null ? 'case' : 'task',
    facts,
    numbers: unitNumbers(facts, now),
    terminalAt: facts.unit.endedAt,
    viewers: [],
    workgroupMode: null,
    typeJson: null,
    hostTaskIds: [],
    callPlaces: [],
    followups: [],
    alerts: [],
    kindFacts: [],
    definitions: [],
    now,
    ...over,
  })
}

/** What the store writes for one projected unit. */
export function projectedOutcome(
  claimed: ClaimedUnit,
  projected: ProjectedUnit,
  over: {
    readonly snapshotAt?: number
    readonly final?: boolean
    readonly keep?: readonly string[]
    readonly fingerprint?: string
  } = {},
): ProjectionOutcome {
  return {
    kind: 'projected',
    claimed,
    projected,
    snapshotAt: over.snapshotAt ?? T0,
    final: over.final ?? false,
    fingerprint: over.fingerprint ?? 'fingerprint',
    keepSourceTasks: new Set(over.keep ?? []),
  }
}

// --- the tables, read back --------------------------------------------------------------------

const plain = (row: object): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(row).map(([key, value]) => [
      key,
      typeof value === 'bigint' ? Number(value) : value,
    ]),
  )

/** One row of `observation_units`, numbers as numbers; null when there is none. */
export interface UnitState {
  readonly unitId: string
  readonly rowState: string
  readonly unitKind: string
  readonly type: string | null
  readonly capability: string | null
  readonly subjectId: string | null
  readonly status: string | null
  readonly ownerUserId: string | null
  readonly startedAt: number | null
  readonly terminalAt: number | null
  readonly calls: number
  readonly tokInput: number
  readonly costNano: number
  readonly runs: number
  readonly dirtySeq: number
  readonly projectedSeq: number
  readonly dirtyFirstAt: number | null
  readonly dirtyReason: string | null
  readonly claimedBy: string | null
  readonly claimedUntil: number | null
  readonly lastProjectedAt: number | null
  readonly fingerprint: string | null
  readonly finalAt: number | null
  readonly archivedAt: number | null
  readonly hasArchivedHosts: boolean
  readonly deletedAt: number | null
  readonly failures: number
  readonly failureState: string | null
  readonly failedAt: number | null
}

export async function unitState(db: PersistenceDb, unitId: string): Promise<UnitState | null> {
  const u = tablesOf(db).observationUnits
  const [row] = await db.select().from(u).where(eq(u.unitId, unitId))
  if (row === undefined) return null
  const value = plain(row)
  return { ...value, hasArchivedHosts: Boolean(value.hasArchivedHosts) } as unknown as UnitState
}

/** The unit's row, which must exist. */
export async function unitOfDb(db: PersistenceDb, unitId: string): Promise<UnitState> {
  const state = await unitState(db, unitId)
  if (state === null) throw new Error(`no observation_units row for ${unitId}`)
  return state
}

export const waiting = (state: UnitState): boolean => state.dirtySeq > state.projectedSeq

/** One row of `observation_unit_facts`, numbers as numbers, every column present. */
export type FactState = Readonly<Record<string, unknown>> & {
  readonly unitId: string
  readonly kind: string
  readonly rowKey: string
  readonly kVariant: string
}

export async function factsOfDb(db: PersistenceDb, unitId: string): Promise<FactState[]> {
  const f = tablesOf(db).observationUnitFacts
  const rows = await db.select().from(f).where(eq(f.unitId, unitId))
  return rows
    .map((row) => plain(row) as FactState)
    .sort(
      (a, b) =>
        compare(a.kind, b.kind) || compare(a.rowKey, b.rowKey) || compare(a.kVariant, b.kVariant),
    )
}

/** `kind/rowKey` (with `@variant` for a row of one view) of every fact row of the unit, sorted. */
export async function factKeysOfDb(db: PersistenceDb, unitId: string): Promise<string[]> {
  return (await factsOfDb(db, unitId))
    .map((row) => `${row.kind}/${row.rowKey}${row.kVariant === '' ? '' : `@${row.kVariant}`}`)
    .sort()
}

export async function viewersOfDb(db: PersistenceDb, unitId: string): Promise<string[]> {
  const v = tablesOf(db).observationUnitViewers
  const rows = await db.select().from(v).where(eq(v.unitId, unitId))
  return rows.map((row) => `${row.userId}:${row.role}`).sort()
}

export async function definitionsOfDb(db: PersistenceDb): Promise<string[]> {
  const d = tablesOf(db).observationDefinitions
  const rows = await db.select().from(d)
  return rows.map((row) => `${row.subjectKind}:${row.subjectId}@${String(row.revision)}`).sort()
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

// --- rows seeded directly -------------------------------------------------------------------------

export interface UnitSeed {
  readonly unitId: string
  readonly rowState?: 'placeholder' | 'projected' | 'non-unit' | 'tombstone'
  readonly unitKind?: ProjectionUnitKind
  readonly type?: 'workflow' | 'workgroup' | 'agent' | 'digital-employee' | null
  readonly subjectId?: string | null
  readonly subjectRevision?: number | null
  readonly capability?: string | null
  readonly status?: 'succeeded' | 'failed' | 'canceled' | 'interrupted' | 'active' | null
  readonly ownerUserId?: string | null
  readonly startedAt?: number | null
  readonly endedAt?: number | null
  readonly terminalAt?: number | null
  readonly dirtySeq?: number
  readonly projectedSeq?: number
  readonly dirtyReason?: ProjectionMarkReason | null
  readonly dirtyFirstAt?: number | null
  readonly lastProjectedAt?: number | null
  readonly finalAt?: number | null
  readonly archivedAt?: number | null
  readonly deletedAt?: number | null
  readonly failures?: number
  readonly failureState?: 'failed' | null
  readonly failedAt?: number | null
  readonly typeJson?: string | null
}

/** A row of `observation_units`; a projected, succeeded workflow unit unless said otherwise. */
export async function seedUnitRow(db: PersistenceDb, seed: UnitSeed): Promise<void> {
  const t = tablesOf(db)
  const type = seed.type === undefined ? 'workflow' : seed.type
  const subjectId = seed.subjectId === undefined ? 'wf-1' : seed.subjectId
  await insertOne(db, t.observationUnits, {
    unitId: seed.unitId,
    rowState: seed.rowState ?? 'projected',
    unitKind: seed.unitKind ?? (type === 'digital-employee' ? 'case' : 'task'),
    type,
    subjectId,
    subjectRevision: seed.subjectRevision === undefined ? 1 : seed.subjectRevision,
    capability: seed.capability === undefined ? subjectId : seed.capability,
    status: seed.status === undefined ? 'succeeded' : seed.status,
    ownerUserId: seed.ownerUserId === undefined ? 'alice' : seed.ownerUserId,
    startedAt: seed.startedAt === undefined ? T0 : seed.startedAt,
    endedAt: seed.endedAt === undefined ? null : seed.endedAt,
    terminalAt: seed.terminalAt === undefined ? null : seed.terminalAt,
    dirtySeq: seed.dirtySeq ?? 0,
    projectedSeq: seed.projectedSeq ?? 0,
    dirtyReason: seed.dirtyReason ?? null,
    dirtyFirstAt: seed.dirtyFirstAt ?? null,
    lastProjectedAt: seed.lastProjectedAt === undefined ? null : seed.lastProjectedAt,
    finalAt: seed.finalAt ?? null,
    archivedAt: seed.archivedAt ?? null,
    deletedAt: seed.deletedAt ?? null,
    failures: seed.failures ?? 0,
    failureState: seed.failureState ?? null,
    failedAt: seed.failedAt ?? null,
    typeJson: seed.typeJson ?? null,
    updatedAt: T0,
  })
}

export interface FactSeed {
  readonly unitId: string
  readonly kind: string
  readonly rowKey: string
  readonly kVariant?: string
  readonly kRef?: string | null
  readonly kStatus?: string | null
  readonly kSourceTask?: string | null
  readonly kStage?: string | null
  readonly nCalls?: number | null
  readonly startedAt?: number
  readonly type?: 'workflow' | 'workgroup' | 'agent' | 'digital-employee'
  readonly capability?: string
}

/** A row of `observation_unit_facts`; of a workflow unit of `wf-1` unless said otherwise. */
export async function seedFactRow(db: PersistenceDb, seed: FactSeed): Promise<void> {
  const t = tablesOf(db)
  await insertOne(db, t.observationUnitFacts, {
    unitId: seed.unitId,
    kind: seed.kind as never,
    rowKey: seed.rowKey,
    seq: 0,
    startedAt: seed.startedAt ?? T0,
    type: seed.type ?? 'workflow',
    capability: seed.capability ?? 'wf-1',
    unitStatus: 'succeeded',
    kVariant: seed.kVariant ?? '',
    kRef: seed.kRef ?? null,
    kStatus: seed.kStatus ?? null,
    kSourceTask: seed.kSourceTask ?? null,
    kStage: seed.kStage ?? null,
    nCalls: seed.nCalls ?? null,
  })
}

export async function seedViewerRow(
  db: PersistenceDb,
  row: {
    readonly unitId: string
    readonly userId: string
    readonly role?: 'owner' | 'collaborator' | 'observer' | 'member'
  },
): Promise<void> {
  await insertOne(db, tablesOf(db).observationUnitViewers, {
    unitId: row.unitId,
    userId: row.userId,
    role: row.role ?? 'owner',
  })
}

export async function seedDefinitionRow(
  db: PersistenceDb,
  row: {
    readonly subjectKind?: 'workflow' | 'employee-type'
    readonly subjectId: string
    readonly revision: number
    readonly updatedAt: number
  },
): Promise<void> {
  await insertOne(db, tablesOf(db).observationDefinitions, {
    subjectKind: row.subjectKind ?? 'workflow',
    subjectId: row.subjectId,
    revision: row.revision,
    catalogJson: JSON.stringify({ definition: { id: row.subjectId } }),
    updatedAt: row.updatedAt,
  })
}

// --- assemblers that hand over what a test set ------------------------------------------------------

/** What a test sets for one unit: its facts and anything else of the assembly; or a failure. */
export type AssemblyPlan =
  | (Partial<Omit<UnitAssembly, 'unitId' | 'unitKind' | 'facts'>> & {
      readonly facts: ProcessUnitFacts
    })
  | Error

/**
 * Assemblers over `plans` (by task or case id). A batch that holds a failing unit fails as a whole,
 * as one broken unit breaks the real loaders' batch; `batches` lists the ids of every call.
 */
export function plannedAssemblers() {
  const plans = new Map<string, AssemblyPlan>()
  const batches: string[][] = []
  const build = (
    unitId: string,
    unitKind: 'task' | 'case',
    terminalAt: number | null,
  ): UnitAssembly => {
    const plan = plans.get(unitId)
    if (plan === undefined) throw new Error(`no facts planned for ${unitId}`)
    if (plan instanceof Error) throw plan
    return {
      unitId,
      unitKind,
      terminalAt,
      workgroupMode: null,
      typeJson: null,
      hostTaskIds: [],
      hostPlaces: new Map(),
      followups: [],
      kindFacts: [],
      definitions: [],
      ...plan,
    }
  }
  const tasks: TaskKindAssembler = {
    async assemble(_sources, rows) {
      batches.push(rows.map((row) => row.taskId))
      return rows.map((row) => build(row.taskId, 'task', terminalAtOf(row)))
    },
  }
  const cases: CaseKindAssembler = {
    async assemble(_sources, rows) {
      batches.push(rows.map((row) => row.caseId))
      return rows.map((row) => build(row.caseId, 'case', row.terminalAt))
    },
  }
  return { assemblers: { workflow: tasks, workgroup: tasks, employee: cases }, plans, batches }
}

// --- a store that records its calls ----------------------------------------------------------------

export interface StoreCall {
  readonly method: keyof ProjectionStore
  readonly args: readonly unknown[]
  /** Set once the call has returned (or thrown). */
  settled: boolean
}

/**
 * The store with every call recorded; `failNext(method)` makes the next call of a method throw
 * (once), `replace(method, fn)` answers a method another way.
 */
export function recordingStore(store: ProjectionStore) {
  const calls: StoreCall[] = []
  const failures = new Map<keyof ProjectionStore, Error>()
  const replaced = new Map<keyof ProjectionStore, (...args: unknown[]) => Promise<unknown>>()
  const wrapped = {} as Record<keyof ProjectionStore, (...args: unknown[]) => Promise<unknown>>
  for (const name of Object.keys(store) as (keyof ProjectionStore)[]) {
    const original = store[name] as unknown as (...args: unknown[]) => Promise<unknown>
    wrapped[name] = async (...args: unknown[]) => {
      const call: StoreCall = { method: name, args, settled: false }
      calls.push(call)
      try {
        const failure = failures.get(name)
        if (failure !== undefined) {
          failures.delete(name)
          throw failure
        }
        return await (replaced.get(name) ?? original)(...args)
      } finally {
        call.settled = true
      }
    }
  }
  return {
    store: wrapped as unknown as ProjectionStore,
    calls,
    count: (method: keyof ProjectionStore) => calls.filter((call) => call.method === method).length,
    settled: (method: keyof ProjectionStore) =>
      calls.filter((call) => call.method === method && call.settled).length,
    failNext(method: keyof ProjectionStore, error: Error = new Error(`${method} failed`)) {
      failures.set(method, error)
    },
    replace(method: keyof ProjectionStore, fn: (...args: unknown[]) => Promise<unknown>) {
      replaced.set(method, fn)
    },
  }
}

/** A promise the test resolves. */
export function deferred<T = void>() {
  let resolve: (value: T) => void = () => {}
  let reject: (error: unknown) => void = () => {}
  const promise = new Promise<T>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

/** Let every pending timer and microtask of this turn run. */
export const macrotask = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
