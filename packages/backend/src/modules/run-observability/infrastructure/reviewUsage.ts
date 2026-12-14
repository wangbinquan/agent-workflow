import { selectPrice } from '../domain/pricing'
import { and, eq } from 'drizzle-orm'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'

/** Read only costs actually booked for this task, including failed calls. No
 * live price lookup. The review contract admits no tool invocations. */
export function createReviewUsage(db: PersistenceDb) {
  const { observationCalls: calls, observationCallModels: models } = tablesOf(db)
  return async function usage(taskId: string) {
    return databaseSessionFor(db).snapshotRead(async (tx) => {
      const rows = await tx
        .select({
          input: calls.inputTokens,
          output: calls.outputTokens,
          read: calls.cacheReadTokens,
          write: calls.cacheWriteTokens,
          usage: calls.usageState,
          cost: calls.costNano,
          state: calls.costState,
        })
        .from(calls)
        .where(eq(calls.taskId, taskId))
      const observed = await tx
        .select({ price: models.priceId, name: models.model })
        .from(models)
        .innerJoin(calls, eq(calls.id, models.callId))
        .where(eq(calls.taskId, taskId))
      const complete = rows.length > 0 && rows.every((r) => r.usage === 'complete')
      const priced =
        complete &&
        rows.every((r) => r.state === 'priced') &&
        observed.length > 0 &&
        observed.every((r) => !!r.price)
      return {
        inputTokens: complete ? rows.reduce((n, r) => n + r.input + r.read + r.write, 0) : null,
        // The observation contract already includes reasoning tokens in outputTokens.
        outputTokens: complete ? rows.reduce((n, r) => n + r.output, 0) : null,
        observedPriceIds: [...new Set(observed.flatMap((r) => (r.price ? [r.price] : [])))].sort(),
        knownModelCost: rows.reduce((n, r) => n + r.cost, 0) / 1e9,
        modelCost: priced ? rows.reduce((n, r) => n + r.cost, 0) / 1e9 : null,
        priceRevision: priced ? [...new Set(observed.map((r) => r.price))].sort().join(',') : null,
        toolCost: 0,
        models: [...new Set(observed.map((r) => r.name))].sort(),
      }
    })
  }
}

export function createReviewPricing(db: PersistenceDb) {
  const { observationPrices: prices } = tablesOf(db)
  return async (runtime: string, model: string, at: number) => {
    const line = selectPrice(
      await db
        .select()
        .from(prices)
        .where(and(eq(prices.runtimeId, runtime), eq(prices.model, model))),
      at,
    )
    const rates = line
      ? [line.inputMicro, line.outputMicro, line.cacheReadMicro, line.cacheWriteMicro]
      : []
    return {
      runtime,
      model,
      priceId: line?.id ?? null,
      maxRate:
        rates.length && rates.every((n): n is number => n !== null)
          ? Math.max(...rates) / 1e12
          : null,
    }
  }
}
