// RFC-371 v2 §3/§5 — provider-neutral persistence of runtime calls. Every
// statistic is an indexed window scan + GROUP BY over these two tables; there
// is no projection, cache or trigger.
//
// RFC-630 §6 adds the call and model slices the observation engine assembles
// units from, the agent / model / task-less filters, time buckets of any width,
// and `callsOf` for every call table. Each statement is bounded by a chunk of
// at most 500 task ids (index `(task_id, started_at)`), by a time range (index
// `(started_at)`) or by at most 500 call ids (primary key). Grouped expressions
// inline their integer constants, so PostgreSQL sees the same text in SELECT
// and GROUP BY.

import { tablesOf, type PersistenceTables } from '@/platform/persistence/sessionTables'
import { first } from '@/platform/persistence/queryHelpers'
import {
  and,
  asc,
  count,
  desc,
  eq,
  exists,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  notExists,
  or,
  sql,
  type AnyColumn,
  type SQL,
} from 'drizzle-orm'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { databaseSessionFor, engineOf } from '@/platform/persistence/databaseTransaction'
import type {
  CallAggregate,
  CallBucketOptions,
  CallFilter,
  CallGroup,
  CallList,
  CallListFilter,
  CallModelKey,
  CallIndexRow,
  CallModelRow,
  CallRow,
  CallSlice,
  CallSliceOptions,
  CallStore,
  GroupedModelAggregate,
  ModelSlice,
  SystemCallSlice,
} from '../application/ports/callStore'

const DAY_MS = 86_400_000
/** At most this many ids are bound in one statement. */
const ID_BATCH = 500

const total = (column: SQL | AnyColumn) => sql<number>`coalesce(sum(${column}), 0)`.mapWith(Number)
const tally = (condition: SQL) =>
  sql<number>`coalesce(sum(case when ${condition} then 1 else 0 end), 0)`.mapWith(Number)

// The daemon's SQLite connection is synchronous: long id lists are read in
// batches with a turn of the event loop between statements.
const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve))

function batchesOf<T>(items: readonly T[]): T[][] {
  const batches: T[][] = []
  for (let index = 0; index < items.length; index += ID_BATCH)
    batches.push(items.slice(index, index + ID_BATCH))
  return batches
}

/** One (task, purpose, system kind) of calls without a node run, as one string. */
function withoutRunKey(taskId: string, purpose: string, systemKind: string | null): string {
  return JSON.stringify([taskId, purpose, systemKind])
}

/** Newest first: start time, then id. */
function newestFirst(
  a: { readonly startedAt: number; readonly id: string },
  b: { readonly startedAt: number; readonly id: string },
): number {
  return b.startedAt - a.startedAt || (a.id > b.id ? -1 : a.id < b.id ? 1 : 0)
}

/** `coalesce(agent_id, '~' || agent_name)`: the agent group key. */
function agentKeyOf(db: object) {
  const { observationCalls } = tablesOf(db)
  return sql<string>`coalesce(${observationCalls.agentId}, '~' || ${observationCalls.agentName})`.mapWith(
    String,
  )
}

/** Price-line key; calls recorded before built-in keys existed fall back to theirs. */
function runtimeKeyOf(db: object) {
  const { observationCalls } = tablesOf(db)
  return sql<string>`coalesce(${observationCalls.runtimeId}, 'builtin:' || ${observationCalls.protocol})`.mapWith(
    String,
  )
}

/** Summed per call: end − start of an ended call, 0 while it runs. */
function durationOf(db: object): SQL {
  const { observationCalls } = tablesOf(db)
  return sql`case when ${observationCalls.endedAt} is not null then ${observationCalls.endedAt} - ${observationCalls.startedAt} else 0 end`
}

/** Start of the local bucket a call started in, as epoch milliseconds. */
function bucketStartOf(db: object, options: CallBucketOptions | undefined): SQL {
  if (!options) throw new RangeError('bucket options are required')
  const width = Math.trunc(options.bucketMs)
  const minutes = Math.trunc(options.offsetMinutes)
  if (!Number.isSafeInteger(width) || width <= 0 || !Number.isSafeInteger(minutes))
    throw new RangeError('invalid bucket options')
  const { observationCalls } = tablesOf(db)
  // Validated integers, inlined so both engines see a plain integer expression.
  const offset = sql.raw(`(${minutes * 60_000})`)
  const size = sql.raw(String(width))
  return sql`((${observationCalls.startedAt} + ${offset}) / ${size}) * ${size} - ${offset}`
}

