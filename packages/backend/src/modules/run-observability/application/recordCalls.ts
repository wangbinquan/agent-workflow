// RFC-371 v2 §4 — the write side: accept before spawn, replace usage in place,
// end once. Writes for one call are serialized here so a late progress update
// can never overwrite the final snapshot.
//
// RFC-633 §2.3 / §8.10: after each write the statistics hear of it — a call accepted or ended
// marks its unit to be projected again (`live`), a usage update only moves the versions of the
// scopes holding it (`usage`): running calls are read live by every page.

import { observationBuiltinRuntimeId } from '@agent-workflow/shared'
import {
  NO_PROCESS_FACT_CHANGES,
  type ProcessFactChangeSink,
} from '@/platform/contracts/processFactChanges'
import type { CallObservations, CallObservationLifecycle } from './callObservations'
import type { CallStore, PricedModelUsage } from './ports/callStore'
import type { PriceStore } from './ports/priceStore'
import {
  finalUsageOf,
  normalizeObservedUsage,
  sumBuckets,
  totalTokens,
  usageStateOf,
  type ObservedUsage,
} from '../domain/usage'
import { callCostState, modelCost, selectPrice } from '../domain/pricing'

export function createCallRecorder(deps: {
  readonly store: CallStore
  /** Price lines are read per write: a few indexed rows, never cached across saves. */
  readonly prices: Pick<PriceStore, 'line'>
  readonly clock?: () => number
  /** RFC-633: where the statistics hear of the writes. */
  readonly changes?: ProcessFactChangeSink
}): CallObservations & CallObservationLifecycle {
  const clock = deps.clock ?? Date.now
  const changes = deps.changes ?? NO_PROCESS_FACT_CHANGES
  const queues = new Map<string, Promise<void>>()
  /** The task of each call this recorder accepted and has not seen end (null: a platform call). */
  const taskOf = new Map<string, string | null>()
  const TASKS_KEPT = 10_000

  const announce = (callId: string, urgency: 'live' | 'usage') => {
    if (!taskOf.has(callId)) return
    const taskId = taskOf.get(callId) ?? null
    if (taskId === null) changes.changed({ platform: true, urgency: 'usage' })
    else changes.changed({ taskIds: [taskId], urgency })
  }

  function enqueue(callId: string, operation: () => Promise<void>): Promise<void> {
    // The stored tail never rejects; the caller still sees this write's own outcome.
    const next = (queues.get(callId) ?? Promise.resolve()).then(operation)
    const release = () => {
      if (queues.get(callId) === settled) queues.delete(callId)
    }
    const settled: Promise<void> = next.then(release, release)
    queues.set(callId, settled)
    return next
  }

  async function priced(
    runtimeId: string | null,
    startedAt: number,
    usage: ObservedUsage,
  ): Promise<{
    readonly models: readonly PricedModelUsage[]
    readonly costNano: number
    readonly costState: ReturnType<typeof callCostState>['costState']
  }> {
    const rows = await Promise.all(
      usage.models.map(async (row) => {
        const price =
          runtimeId !== null && row.model !== ''
            ? selectPrice(await deps.prices.line(runtimeId, row.model), startedAt)
            : null
        const cost = modelCost(row, price)
        const state = callCostState([{ tokens: totalTokens(row), cost }]).costState
        return {
          row: { ...row, priceId: price?.id ?? null, costNano: cost.costNano, costState: state },
          cost,
        }
      }),
    )
    const total = callCostState(rows.map(({ row, cost }) => ({ tokens: totalTokens(row), cost })))
    return { models: rows.map(({ row }) => row), ...total }
  }

  async function write(
    callId: string,
    observed: ObservedUsage,
    end?: {
      readonly status: 'done' | 'failed' | 'canceled' | 'interrupted'
      readonly endedAt: number
    },
  ): Promise<void> {
    const context = await deps.store.pricingContext(callId)
    if (!context) return
    const usage = normalizeObservedUsage(observed)
    const { models, costNano, costState } = await priced(
      context.runtimeId,
      context.startedAt,
      usage,
    )
    await deps.store.writeUsage(callId, {
      usageState: usageStateOf(usage, end !== undefined),
      totals: sumBuckets(usage.models),
      costNano,
      costState,
      models,
      updatedAt: clock(),
      ...(end ? { end } : {}),
    })
  }

  return {
    async accept(call) {
      await deps.store.insert(
        {
          id: call.id,
          purpose: call.purpose,
          taskId: call.taskId,
          nodeRunId: call.nodeRunId,
          systemKind: call.systemKind ?? null,
          systemLabel: call.systemLabel ?? null,
          ownerUserId: call.ownerUserId ?? null,
          agentId: call.agentId,
          agentName: call.agentName,
          // Without a registration the call ran on the protocol's built-in
          // default runtime, which keeps a price line of its own.
          runtimeId: call.runtimeId ?? observationBuiltinRuntimeId(call.protocol),
          runtimeName: call.runtimeName,
          protocol: call.protocol,
          startedAt: call.startedAt,
        },
        clock(),
      )
      if (taskOf.size >= TASKS_KEPT) taskOf.delete(taskOf.keys().next().value!)
      taskOf.set(call.id, call.taskId)
      announce(call.id, 'live')
    },
    async usage(callId, usage) {
      await enqueue(callId, () => write(callId, usage))
      announce(callId, 'usage')
    },
    async finish(callId, outcome) {
      const end = { status: outcome.status, endedAt: outcome.endedAt }
      const usage = outcome.usage ? finalUsageOf(outcome.usage, outcome.status) : null
      await enqueue(callId, () =>
        usage ? write(callId, usage, end) : deps.store.end(callId, end, clock()),
      )
      announce(callId, 'live')
      taskOf.delete(callId)
    },
    async repairInterrupted(bootAt) {
      const repaired = await deps.store.interruptRunning(bootAt, clock())
      // The calls ended: their units are projected again (design §2.3, "启动时中断调用后的修复").
      if (repaired.taskIds.length > 0)
        changes.changed({ taskIds: repaired.taskIds, urgency: 'transition' })
      if (repaired.platform) changes.changed({ platform: true, urgency: 'usage' })
      return repaired.calls
    },
  }
}
