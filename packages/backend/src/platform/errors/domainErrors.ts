// Unified API error response per design.md §4.2.1:
//   { ok: false, code, message, details? }
//
// Throw a DomainError subclass from anywhere; the Hono error middleware below
// translates it into the right HTTP status + JSON body. Anything else becomes
// a 500 with code='internal-error' and gets logged.

import type { ErrorHandler } from 'hono'
import { DrizzleQueryError } from 'drizzle-orm'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { createLogger } from '../logging/logger'

const log = createLogger('errors')

export interface ErrorPayload {
  ok: false
  code: string
  message: string
  details?: unknown
}

export class DomainError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: ContentfulStatusCode = 400,
    public readonly details?: unknown,
  ) {
    super(message)
    this.name = 'DomainError'
  }

  toPayload(): ErrorPayload {
    const out: ErrorPayload = { ok: false, code: this.code, message: this.message }
    if (this.details !== undefined) out.details = this.details
    return out
  }
}

export class NotFoundError extends DomainError {
  constructor(code: string, message: string, details?: unknown) {
    super(code, message, 404, details)
    this.name = 'NotFoundError'
  }
}

export class ValidationError extends DomainError {
  constructor(code: string, message: string, details?: unknown) {
    super(code, message, 422, details)
    this.name = 'ValidationError'
  }
}

export class ConflictError extends DomainError {
  constructor(code: string, message: string, details?: unknown) {
    super(code, message, 409, details)
    this.name = 'ConflictError'
  }
}

/**
 * RFC-285 B5（D6，Q1/Q7 直接切换）—— OCC/围栏「资源被并发修改」类冲突的
 * **唯一错误形态**：`resource-operation-stale` + `resource` 字段 + 站点原有
 * details。收编六个历史方言码（skill/workflow/workgroup 的 version-conflict、
 * workflow/workgroup 的 copy-stale、repo-group-version-conflict；zip 导入
 * outcome 行的 skill-overwrite-stale 同码归一）。新的资源类冲突一律走这里，
 * 不再铸新方言码。
 */
export function staleConflictError(
  resource:
    | 'agent'
    | 'memory'
    | 'skill'
    | 'mcp'
    | 'plugin'
    | 'workflow'
    | 'workgroup'
    | 'repo_group',
  message: string,
  details?: Record<string, unknown>,
): ConflictError {
  return new ConflictError('resource-operation-stale', message, { resource, ...(details ?? {}) })
}

export class UnauthorizedError extends DomainError {
  constructor(message = 'missing or invalid token', details?: unknown) {
    super('unauthorized', message, 401, details)
    this.name = 'UnauthorizedError'
  }
}

/**
 * RFC-036 — raised by the route-metadata gate (platform/http/routeRegistry.ts
 * `routeMetaGate`) / canViewTask when the resolved actor lacks the required
 * permission point or identity. `code` differentiates the specific
 * failure (e.g. 'forbidden' / 'not-reviewer'; RFC-285 B1 retired the REST
 * 'task-not-visible' 403 — invisible tasks now 404 like missing ones, the
 * code survives only on the WS reject face); `details`
 * may carry `{ requiredPermission, actorPermissions[] }` for admin debugging.
 */
export class ForbiddenError extends DomainError {
  constructor(code: string = 'forbidden', message: string = 'forbidden', details?: unknown) {
    super(code, message, 403, details)
    this.name = 'ForbiddenError'
  }
}

/**
 * RFC-170 T9 (§invariant④) — a managed skill whose snapshot did not verify this
 * boot (unverified or quarantined) must NOT be injected into a runtime spawn.
 * Thrown by the pre-spawn resolver / stageSkills terminal check; deliberately a
 * distinct, NON-swallowable type so the claude best-effort staging path re-raises
 * it (fail-closed) instead of silently continuing with a corrupt/missing skill.
 */
export class SkillQuarantinedError extends DomainError {
  constructor(skillName: string, details?: unknown) {
    super(
      'skill-quarantined',
      `skill '${skillName}' is not available this boot (snapshot unverified or quarantined); it cannot be injected`,
      409,
      details,
    )
    this.name = 'SkillQuarantinedError'
  }
}

/**
 * RFC-170 T-BSAFE③ (§2/G3-3) — a permanently retired HTTP endpoint. The old
 * managed writers `PUT /api/skills/:id` (metadata) and
 * `PUT /api/skills/:id/content` bypassed the composite-token OCC / snapshot
 * version funnel; they are 410 Gone and every save now goes through the single
 * `POST /api/skills/:id/save` combined-save. 410 (not 404) so a stale client
 * gets an actionable "this endpoint moved" instead of a generic not-found.
 */