/**
 * The calls that used one model of one runtime. `''` also matches a call
 * without any model row: it is reported under `''` by the model slices.
 */
function usedModel(db: PersistenceDb, key: CallModelKey): SQL | undefined {
  const { observationCalls, observationCallModels } = tablesOf(db)
  const row = exists(
    db
      .select({ one: sql`1` })
      .from(observationCallModels)
      .where(
        and(
          eq(observationCallModels.callId, observationCalls.id),
          eq(observationCallModels.model, key.model),
        ),
      ),
  )
  const unattributed =
    key.model === ''
      ? or(
          row,
          notExists(
            db
              .select({ one: sql`1` })
              .from(observationCallModels)
              .where(eq(observationCallModels.callId, observationCalls.id)),
          ),
        )
      : row
  return and(sql`${runtimeKeyOf(db)} = ${key.runtimeKey}`, unattributed)
}

/**
 * Per-model parts over `observation_calls LEFT JOIN observation_call_models`.
 * A call without model rows contributes its own totals under model `''`.
 */
function modelPart(db: object, call: AnyColumn, model: AnyColumn) {
  const { observationCallModels } = tablesOf(db)
  return total(
    sql`case when ${observationCallModels.callId} is null then ${call} else ${model} end`,
  )
}

function modelPartFields(db: object) {
  const { observationCalls, observationCallModels } = tablesOf(db)
  const missing = sql`${observationCallModels.callId} is null`
  const part = (call: AnyColumn, model: AnyColumn) => modelPart(db, call, model)
  const modelTokens = sql`(${observationCallModels.inputTokens} + ${observationCallModels.cacheReadTokens} + ${observationCallModels.cacheWriteTokens} + ${observationCallModels.outputTokens})`
  return {
    model: sql<string>`coalesce(${observationCallModels.model}, '')`.mapWith(String),
    input: part(observationCalls.inputTokens, observationCallModels.inputTokens),
    cacheRead: part(observationCalls.cacheReadTokens, observationCallModels.cacheReadTokens),
    cacheWrite: part(observationCalls.cacheWriteTokens, observationCallModels.cacheWriteTokens),
    output: part(observationCalls.outputTokens, observationCallModels.outputTokens),
    costNano: total(
      sql`case when ${missing} then ${observationCalls.costNano} else coalesce(${observationCallModels.costNano}, 0) end`,
    ),
    unpricedCalls: tally(
      sql`(${missing} and ${observationCalls.costState} in ('unpriced', 'partial')) or (${observationCallModels.costState} in ('unpriced', 'partial') and ${modelTokens} > 0)`,
    ),
  }
}

// Built per query: schema columns are provider projections and must not be captured at load time.
function usageFields(db: object) {
  const { observationCalls } = tablesOf(db)
  return {
    calls: count(),
    // RFC-630: the same expression the call slices count their ended calls with.
    endedCalls: tally(sql`${observationCalls.endedAt} is not null`),
    incompleteCalls: tally(sql`${observationCalls.usageState} <> 'complete'`),
    failedCalls: tally(sql`${observationCalls.status} in ('failed', 'interrupted')`),
    input: total(observationCalls.inputTokens),
    cacheRead: total(observationCalls.cacheReadTokens),
    cacheWrite: total(observationCalls.cacheWriteTokens),
    output: total(observationCalls.outputTokens),
    reasoning: total(observationCalls.reasoningTokens),
    costNano: total(observationCalls.costNano),
    unpricedCalls: tally(sql`${observationCalls.costState} in ('unpriced', 'partial')`),
  }
}

/** Scope, window, purpose, system kind and agent; the model condition is the caller's. */
function where(db: object, filter: CallFilter): SQL | undefined {
  const { observationCalls } = tablesOf(db)
  const scope =
    filter.scope.kind === 'all'
      ? undefined
      : filter.scope.kind === 'tasks'
        ? inArray(observationCalls.taskId, [...filter.scope.taskIds])
        : filter.scope.kind === 'detached'
          ? isNull(observationCalls.taskId)
          : and(
              isNull(observationCalls.taskId),
              eq(observationCalls.ownerUserId, filter.scope.userId),
            )
  return and(
    filter.from === undefined ? undefined : gte(observationCalls.startedAt, filter.from),
    filter.to === undefined ? undefined : lt(observationCalls.startedAt, filter.to),
    scope,
    filter.purpose ? eq(observationCalls.purpose, filter.purpose) : undefined,
    filter.systemKind ? eq(observationCalls.systemKind, filter.systemKind) : undefined,
    filter.agentKey === undefined ? undefined : sql`${agentKeyOf(db)} = ${filter.agentKey}`,
  )
}

