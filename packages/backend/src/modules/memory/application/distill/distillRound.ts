import { resolveSourceContextBudget } from '@agent-workflow/shared'
import type { MemoryDistillWorker } from '../memoryOperationContracts'
import type { MemoryDistillConfigurationQuery } from '../ports/distillConfiguration'

/** RFC-739: one round of the daemon's `memory-distill` job; nothing is distilled while the distiller is switched off. */
export function createMemoryDistillRound(input: {
  readonly configuration: MemoryDistillConfigurationQuery
  readonly worker: Pick<MemoryDistillWorker, 'tick'>
}): (signal: AbortSignal) => Promise<void> {
  return async (signal) => {
    const current = await input.configuration.read()
    if (current.memoryDistillerEnabled === false) return
    await input.worker.tick({
      runtimeName: current.memoryDistillRuntime ?? null,
      defaultRuntime: current.defaultRuntime ?? null,
      model: current.memoryDistillModel ?? null,
      sourceContextBudget: resolveSourceContextBudget(current.memoryDistillSourceContext),
      timeoutMs: current.memoryDistillTimeoutMs,
      // RFC-713: a provider switch's pause aborts the distill run; the tick puts its batch back to pending first.
      signal,
    })
  }
}
