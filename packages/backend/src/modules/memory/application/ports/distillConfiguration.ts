import type { Config } from '@agent-workflow/shared'

/** The settings the distillation follows: what is distilled, and how one round of it runs. */
export type MemoryDistillConfiguration = Pick<
  Config,
  | 'memoryDistillLaunchOrigins'
  | 'memoryDistillSources'
  | 'memoryDistillAgentRunDebounceMs'
  | 'memoryDistillLang'
  | 'memoryDistillerEnabled'
  | 'memoryDistillRuntime'
  | 'defaultRuntime'
  | 'memoryDistillModel'
  | 'memoryDistillSourceContext'
  | 'memoryDistillTimeoutMs'
>

/** Read again for every event and every round, so an edit applies to the next one without a restart. */
export interface MemoryDistillConfigurationQuery {
  read(): MemoryDistillConfiguration | Promise<MemoryDistillConfiguration>
}