function groupKey(
  db: object,
  group: CallGroup,
  options: number | CallBucketOptions | undefined,
): SQL | null {
  const { observationCalls } = tablesOf(db)
  switch (group) {
    case 'none':
      return null
    case 'purpose':
      return sql`${observationCalls.purpose}`
    case 'day': {
      const minutes = typeof options === 'number' ? options : (options?.offsetMinutes ?? 0)
      // A validated integer offset, inlined so both engines see a plain integer expression.
      const offset = sql.raw(String(Math.trunc(minutes) * 60_000))
      return sql`cast((${observationCalls.startedAt} + ${offset}) / ${sql.raw(String(DAY_MS))} as integer)`
    }
    case 'bucket':
      return bucketStartOf(db, typeof options === 'number' ? undefined : options)
    case 'task':
      return sql`${observationCalls.taskId}`
    case 'agent':
      return sql`${agentKeyOf(db)}`
    case 'kind':
      return sql`${observationCalls.systemKind}`
  }
}

type RawCall = PersistenceTables['observationCalls']['$inferSelect']
function callRow(row: RawCall): CallRow {
  return {
    id: row.id,
    purpose: row.purpose,
    taskId: row.taskId,
    nodeRunId: row.nodeRunId,
    systemKind: row.systemKind,
    systemLabel: row.systemLabel,
    ownerUserId: row.ownerUserId,
    agentId: row.agentId,
    agentName: row.agentName,
    runtimeId: row.runtimeId,
    runtimeName: row.runtimeName,
    protocol: row.protocol,
    startedAt: Number(row.startedAt),
    endedAt: row.endedAt === null ? null : Number(row.endedAt),
    status: row.status,
    usageState: row.usageState,
    input: Number(row.inputTokens),
    cacheRead: Number(row.cacheReadTokens),
    cacheWrite: Number(row.cacheWriteTokens),
    output: Number(row.outputTokens),
    reasoning: Number(row.reasoningTokens),
    costNano: Number(row.costNano),
    costState: row.costState,
  }
}
function modelRow(row: PersistenceTables['observationCallModels']['$inferSelect']): CallModelRow {
  return {
    callId: row.callId,
    model: row.model,
    input: Number(row.inputTokens),
    cacheRead: Number(row.cacheReadTokens),
    cacheWrite: Number(row.cacheWriteTokens),
    output: Number(row.outputTokens),
    reasoning: Number(row.reasoningTokens),
    costNano: row.costNano === null ? null : Number(row.costNano),
    costState: row.costState,
  }
}

