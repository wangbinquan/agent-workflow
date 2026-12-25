import type { IsoHandle } from './isolationHandle'
import type {
  IsolationRestoreInput,
  IsolationWorkspaceBinding,
  IsolationWorkspaceScope,
} from '@/modules/source-control/public/types'

/** One isolation workspace session per mechanics state (RFC-402); construction stays in infrastructure. */
export interface ExecutionWorkspaceSession {
  /** The repositories its scope is bound to. */
  repositories(): IsolationWorkspaceBinding['repositories']
  scope(): Promise<IsolationWorkspaceScope>
  restore(input: IsolationRestoreInput): Promise<IsoHandle>
}
