import type { GenerationPointerV2Payload } from '@/platform/persistence/generationPointerDocument'

/** The record that names the database generation the next start opens. One installation, one pointer. */
export interface DatabaseGenerationPointer {
  /** Keep today's pointer under the operation's name; keeping it a second time changes nothing. */
  retain(operationId: string): void
  /** Point at a new generation; durable when it returns. */
  write(payload: GenerationPointerV2Payload): void
  /** Put back the pointer that was kept under the operation's name. */
  restoreRetained(operationId: string): void
}
