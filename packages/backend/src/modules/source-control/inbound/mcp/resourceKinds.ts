// RFC-672 (RFC-294 S18 step 3, part two) — Source Control's two MCP resource kinds, moved from
// `platform/mcp/tools.ts` (operations, permission domain, presentation) and `platform/mcp/resourceSchemas.ts` (body
// schemas). The refs are the ones this module declares next to its cached-repo and repo-group routes
// (`../http/operationRefs`).

import { CreateRepoGroupSchema, UpdateRepoGroupSchema } from '@agent-workflow/shared'
import type { McpResourceKindDef } from '@/platform/mcp/tools'
import { CACHED_REPO_OPERATION_REFS, REPO_GROUP_OPERATION_REFS } from '../http/operationRefs'

export const SOURCE_CONTROL_MCP_RESOURCE_KINDS = Object.freeze({
  /**
   * `repos` are imported in batches (`/api/cached-repos/batch-import`) and have NO
   * update route at all — which is why `repos:update` was never minted as a
   * permission point — and no single-repo read. There is deliberately no body
   * schema: inventing one would document an operation that does not exist.
   */
  repos: {
    kind: 'repos',
    operations: CACHED_REPO_OPERATION_REFS,
    presentation: {
      note:
        'Repos are imported in batches: `create` takes a batch payload, not one repo. There is no update — ' +
        'a mirror is refreshed, not edited. There is also no single-repo read: list and pick the row. ' +
        "`delete` needs that row's `urlRedacted` as `confirm`.",
    },
  },
  /**
   * RFC-248 T30c —— MCP 的资源 kind **不等于**权限域。仓库组在 UI / API 上是独立一类资源，
   * 但它的写权限沿用 `repos:*`（它管理的是仓库的编排，不是又一种可授权资源；`MATRIX_RESOURCES`
   * 保持不变，账号页的令牌矩阵也就不会多出一个用户无从理解的勾）。
   */
  'repo-groups': {
    kind: 'repo-groups',
    permissionDomain: 'repos',
    operations: REPO_GROUP_OPERATION_REFS,
    // RFC-248: 建组 / 改组同一套 body（成员数组 + 布局），改组另需 expectedVersion。
    bodySchemas: { create: CreateRepoGroupSchema, update: UpdateRepoGroupSchema },
    presentation: {
      delete: { forceQuery: true },
      note:
        'RFC-248: a repo group is a named multi-repo layout (mount paths, nesting, sparse subdir, ' +
        'readonly). It is the ONLY way to launch a multi-repo task — `launch_task` takes ' +
        '`repoGroupId`; the old inline `repos[]` array is retired and now fails with 422. ' +
        'Writes are gated on `repos:*` (a group orchestrates repos, it is not a separate grantable ' +
        'resource). Updates are fenced: pass the `version` from a prior read as `expectedVersion`. ' +
        'Delete refuses (409) while other groups or enabled scheduled tasks still reference it; ' +
        'pass force=1 to detach those groups and disable those schedules.',
    },
  },
} satisfies Readonly<Record<string, McpResourceKindDef>>)
