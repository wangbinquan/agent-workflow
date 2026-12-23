// RFC-370: the native plan and its mutable result; the policy is the one in application/workspaceUploads.ts. RFC-527: the
// native `applyUploadsToWorktree` (only tests used it) moved to tests/helpers/nativeWorkspaceUploads.ts.
import type { UploadFile, UploadInputDef, UploadLimits } from '../../domain/uploads'

export interface UploadPlan {
  /** Task-owned recovery journal; absent preserves the original upload path. */
  recovery?: {
    placement(index: number): string | null
    reserve(index: number, filename: string): Promise<void>
  }

  /**
   * RFC-248 D12: 上传物的额外根前缀（相对 `worktreePath`）。多仓任务传
   * `.agent-workflow/inputs`——上传物不属于任何成员仓，落进某个仓会变成它的
   * 未跟踪改动、进审计 diff 与自动提交。单仓任务不传，路径保持 baseline。
   */
  inputsSubdir?: string
  worktreePath: string
  defs: ReadonlyMap<string, UploadInputDef>
  files: readonly UploadFile[]
  limits: UploadLimits
}

export interface UploadResult {
  /** key → repo-relative paths in the same order the files were submitted. */
  packedByKey: Map<string, string[]>
}