export class GoneError extends DomainError {
  constructor(code: string, message: string, details?: unknown) {
    super(code, message, 410, details)
    this.name = 'GoneError'
  }
}

/** Hono error handler. Mounted via `app.onError(errorHandler)`. */
export const errorHandler: ErrorHandler = (err, c) => {
  // A database write-admission error is thrown on the statement's own
  // transaction. Drizzle wraps builder callbacks; keep the original typed
  // response without exposing SQL/parameters from its query-error message.
  const seen = new Set<Error>()
  while (err instanceof DrizzleQueryError && err.cause instanceof Error && !seen.has(err)) {
    seen.add(err)
    err = err.cause
  }
  if (err instanceof DomainError) {
    return c.json(err.toPayload(), err.status)
  }
  // RFC-053 PR-B — IllegalNodeRunTransition (defined in shared/lifecycle.ts
  // as plain `extends Error` to keep the shared layer free of backend
  // dependencies). At the HTTP boundary it is a 422 (caller asked for a
  // transition that the state machine doesn't allow), structurally
  // identical to ValidationError on the wire.
  if (isIllegalNodeRunTransition(err)) {
    return c.json<ErrorPayload>({ ok: false, code: err.code, message: err.message }, 422)
  }
  // Identity-access keeps its UserAccessError free of HTTP types; a route that
  // forwards one unmapped (e.g. a launch rejected for a missing account email)
  // must still answer with the account problem, not an internal error.
  if (isUserAccessError(err)) {
    const payload: ErrorPayload = { ok: false, code: err.code, message: err.message }
    if (err.details !== undefined) payload.details = err.details
    return c.json<ErrorPayload>(payload, USER_ACCESS_STATUS[err.kind])
  }
  log.error('unhandled error', {
    name: err.name,
    message: err.message,
    stack: err.stack,
  })
  return c.json<ErrorPayload>(
    { ok: false, code: 'internal-error', message: 'internal server error' },
    500,
  )
}

function isIllegalNodeRunTransition(
  err: unknown,
): err is { code: 'illegal-node-run-transition'; message: string } {
  return err instanceof Error && (err as { code?: unknown }).code === 'illegal-node-run-transition'
}

const USER_ACCESS_STATUS = {
  validation: 422,
  conflict: 409,
  forbidden: 403,
  'not-found': 404,
} as const

function isUserAccessError(err: unknown): err is Error & {
  kind: keyof typeof USER_ACCESS_STATUS
  code: string
  details?: unknown
} {
  if (!(err instanceof Error) || err.name !== 'UserAccessError') return false
  const { kind, code } = err as { kind?: unknown; code?: unknown }
  return typeof code === 'string' && typeof kind === 'string' && kind in USER_ACCESS_STATUS
}

/**
 * 把一个失败折成**可供分类器判读**的诊断串。
 *
 * 三轮实现门 AC 对账挖出的真缺口：G6 的窗口重试判据只看 `err.message`，而**warm
 * 路径**（镜像已存在、fetch 更新失败）抛的是
 * `DomainError('repo-fetch-failed', '…refusing to launch from a stale cache', 502,
 * { url, stderr })` —— git 的原话在 `details.stderr` 里，**message 里一个字都没有**。
 * 于是分类器只能判 `unknown` ⇒ 不可重试 ⇒ 窗口一秒不用直接失败。
 *
 * 这恰恰打掉了 G6 的**主场景**：design §9.2 原文写的位置就是「gitRepoCache.ts warm
 * path 的 fetch 失败分支」。cold clone 那条反而是好的（它的 message 自带 stderr），
 * 而现有 G6 用例全用**全新 URL**、全走 cold 路径，所以一直全绿——稳态生产路径
 * （镜像热着、网络抖一下）才是没被覆盖的那条。
 */
export function diagnosticTextOf(err: unknown): string {
  if (!(err instanceof Error)) return String(err)
  const details = (err as { details?: unknown }).details
  const stderr =
    typeof details === 'object' && details !== null && 'stderr' in details
      ? (details as { stderr?: unknown }).stderr
      : undefined
  return typeof stderr === 'string' && stderr.length > 0 ? `${err.message}\n${stderr}` : err.message
}
