import type {
  DistillSourceKind,
  Language,
  Memory,
  MemoryCandidatePromote,
  MemoryCreateRequest,
  MemoryMoveRequest,
  MemoryPatchRequest,
} from '@agent-workflow/shared'
import type { CommandContext } from '@/modules/identity-access/public/participants'
import type { MoveMemoryResult, PatchMemoryResult } from './types'

export interface EnqueueMemoryDistillJobInput {
  readonly sourceKind: DistillSourceKind
  readonly sourceEventId: string
  readonly taskId: string | null
  /** RFC-366 (`agent-run` only): the workflow node whose run settled. */
  readonly nodeId?: string
  readonly debounceMs?: number
  readonly outputLang?: Language | null
}

export interface EnqueueMemoryDistillJobResult {
  readonly jobId: string
  readonly debounceKey: string
  readonly nextRunAt: number
}

export interface MemoryDistillCommands {
  /**
   * RFC-366: `null` means the RFC-366 admission gate declined this event (source
   * switched off, task launch origin not whitelisted, or an internal task). It
   * is an ordinary outcome, never an error — callers just produce no job.
   */
  enqueue(input: EnqueueMemoryDistillJobInput): Promise<EnqueueMemoryDistillJobResult | null>
  retryFailed(jobId: string): Promise<boolean>
  cancelPending(jobId: string): Promise<boolean>
}

// RFC-434: the memory catalog contract, folded in from the former non-exact `public/catalog`.
export interface MemoryCatalogCommands {
  createManual(input: MemoryCreateRequest, reservedId?: string): Promise<Memory>
  promote(id: string, input: MemoryCandidatePromote, administratorUserId: string): Promise<Memory>
  patch(id: string, input: MemoryPatchRequest, editorUserId?: string): Promise<PatchMemoryResult>
  move(context: CommandContext, id: string, input: MemoryMoveRequest): Promise<MoveMemoryResult>
  archive(id: string): Promise<Memory>
  unarchive(id: string): Promise<Memory>
  delete(id: string): Promise<void>
}