export function createCallPersistence(db: PersistenceDb): CallStore {
  const runtimeKey = () => runtimeKeyOf(db)

  async function modelsOf(ids: readonly string[]): Promise<CallModelRow[]> {
    const rows: CallModelRow[] = []
    for (const [index, chunk] of batchesOf(ids).entries()) {
      if (index > 0) await yieldToEventLoop()
      const { observationCallModels } = tablesOf(db)
      const found = await db
        .select()
        .from(observationCallModels)
        .where(inArray(observationCallModels.callId, [...chunk]))
        .orderBy(asc(observationCallModels.callId), asc(observationCallModels.model))
      rows.push(...found.map(modelRow))
    }
    return rows
  }

  /** Full rows of the calls, in the order of `ids`. */
  async function rowsOf(ids: readonly string[]): Promise<CallRow[]> {
    const byId = new Map<string, CallRow>()
    for (const [index, chunk] of batchesOf(ids).entries()) {
      if (index > 0) await yieldToEventLoop()
      const { observationCalls } = tablesOf(db)
      const found = await db
        .select()
        .from(observationCalls)
        .where(inArray(observationCalls.id, [...chunk]))
      for (const row of found) byId.set(row.id, callRow(row))
    }
    return ids.flatMap((id) => {
      const row = byId.get(id)
      return row ? [row] : []
    })
  }

  /**
   * The matching calls of `callsOf` as (id, start), newest first. Without id
   * lists every statement carries the whole condition and keeps its newest
   * `cap + 1`; with id lists (node runs, calls, groups of calls without a node
   * run) the scope's calls are read lightly and the "any" condition is evaluated
   * here, because node runs have no index of their own. The lists are matched in
   * memory, so they add no bound parameter to the chunked statements.
   */
  async function matchingCalls(
    filter: CallListFilter,
    cap: number,
  ): Promise<{ readonly id: string; readonly startedAt: number }[]> {
    const { observationCalls } = tablesOf(db)
    const scope = filter.scope
    const scopes: SQL[] =
      scope.kind === 'tasks'
        ? batchesOf([...new Set(scope.taskIds)]).map((chunk) =>
            inArray(observationCalls.taskId, chunk),
          )
        : [
            and(
              isNull(observationCalls.taskId),
              scope.kind === 'owner' ? eq(observationCalls.ownerUserId, scope.userId) : undefined,
              gte(observationCalls.startedAt, scope.from),
              lt(observationCalls.startedAt, scope.to),
            )!,
          ]
    const common = and(
      filter.agentKey === undefined ? undefined : sql`${agentKeyOf(db)} = ${filter.agentKey}`,
      filter.model ? usedModel(db, filter.model) : undefined,
    )
    const any = filter.any
    const nodeRunIds = new Set(any?.nodeRunIds ?? [])
    const callIds = new Set(any?.callIds ?? [])
    const withoutRun = new Set(
      (any?.withoutRun ?? []).map((group) =>
        withoutRunKey(group.taskId, group.purpose, group.systemKind),
      ),
    )
    const flags = any
      ? or(
          any.system ? eq(observationCalls.purpose, 'system') : undefined,
          any.systemKind === undefined
            ? undefined
            : eq(observationCalls.systemKind, any.systemKind),
        )
      : undefined
    // A present "any" without a single condition matches nothing.
    if (any && !nodeRunIds.size && !callIds.size && !withoutRun.size && !flags) return []

    const found: { id: string; startedAt: number }[] = []
    for (const [index, part] of scopes.entries()) {
      if (index > 0) await yieldToEventLoop()
      if (!nodeRunIds.size && !callIds.size && !withoutRun.size) {
        const rows = await db
          .select({ id: observationCalls.id, startedAt: observationCalls.startedAt })
          .from(observationCalls)
          .where(and(part, common, flags))
          .orderBy(desc(observationCalls.startedAt), desc(observationCalls.id))
          .limit(cap + 1)
        for (const row of rows) found.push({ id: row.id, startedAt: Number(row.startedAt) })
        continue
      }
      // A listed call id, or a call without a node run of a listed group, may be any call: only
      // node-run lists narrow the read.
      const narrowed =
        callIds.size || withoutRun.size
          ? undefined
          : or(isNotNull(observationCalls.nodeRunId), flags)
      const rows = await db
        .select({
          id: observationCalls.id,
          startedAt: observationCalls.startedAt,
          taskId: observationCalls.taskId,
          nodeRunId: observationCalls.nodeRunId,
          purpose: observationCalls.purpose,
          systemKind: observationCalls.systemKind,
        })
        .from(observationCalls)
        .where(and(part, common, narrowed))
      for (const row of rows)
        if (
          (row.nodeRunId !== null && nodeRunIds.has(row.nodeRunId)) ||
          callIds.has(row.id) ||
          (row.nodeRunId === null &&
            row.taskId !== null &&
            withoutRun.has(withoutRunKey(row.taskId, row.purpose, row.systemKind))) ||
          (any?.system === true && row.purpose === 'system') ||
          (any?.systemKind !== undefined && row.systemKind === any.systemKind)
        )
          found.push({ id: row.id, startedAt: Number(row.startedAt) })
    }
    return found.sort(newestFirst)
  }

  return {
    async insert(call, at) {
      const { observationCalls } = tablesOf(db)
      const accepted = await db
        .insert(observationCalls)
        .values({
          ...call,
          status: 'running',
          endedAt: null,
          usageState: 'pending',
          costState: 'none',
          updatedAt: at,
        })
        .onConflictDoUpdate({
          target: observationCalls.id,
          set: { status: 'running', endedAt: null, updatedAt: at },
          where: and(
            eq(observationCalls.purpose, call.purpose),
            call.taskId === null
              ? isNull(observationCalls.taskId)
              : eq(observationCalls.taskId, call.taskId),
            call.nodeRunId === null
              ? isNull(observationCalls.nodeRunId)
              : eq(observationCalls.nodeRunId, call.nodeRunId),
            eq(observationCalls.protocol, call.protocol),
            eq(observationCalls.agentName, call.agentName),
            call.ownerUserId === null
              ? isNull(observationCalls.ownerUserId)
              : eq(observationCalls.ownerUserId, call.ownerUserId),
            call.agentId === null
              ? isNull(observationCalls.agentId)
              : eq(observationCalls.agentId, call.agentId),
            call.runtimeId === null
              ? isNull(observationCalls.runtimeId)
              : eq(observationCalls.runtimeId, call.runtimeId),
            call.systemKind === null
              ? isNull(observationCalls.systemKind)
              : eq(observationCalls.systemKind, call.systemKind),
          ),
        })
        .returning({ id: observationCalls.id })
      if (accepted.length !== 1) throw new Error('observation-call-identity-mismatch')
    },

    async pricingContext(callId) {
      const { observationCalls } = tablesOf(db)
      const row = await first(
        db
          .select({ runtimeId: observationCalls.runtimeId, startedAt: observationCalls.startedAt })
          .from(observationCalls)
          .where(eq(observationCalls.id, callId)),
      )
      return row ? { runtimeId: row.runtimeId, startedAt: Number(row.startedAt) } : null
    },

    async writeUsage(callId, write) {
      await databaseSessionFor(db).transaction(async (tx) => {
        const { observationCalls, observationCallModels } = tablesOf(tx)
        const current = await first(
          tx
            .select({ status: observationCalls.status })
            .from(observationCalls)
            .where(eq(observationCalls.id, callId)),
        )
        if (current?.status !== 'running') return
        await tx.delete(observationCallModels).where(eq(observationCallModels.callId, callId))
        if (write.models.length)
          await tx.insert(observationCallModels).values(
            write.models.map((row) => ({
              callId,
              model: row.model,
              inputTokens: row.input,
              cacheReadTokens: row.cacheRead,
              cacheWriteTokens: row.cacheWrite,
              outputTokens: row.output,
              reasoningTokens: row.reasoning,
              priceId: row.priceId,
              costNano: row.costNano,
              costState: row.costState,
            })),
          )
        await tx
          .update(observationCalls)
          .set({
            usageState: write.usageState,
            inputTokens: write.totals.input,
            cacheReadTokens: write.totals.cacheRead,
            cacheWriteTokens: write.totals.cacheWrite,
            outputTokens: write.totals.output,
            reasoningTokens: write.totals.reasoning,
            costNano: write.costNano,
            costState: write.costState,
            updatedAt: write.updatedAt,
            ...(write.end ? { status: write.end.status, endedAt: write.end.endedAt } : {}),
          })
          .where(eq(observationCalls.id, callId))
      })
    },

    async end(callId, end, at) {
      const { observationCalls } = tablesOf(db)
      await db
        .update(observationCalls)
        .set({
          status: end.status,
          endedAt: end.endedAt,
          usageState: sql`case when ${observationCalls.usageState} = 'pending' then 'none' else ${observationCalls.usageState} end`,
          updatedAt: at,
        })
        .where(and(eq(observationCalls.id, callId), eq(observationCalls.status, 'running')))
    },

    async interruptRunning(bootAt, at) {
      const { observationCalls } = tablesOf(db)
      const stale = await db
        .select({ id: observationCalls.id, taskId: observationCalls.taskId })
        .from(observationCalls)
        .where(and(eq(observationCalls.status, 'running'), lt(observationCalls.startedAt, bootAt)))
      if (!stale.length) return { calls: 0, taskIds: [], platform: false }
      for (let i = 0; i < stale.length; i += 500)
        await db
          .update(observationCalls)
          .set({
            status: 'interrupted',
            endedAt: sql`${observationCalls.updatedAt}`,
            usageState: sql`case when ${observationCalls.usageState} = 'pending' then 'none' else ${observationCalls.usageState} end`,
            updatedAt: at,
          })
          .where(
            and(
              inArray(
                observationCalls.id,
                stale.slice(i, i + 500).map((row) => row.id),
              ),
              eq(observationCalls.status, 'running'),
            ),
          )
      return {
        calls: stale.length,
        taskIds: [...new Set(stale.flatMap((row) => (row.taskId === null ? [] : [row.taskId])))],
        platform: stale.some((row) => row.taskId === null),
      }
    },

    async windowTaskIds(from, to, limit) {
      const { observationCalls } = tablesOf(db)
      const rows = await db
        .selectDistinct({ taskId: observationCalls.taskId })
        .from(observationCalls)
        .where(
          and(
            gte(observationCalls.startedAt, from),
            lt(observationCalls.startedAt, to),
            sql`${observationCalls.taskId} is not null`,
          ),
        )
        .limit(limit)
      return rows.flatMap((row) => (row.taskId === null ? [] : [row.taskId]))
    },

    async aggregate(filter, group, options) {
      const key = groupKey(db, group, options)
      const { observationCalls } = tablesOf(db)
      const condition = and(
        where(db, filter),
        filter.model ? usedModel(db, filter.model) : undefined,
      )
      const fields = {
        ...usageFields(db),
        durationMs: total(durationOf(db)),
        tasks: sql<number>`count(distinct ${observationCalls.taskId})`.mapWith(Number),
        agents:
          sql<number>`count(distinct coalesce(${observationCalls.agentId}, '~' || ${observationCalls.agentName}))`.mapWith(
            Number,
          ),
        // Text aggregates carry an explicit decoder too (drizzle keeps NULL as null).
        label:
          group === 'kind'
            ? sql<string | null>`max(${observationCalls.systemLabel})`.mapWith(String)
            : sql<string | null>`max(${observationCalls.agentName})`.mapWith(String),
      }
      if (!key) {
        const row = await first(db.select(fields).from(observationCalls).where(condition))
        return row && row.calls > 0 ? [{ ...row, key: null, label: null }] : []
      }
      const rows = await db
        .select({ ...fields, key: sql<string | number | null>`${key}` })
        .from(observationCalls)
        .where(condition)
        .groupBy(key)
      return rows.map(
        (row): CallAggregate => ({
          ...row,
          key: row.key === null ? null : String(row.key),
          label: group === 'agent' || group === 'kind' ? row.label : null,
        }),
      )
    },

    async aggregateModels(filter, group = 'none', options) {
      const { observationCallModels, observationCalls } = tablesOf(db)
      const runtime = runtimeKey()
      const parts = modelPartFields(db)
      const model = filter.model
      const condition = and(
        where(db, filter),
        model ? sql`${runtime} = ${model.runtimeKey}` : undefined,
        model === undefined
          ? undefined
          : model.model === ''
            ? or(eq(observationCallModels.model, ''), isNull(observationCallModels.callId))
            : eq(observationCallModels.model, model.model),
      )
      const fields = {
        runtimeId: runtime,
        runtimeName: sql<string | null>`max(${observationCalls.runtimeName})`.mapWith(String),
        protocol: sql<string>`max(${observationCalls.protocol})`.mapWith(String),
        ...parts,
        reasoning: modelPart(
          db,
          observationCalls.reasoningTokens,
          observationCallModels.reasoningTokens,
        ),
        calls: sql<number>`count(distinct ${observationCalls.id})`.mapWith(Number),
        // One joined row per call and model ((call, model) is a model row's key): per-model tallies.
        endedCalls: tally(sql`${observationCalls.endedAt} is not null`),
        incompleteCalls: tally(sql`${observationCalls.usageState} <> 'complete'`),
        failedCalls: tally(sql`${observationCalls.status} in ('failed', 'interrupted')`),
        // A call's duration counts under every model it used, as the call itself does.
        durationMs: total(durationOf(db)),
      }
      const key =
        group === 'none'
          ? null
          : group === 'task'
            ? sql`${observationCalls.taskId}`
            : group === 'kind'
              ? sql`${observationCalls.systemKind}`
              : bucketStartOf(db, options)
      if (!key) {
        const rows = await db
          .select(fields)
          .from(observationCalls)
          .leftJoin(observationCallModels, eq(observationCallModels.callId, observationCalls.id))
          .where(condition)
          .groupBy(runtime, parts.model)
        return rows.map(
          (row): GroupedModelAggregate => ({ ...row, protocol: row.protocol ?? '', key: null }),
        )
      }
      const rows = await db
        .select({ ...fields, key: sql<string | number | null>`${key}` })
        .from(observationCalls)
        .leftJoin(observationCallModels, eq(observationCallModels.callId, observationCalls.id))
        .where(condition)
        .groupBy(runtime, parts.model, key)
      return rows.map(
        (row): GroupedModelAggregate => ({
          ...row,
          protocol: row.protocol ?? '',
          key: row.key === null ? null : String(row.key),
        }),
      )
    },

    async runtimeModels() {
      const runtime = runtimeKey()
      const { observationCallModels, observationCalls } = tablesOf(db)
      const rows = await db
        .select({
          runtimeId: runtime,
          model: observationCallModels.model,
          calls: sql<number>`count(distinct ${observationCalls.id})`.mapWith(Number),
        })
        .from(observationCallModels)
        .innerJoin(observationCalls, eq(observationCalls.id, observationCallModels.callId))
        .where(sql`${observationCallModels.model} <> ''`)
        .groupBy(runtime, observationCallModels.model)
      return rows.map((row) => ({ runtimeId: row.runtimeId, model: row.model, calls: row.calls }))
    },

    async callSlices(taskIds, options) {
      const ids = boundedIds(taskIds)
      if (!ids.length) return []
      const { observationCalls } = tablesOf(db)
      const agent = agentKeyOf(db)
      const runtime = runtimeKey()
      const engine = engineOf(db)
      const rows = await db
        .select({
          taskId: observationCalls.taskId,
          nodeRunId: observationCalls.nodeRunId,
          purpose: observationCalls.purpose,
          systemKind: observationCalls.systemKind,
          agentKey: agent,
          agentName: sql<string>`max(${observationCalls.agentName})`.mapWith(String),
          runtimeKey: runtime,
          calls: count(),
          endedCalls: tally(sql`${observationCalls.endedAt} is not null`),
          failedCalls: tally(sql`${observationCalls.status} in ('failed', 'interrupted')`),
          incompleteCalls: tally(sql`${observationCalls.usageState} <> 'complete'`),
          unpricedCalls: tally(sql`${observationCalls.costState} in ('unpriced', 'partial')`),
          durationMs: total(durationOf(db)),
          input: total(observationCalls.inputTokens),
          cacheRead: total(observationCalls.cacheReadTokens),
          cacheWrite: total(observationCalls.cacheWriteTokens),
          output: total(observationCalls.outputTokens),
          costNano: total(observationCalls.costNano),
        })
        .from(observationCalls)
        .where(and(inArray(observationCalls.taskId, ids), endedBy(db, options)))
        .groupBy(
          observationCalls.taskId,
          observationCalls.nodeRunId,
          observationCalls.purpose,
          observationCalls.systemKind,
          agent,
          runtime,
        )
        .orderBy(
          engine.ascNullsFirst(observationCalls.taskId),
          engine.ascNullsFirst(observationCalls.nodeRunId),
          asc(observationCalls.purpose),
          engine.ascNullsFirst(observationCalls.systemKind),
          asc(agent),
          asc(runtime),
        )
      return rows.flatMap((row): CallSlice[] =>
        row.taskId === null ? [] : [{ ...row, taskId: row.taskId, calls: Number(row.calls) }],
      )
    },

    async modelSlices(taskIds, options) {
      const ids = boundedIds(taskIds)
      if (!ids.length) return []
      const { observationCalls, observationCallModels } = tablesOf(db)
      const engine = engineOf(db)
      const agent = agentKeyOf(db)
      const runtime = runtimeKey()
      // Calls without any model row are kept (left join) under model ''.
      const parts = modelPartFields(db)
      const rows = await db
        .select({
          taskId: observationCalls.taskId,
          nodeRunId: observationCalls.nodeRunId,
          purpose: observationCalls.purpose,
          systemKind: observationCalls.systemKind,
          agentKey: agent,
          runtimeKey: runtime,
          runtimeName: sql<string | null>`max(${observationCalls.runtimeName})`.mapWith(String),
          protocol: sql<string>`max(${observationCalls.protocol})`.mapWith(String),
          ...parts,
          // (call, model) is the primary key of a model row: one joined row per call here.
          calls: count(),
          endedCalls: tally(sql`${observationCalls.endedAt} is not null`),
          failedCalls: tally(sql`${observationCalls.status} in ('failed', 'interrupted')`),
          durationMs: total(durationOf(db)),
        })
        .from(observationCalls)
        .leftJoin(observationCallModels, eq(observationCallModels.callId, observationCalls.id))
        .where(and(inArray(observationCalls.taskId, ids), endedBy(db, options)))
        .groupBy(
          observationCalls.taskId,
          observationCalls.nodeRunId,
          observationCalls.purpose,
          observationCalls.systemKind,
          agent,
          runtime,
          parts.model,
        )
        .orderBy(
          engine.ascNullsFirst(observationCalls.taskId),
          engine.ascNullsFirst(observationCalls.nodeRunId),
          asc(observationCalls.purpose),
          engine.ascNullsFirst(observationCalls.systemKind),
          asc(agent),
          asc(runtime),
          asc(parts.model),
        )
      return rows.flatMap((row): ModelSlice[] =>
        row.taskId === null
          ? []
          : [
              {
                ...row,
                taskId: row.taskId,
                protocol: row.protocol ?? '',
                calls: Number(row.calls),
              },
            ],
      )
    },

    async callsOf(filter, page): Promise<CallList> {
      const cap = Math.max(0, Math.trunc(page.cap))
      const offset = Math.max(0, Math.trunc(page.offset))
      const limit = Math.max(0, Math.trunc(page.limit))
      const matched = await matchingCalls(filter, cap)
      const kept = matched.slice(0, cap)
      const ordered = filter.order === 'asc' ? [...kept].reverse() : kept
      const ids = ordered.slice(offset, offset + limit).map((row) => row.id)
      if (!ids.length)
        return { calls: [], models: [], total: kept.length, truncated: matched.length > cap }
      await yieldToEventLoop()
      const calls = await rowsOf(ids)
      await yieldToEventLoop()
      return {
        calls,
        models: await modelsOf(ids),
        total: kept.length,
        truncated: matched.length > cap,
      }
    },

    async systemCalls(taskIds, systemKind, options) {
      const ids = boundedIds(taskIds)
      if (!ids.length) return []
      const { observationCalls } = tablesOf(db)
      const rows = await db
        .select({
          id: observationCalls.id,
          taskId: observationCalls.taskId,
          startedAt: observationCalls.startedAt,
          endedAt: observationCalls.endedAt,
          input: observationCalls.inputTokens,
          cacheRead: observationCalls.cacheReadTokens,
          cacheWrite: observationCalls.cacheWriteTokens,
          output: observationCalls.outputTokens,
          costNano: observationCalls.costNano,
        })
        .from(observationCalls)
        .where(
          and(
            inArray(observationCalls.taskId, ids),
            eq(observationCalls.purpose, 'system'),
            eq(observationCalls.systemKind, systemKind),
            endedBy(db, options),
          ),
        )
        .orderBy(asc(observationCalls.startedAt), asc(observationCalls.id))
      return rows.flatMap((row): SystemCallSlice[] =>
        row.taskId === null
          ? []
          : [
              {
                id: row.id,
                taskId: row.taskId,
                startedAt: Number(row.startedAt),
                endedAt: row.endedAt === null ? null : Number(row.endedAt),
                tokens:
                  Number(row.input) +
                  Number(row.cacheRead) +
                  Number(row.cacheWrite) +
                  Number(row.output),
                costNano: Number(row.costNano),
              },
            ],
      )
    },

    async callIndex(taskIds) {
      const ids = boundedIds(taskIds)
      if (!ids.length) return []
      const { observationCalls } = tablesOf(db)
      const rows = await db
        .select({
          id: observationCalls.id,
          taskId: observationCalls.taskId,
          nodeRunId: observationCalls.nodeRunId,
          purpose: observationCalls.purpose,
          systemKind: observationCalls.systemKind,
          startedAt: observationCalls.startedAt,
          endedAt: observationCalls.endedAt,
        })
        .from(observationCalls)
        .where(inArray(observationCalls.taskId, ids))
        .orderBy(asc(observationCalls.startedAt), asc(observationCalls.id))
      return rows.flatMap((row): CallIndexRow[] =>
        row.taskId === null
          ? []
          : [
              {
                id: row.id,
                taskId: row.taskId,
                nodeRunId: row.nodeRunId,
                purpose: row.purpose,
                systemKind: row.systemKind,
                startedAt: Number(row.startedAt),
                endedAt: row.endedAt === null ? null : Number(row.endedAt),
              },
            ],
      )
    },

    async usageSince() {
      const { observationCalls } = tablesOf(db)
      const row = await first(
        db
          .select({ startedAt: observationCalls.startedAt })
          .from(observationCalls)
          .orderBy(asc(observationCalls.startedAt))
          .limit(1),
      )
      return row ? Number(row.startedAt) : null
    },
  }
}

/**
 * RFC-633 §8.1: only the calls that had ended by `endedAtOrBefore` (the projection's snapshot);
 * no condition without it.
 */
function endedBy(db: object, options: CallSliceOptions | undefined): SQL | undefined {
  if (options?.endedAtOrBefore === undefined) return undefined
  const { observationCalls } = tablesOf(db)
  return and(
    isNotNull(observationCalls.endedAt),
    sql`${observationCalls.endedAt} <= ${options.endedAtOrBefore}`,
  )
}

/** Facts ports take at most 500 ids per call; callers chunk. */
function boundedIds(ids: readonly string[]): string[] {
  if (ids.length > 500) throw new RangeError('task id batch exceeds 500')
  return [...new Set(ids)]
}
