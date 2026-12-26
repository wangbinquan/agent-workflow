// RFC-650 — the WebSocket channel table: each channel's gates, `?since` replay, presence and token access. Moved
// from `ws/registry.ts` (the policy part); the transport machinery is `platform/websocket/` and bootstrap hands the
// table built here to its adapter. Channel authorization is runtime-management's (RFC-349 `RealtimeChannelAccess`).
//
// RFC-152 design-gate revisions still hold:
//   - NO `cacheBustOn` slot — the workflows/workgroups frameGates own their cache lifecycle inline;
//   - memories frameGate contract is per-variant; 'memory.superseded' keeps the non-admin drop.

import type { ServerWebSocket } from 'bun'
import type {
  IntentSessionWsMessage,
  McpRuntimeTestWsMessage,
  MemoryDistillJobWsMessage,
  MemoryWsMessage,
  ObservationWsMessage,
  PresenceWsMessage,
  RepoImportWsMessage,
  ScheduledTaskWsMessage,
  TasksListWsMessage,
  TaskWsMessage,
  WorkflowsWsMessage,
  WorkgroupsWsMessage,
  WsControlMessage,
} from '@agent-workflow/shared'
import type { DirectRequestAuthority } from '@/modules/identity-access/public/participants'
import type {
  McpRuntimeTestBroadcastContext,
  WorkflowsBroadcastContext,
  WorkgroupsBroadcastContext,
} from '@/modules/resource-catalog/public/types'
import {
  installLease,
  sendJson,
  type FrameGateCtx as PlatformFrameGateCtx,
  type WsChannelTable,
  type WsConnectionData as PlatformConnectionData,
} from '@/platform/websocket/registry'
import type { Actor } from '../application/ports/actor'
import type { RealtimePresence } from '../application/ports/realtimePresence'
import type { TasksListBroadcastContext } from '../application/ports/tasksListContexts'
import type { RealtimeChannelAccess } from '../public/participants'
import type { ObservationBroadcastContext, RealtimeWebSocketTopics } from './realtimeTopics'

/**
 * RFC-671 (was platform's `ChannelParamsByKind` / `ChannelMessageByKind`; RFC-668's context map) — the channel catalog:
 * per kind, the path parameters, the frames and what the frames carry beside them (never on the wire; the owners
 * declare those types, the table's frame gates read them typed). A type literal, not an interface: only an object
 * literal type is assignable to platform's index-typed `WsChannelCatalog`.
 */
type RealtimeChannelCatalog = {
  readonly authority: {
    readonly params: { kind: 'authority' }
    readonly message: WsControlMessage
    readonly context: never
  }
  readonly task: {
    readonly params: { kind: 'task'; taskId: string; since?: number }
    readonly message: TaskWsMessage
    readonly context: never
  }
  readonly 'tasks-list': {
    readonly params: { kind: 'tasks-list' }
    readonly message: TasksListWsMessage
    readonly context: TasksListBroadcastContext
  }
  readonly workflows: {
    readonly params: { kind: 'workflows' }
    readonly message: WorkflowsWsMessage
    readonly context: WorkflowsBroadcastContext
  }
  readonly workgroups: {
    readonly params: { kind: 'workgroups' }
    readonly message: WorkgroupsWsMessage
    readonly context: WorkgroupsBroadcastContext
  }
  readonly 'repo-import': {
    readonly params: { kind: 'repo-import'; batchId: string }
    readonly message: RepoImportWsMessage
    readonly context: never
  }
  readonly memories: {
    readonly params: { kind: 'memories' }
    readonly message: MemoryWsMessage
    readonly context: never
  }
  readonly 'memory-distill-jobs': {
    readonly params: { kind: 'memory-distill-jobs' }
    readonly message: MemoryDistillJobWsMessage
    readonly context: never
  }
  readonly 'scheduled-tasks': {
    readonly params: { kind: 'scheduled-tasks' }
    readonly message: ScheduledTaskWsMessage
    readonly context: never
  }
  readonly 'intent-sessions': {
    readonly params: { kind: 'intent-sessions' }
    readonly message: IntentSessionWsMessage
    readonly context: never
  }
  readonly 'mcp-runtime-tests': {
    readonly params: { kind: 'mcp-runtime-tests' }
    readonly message: McpRuntimeTestWsMessage
    readonly context: McpRuntimeTestBroadcastContext
  }
  readonly presence: {
    readonly params: { kind: 'presence' }
    readonly message: PresenceWsMessage
    readonly context: never
  }
  readonly observation: {
    readonly params: { kind: 'observation' }
    readonly message: ObservationWsMessage
    readonly context: ObservationBroadcastContext
  }
}

/** The table this context hands bootstrap: typed by identity-access's principal and opaque authority. */
export type RealtimeWebSocketChannelTable = WsChannelTable<
  Actor,
  DirectRequestAuthority,
  RealtimeChannelCatalog
>
type FrameGateCtx = PlatformFrameGateCtx<Actor, DirectRequestAuthority>
type WsConnectionData = PlatformConnectionData<Actor, DirectRequestAuthority>

// -----------------------------------------------------------------------------
// Shared gate helpers (moved from ws/registry.ts; RFC-650 hands them the table's channel access explicitly).
// -----------------------------------------------------------------------------

/**
 * Look up a task's ownerUserId once and ask canViewTask. Returns false if
 * the task no longer exists (e.g. deleted between broadcaster fire and the
 * gate running).
 */
async function taskVisibleTo(
  channels: RealtimeChannelAccess,
  actor: Actor,
  taskId: string,
): Promise<boolean> {
  return await channels.canViewTask(actor, taskId)
}

/** Cached variant for the tasks-list per-frame gate (raw taskId cache key). */
async function cachedTaskVisible(
  channels: RealtimeChannelAccess,
  ctx: FrameGateCtx,
  taskId: string,
): Promise<boolean> {
  const cached = ctx.cache.get(taskId)
  if (cached !== undefined) return cached
  const visible = await taskVisibleTo(channels, ctx.actor, taskId)
  ctx.cache.set(taskId, visible)
  return visible
}

/** RFC-099 — workflow-row visibility, cached under a `wf:` key prefix. */
async function cachedWorkflowVisible(
  channels: RealtimeChannelAccess,
  ctx: FrameGateCtx,
  workflowId: string,
): Promise<boolean> {
  const key = `wf:${workflowId}`
  const cached = ctx.cache.get(key)
  if (cached !== undefined) return cached
  const visible = await channels.canViewResource(ctx.actor, 'workflow', workflowId)
  ctx.cache.set(key, visible)
  return visible
}

async function cachedWorkgroupVisible(
  channels: RealtimeChannelAccess,
  ctx: FrameGateCtx,
  workgroupId: string,
): Promise<boolean> {
  const key = `wg:${workgroupId}`
  const cached = ctx.cache.get(key)
  if (cached !== undefined) return cached
  const visible = await channels.canViewResource(ctx.actor, 'workgroup', workgroupId)
  ctx.cache.set(key, visible)
  return visible
}

function hasResourceAclBypass(actor: Actor): boolean {
  return actor.permissions.has('resource-acl:bypass')
}

function directAuthorityOf(ctx: FrameGateCtx): DirectRequestAuthority {
  if (ctx.authority === undefined) throw new Error('realtime-authority-not-composed')
  return ctx.authority
}

function visibleToAudienceSnapshot(
  actor: Actor,
  snapshot: {
    readonly visibility: 'public' | 'private'
    readonly ownerUserId: string | null
    readonly grantedUserIds: ReadonlySet<string>
  },
): boolean {
  if (hasResourceAclBypass(actor)) return true
  const privateVisible = actor.permissions.has('resource-acl:private')
  if (
    snapshot.ownerUserId === actor.user.id &&
    (snapshot.visibility === 'public' || privateVisible)
  ) {
    return true
  }
  if (!privateVisible) return snapshot.visibility === 'public'
  return snapshot.visibility === 'public' || snapshot.grantedUserIds.has(actor.user.id)
}

/**
 * Resolve a deleted workflow against the audience captured before DELETE.
 * `null` means no matching out-of-band context was supplied, so legacy direct
 * broadcaster callers may fall back to the connection's old visibility cache.
 */
function deletedWorkflowAudienceVisible(
  actor: Actor,
  workflowId: string,
  context: WorkflowsBroadcastContext | undefined,
): boolean | null {
  if (
    context === undefined ||
    context.kind !== 'workflow.deleted-audience' ||
    context.workflowId !== workflowId
  ) {
    return null
  }
  // RFC-284 T10（§2.4）：判定收编快照函数自带 ACL bypass 分支，因此上游
  // shortcut 只是一条性能优化，正确性不依赖它。
  return visibleToAudienceSnapshot(actor, context)
}

function deletedWorkgroupAudienceVisible(
  actor: Actor,
  workgroupId: string,
  context: WorkgroupsBroadcastContext | undefined,
): boolean | null {
  if (
    context === undefined ||
    context.kind !== 'workgroup.deleted-audience' ||
    context.workgroupId !== workgroupId
  ) {
    return null
  }
  // RFC-284 T10（§2.4）：同 workflow 侧——判定收编快照函数。
  return visibleToAudienceSnapshot(actor, context)
}

/**
 * Extract the task id a TasksListWsMessage refers to. Unknown / future
 * variants return null, which makes the gate DROP the frame — safer than
 * leaking by accident (RFC-054 W2-4).
 */
function extractTaskIdFromListMessage(msg: TasksListWsMessage): string | null {
  switch (msg.type) {
    case 'task.created':
      return msg.task.id
    case 'task.status':
      return msg.taskId
    case 'task.deleted':
      return msg.taskId
    case 'task.members.changed':
    case 'lifecycle.alert.resolved':
      return msg.taskId
    case 'employee-case.members.changed':
    case 'employee-case.changed':
      // RFC-330 —— not a task frame; gated by its own audience snapshot below.
      return null
    case 'lifecycle.alert':
      // lifecycle.alert carries the alert payload's taskId.
      // Defensive narrowing — payload shape may evolve.
      return typeof (msg as unknown as { taskId?: string }).taskId === 'string'
        ? (msg as unknown as { taskId: string }).taskId
        : null
    default: {
      // RFC-740: a frame type added to the union must say which task it is about, or that it is about none.
      const _exhaustive: never = msg
      void _exhaustive
      return null
    }
  }
}

function taskAudienceContextVisible(
  actor: Actor,
  taskId: string,
  context: TasksListBroadcastContext | undefined,
): boolean | null {
  if (
    context === undefined ||
    context.kind === 'employee-case.members-changed-audience' ||
    context.taskId !== taskId
  ) {
    return null
  }
  if (actor.permissions.has('tasks:read:all')) return true
  return context.visibleUserIds.has(actor.user.id)
}

/** Task `?since=N` replay — node_run_events joined via nodeRuns.taskId. */
async function replayTaskEvents(
  channels: RealtimeChannelAccess,
  taskId: string,
  since: number,
  ws: ServerWebSocket<WsConnectionData>,
): Promise<void> {
  const messages = await channels.replayTaskEvents(ws.data.actor.source, taskId, since)
  for (const message of messages) {
    sendJson(ws, message)
  }
}

// -----------------------------------------------------------------------------
// The table.
// -----------------------------------------------------------------------------

/**
 * RFC-650: builds the channel policy table over the adapter's channel access and presence. It mints no capability: the
 * actor / authority types appear only in the gates' signatures, so it is a `build*` and not a `create*` / `mint*` owner
 * factory (the capability-forge rule keys on those prefixes).
 */
export function buildRealtimeWebSocketChannels(input: {
  readonly channels: RealtimeChannelAccess
  readonly presence: RealtimePresence
  /** RFC-668: the application's topics — the same instances its publishers publish on. */
  readonly topics: RealtimeWebSocketTopics
}): RealtimeWebSocketChannelTable {
  const { channels, presence, topics } = input
  return {
    authority: {
      kind: 'authority',
      // The authority push refreshes an interactive session's actor cache; a token connection has none.
      tokenAccess: false,
      revalidation: {
        refreshActor: true,
        cache: { kind: 'none', why: 'revision-only control channel has no product frames' },
        rerunUpgradeGate: { na: 'authenticated upgrade is the complete gate' },
      },
      helloName: () => 'authority',
      pathRe: /^\/ws\/authority$/,
      samplePath: '/ws/authority',
      parse: () => ({ kind: 'authority' }),
      broadcaster: topics.authority,
      channelKeyOf: () => topics.authority.key,
    },
    task: {
      kind: 'task',
      tokenAccess: true,
      // RFC-212: gated once at upgrade (taskVisibleTo); a member removal must
      // therefore re-run that gate. No frame cache — no frameGate at all.
      revalidation: {
        refreshActor: true,
        cache: {
          kind: 'none',
          why: 'no frameGate — every frame forwards once the upgrade gate passed',
        },
        rerunUpgradeGate: true,
      },
      helloName: (p) => `tasks/${p.taskId}`,
      pathRe: /^\/ws\/tasks\/([^/?#]+)$/,
      samplePath: '/ws/tasks/T1',
      parse: (m, url) => {
        const p: RealtimeChannelCatalog['task']['params'] = {
          kind: 'task',
          taskId: decodeURIComponent(m[1] ?? ''),
        }
        const since = url.searchParams.get('since')
        if (since !== null && since !== '' && Number.isInteger(Number(since))) {
          p.since = Number(since)
        }
        return p
      },
      broadcaster: topics.task,
      channelKeyOf: (p) => topics.task.keyOf(p.taskId),
      // RFC-054 W2-4 — the per-task channel is gated ONCE at upgrade time; every
      // subsequent frame flows ungated (no frameGate).
      upgradeGate: async (actor, p) =>
        (await taskVisibleTo(channels, actor, p.taskId))
          ? true
          : { code: 'task-not-visible', message: 'task not visible to current actor' },
      onOpenExtra: async (ws, p) => {
        if (p.since !== undefined) await replayTaskEvents(channels, p.taskId, p.since, ws)
      },
    },
    'tasks-list': {
      kind: 'tasks-list',
      tokenAccess: true,
      // RFC-212: caches per-task visibility under the RAW taskId. Stale sources
      // are BOTH the cached `true` and the frozen actor (canViewTask short-circuits
      // internally on `tasks:read:all`, so a demotion must reach it).
      revalidation: {
        refreshActor: true,
        cache: { kind: 'prefixes', prefixes: [''] },
        rerunUpgradeGate: { na: 'no upgradeGate — this channel filters per frame' },
      },
      helloName: () => 'tasks',
      pathRe: /^\/ws\/tasks$/,
      samplePath: '/ws/tasks',
      parse: () => ({ kind: 'tasks-list' }),
      broadcaster: topics.tasksList,
      channelKeyOf: () => topics.tasksList.key,
      // RFC-054 W2-4 — per-frame RBAC filter. Every TasksListWsMessage mentions
      // exactly one task; unknown shapes drop. NO shortCircuitPermission (formerly aclBypassShortCircuit):
      // canViewTask short-circuits internally on `tasks:read:all`, keeping those frames on
      // the same async path as before the registry.
      frameGate: async (ctx, msg, deliveryContext) => {
        if (msg.type === 'employee-case.members.changed' || msg.type === 'employee-case.changed') {
          // RFC-330 —— employee cases have no per-row visibility oracle on this
          // channel; the frame is delivered ONLY to the before ∪ after audience
          // frozen by the mutation (or to tasks:read:all). No snapshot ⇒ drop.
          if (
            deliveryContext === undefined ||
            deliveryContext.kind !== 'employee-case.members-changed-audience' ||
            deliveryContext.caseId !== msg.caseId
          ) {
            return false
          }
          if (ctx.actor.permissions.has('tasks:read:all')) return true
          return deliveryContext.visibleUserIds.has(ctx.actor.user.id)
        }
        const taskId = extractTaskIdFromListMessage(msg)
        if (taskId === null) return false
        if (msg.type === 'task.members.changed' || msg.type === 'task.deleted') {
          const cached = ctx.cache.get(taskId)
          const audience = taskAudienceContextVisible(ctx.actor, taskId, deliveryContext)
          // Both mutations invalidate any pre-change cached verdict. When an
          // audience snapshot exists it is authoritative even after DELETE.
          ctx.cache.delete(taskId)
          if (audience !== null) return audience
          // Preserve the legacy direct-broadcast behavior: a cached-visible
          // connection may still receive a delete after the row is gone.
          if (msg.type === 'task.deleted') return cached === true
        }
        return cachedTaskVisible(channels, ctx, taskId)
      },
    },
    workflows: {
      kind: 'workflows',
      tokenAccess: true,
      // RFC-212: caches under `wf:`; actors with ACL bypass take the synchronous shortcut.
      revalidation: {
        refreshActor: true,
        cache: { kind: 'prefixes', prefixes: ['wf:'] },
        rerunUpgradeGate: { na: 'no upgradeGate — this channel filters per frame' },
      },
      helloName: () => 'workflows',
      pathRe: /^\/ws\/workflows$/,
      samplePath: '/ws/workflows',
      parse: () => ({ kind: 'workflows' }),
      broadcaster: topics.workflows,
      channelKeyOf: () => topics.workflows.key,
      shortCircuitPermission: 'resource-acl:bypass',
      // RFC-099 — per-frame ACL filter with a self-owned cache lifecycle (the
      // two special-cased types need OPPOSITE bust/read orderings, see header):
      //   - 'workflow.acl.updated': bust FIRST, then gate — the ACL just
      //     changed, so a connection granted access mid-stream receives this
      //     very frame (and subsequent updates) with fresh visibility.
      //   - 'workflow.deleted': the row is already gone. Prefer the transaction-
      //     captured process-local audience so cold owner/grantee/public sockets
      //     receive it; direct legacy/test broadcasts without context retain the
      //     OLD-cache fallback. Either path busts the cache afterward.
      frameGate: async (ctx, msg, deliveryContext) => {
        if (msg.type === 'workflow.acl.updated') {
          ctx.cache.delete(`wf:${msg.workflowId}`)
          return cachedWorkflowVisible(channels, ctx, msg.workflowId)
        }
        if (msg.type === 'workflow.deleted') {
          const cached = ctx.cache.get(`wf:${msg.workflowId}`)
          ctx.cache.delete(`wf:${msg.workflowId}`)
          const visibleFromAudience = deletedWorkflowAudienceVisible(
            ctx.actor,
            msg.workflowId,
            deliveryContext,
          )
          if (visibleFromAudience !== null) return visibleFromAudience
          return cached === true
        }
        if (msg.type === 'workflow.created' || msg.type === 'workflow.updated') {
          return cachedWorkflowVisible(channels, ctx, msg.workflowId)
        }
        // RFC-740: a frame type added to the union must choose its cache handling above. Nothing publishes one from
        // outside the union; such a frame is still judged by its workflow, as before.
        const _exhaustive: never = msg
        return cachedWorkflowVisible(channels, ctx, (_exhaustive as WorkflowsWsMessage).workflowId)
      },
    },
    workgroups: {
      kind: 'workgroups',
      tokenAccess: true,
      revalidation: {
        refreshActor: true,
        cache: { kind: 'prefixes', prefixes: ['wg:'] },
        rerunUpgradeGate: { na: 'no upgradeGate — this channel filters per frame' },
      },
      helloName: () => 'workgroups',
      pathRe: /^\/ws\/workgroups$/,
      samplePath: '/ws/workgroups',
      parse: () => ({ kind: 'workgroups' }),
      broadcaster: topics.workgroups,
      channelKeyOf: () => topics.workgroups.key,
      shortCircuitPermission: 'resource-acl:bypass',
      frameGate: async (ctx, msg, deliveryContext) => {
        if (msg.type === 'workgroup.acl.updated') {
          ctx.cache.delete(`wg:${msg.workgroupId}`)
          return cachedWorkgroupVisible(channels, ctx, msg.workgroupId)
        }
        if (msg.type === 'workgroup.deleted') {
          const cached = ctx.cache.get(`wg:${msg.workgroupId}`)
          ctx.cache.delete(`wg:${msg.workgroupId}`)
          const visibleFromAudience = deletedWorkgroupAudienceVisible(
            ctx.actor,
            msg.workgroupId,
            deliveryContext,
          )
          if (visibleFromAudience !== null) return visibleFromAudience
          return cached === true
        }
        if (msg.type === 'workgroup.created' || msg.type === 'workgroup.updated') {
          return cachedWorkgroupVisible(channels, ctx, msg.workgroupId)
        }
        // RFC-740: a frame type added to the union must choose its cache handling above.
        const _exhaustive: never = msg
        void _exhaustive
        // Runtime defence in addition to the compile check:
        // an unrecognised future frame must never inherit an allow path.
        return false
      },
    },
    'repo-import': {
      kind: 'repo-import',
      // RFC-247 §3.5 / RFC-285 B6②: an import batch belongs to the person who started it; a token is a machine identity.
      tokenAccess: false,
      // RFC-285 B6②：RFC-152 D4 登记的「无门」缺口在此关闭——批次自创建携
      // ownerUserId（repoBatchImport.ts），升级门=发起者 ∨ `resource-acl:bypass`；缺行与
      // 无权同形拒绝（batch-not-found），不泄露批次存在性。批次是内存 Map、
      // daemon 重启即逝，门随之自然失效（无持久化需求）。
      revalidation: {
        refreshActor: true,
        cache: { kind: 'none', why: 'gate re-derives from the live batch map each rerun' },
        rerunUpgradeGate: true,
      },
      helloName: (p) => `repo-imports/${p.batchId}`,
      pathRe: /^\/ws\/repo-imports\/([^/?#]+)$/,
      samplePath: '/ws/repo-imports/B1',
      parse: (m) => ({ kind: 'repo-import', batchId: decodeURIComponent(m[1] ?? '') }),
      broadcaster: topics.repoImport,
      channelKeyOf: (p) => topics.repoImport.keyOf(p.batchId),
      upgradeGate: async (actor, p) => {
        const owner = channels.repoImportOwnerUserId(p.batchId)
        if (owner !== null && (owner === actor.user.id || hasResourceAclBypass(actor))) return true
        return { code: 'batch-not-found', message: `batch ${p.batchId} not found or expired` }
      },
    },
    memories: {
      kind: 'memories',
      tokenAccess: true,
      // RFC-212: deliberately UNcached (RFC-045 edits move rows between scopes),
      // so clearing a cache would be a no-op here — the only stale source is the
      // frozen permissions behind shortCircuitPermission.
      revalidation: {
        refreshActor: true,
        cache: {
          kind: 'none',
          why: 'deliberately uncached — RFC-045 edits move rows between scopes',
        },
        rerunUpgradeGate: { na: 'no upgradeGate — this channel filters per frame' },
      },
      helloName: () => 'memories',
      pathRe: /^\/ws\/memories$/,
      samplePath: '/ws/memories',
      parse: () => ({ kind: 'memories' }),
      broadcaster: topics.memories,
      channelKeyOf: () => topics.memories.key,
      shortCircuitPermission: 'resource-acl:bypass',
      // RFC-099 (D12) — per-variant scope-visibility contract:
      //   - 'memory.candidate.created' carries the scope inline.
      //   - the five memoryId-carrying variants re-resolve scope from the row
      //     (no cache: memory events are low-frequency and RFC-045 edits can
      //     move a row between scopes); row already hard-deleted ⇒ drop (only
      //     admins, short-circuited above, get those frames).
      //   - 'memory.superseded' (oldId/newId, NO memoryId) keeps the current
      //     non-admin drop — zero-behavior-change migration; "stranger
      //     frontends may go stale on supersede" is a known registered
      //     limitation, improving it is out of scope here.
      frameGate: async (ctx, msg) => {
        switch (msg.type) {
          case 'memory.candidate.created':
            return channels.canViewMemory(directAuthorityOf(ctx), ctx.actor, {
              scopeType: msg.memory.scopeType,
              scopeId: msg.memory.scopeId,
            })
          case 'memory.candidate.promoted':
          case 'memory.archived':
          case 'memory.unarchived':
          case 'memory.deleted':
          case 'memory.updated': {
            return channels.canViewStoredMemory(directAuthorityOf(ctx), ctx.actor, msg.memoryId)
          }
          case 'memory.superseded':
            return false
          default: {
            // RFC-740: a frame type added to the union must state its contract above. At run time a frame
            // outside the union drops (mirrors the unknown-shape default above).
            const _exhaustive: never = msg
            void _exhaustive
            return false
          }
        }
      },
    },
    'memory-distill-jobs': {
      kind: 'memory-distill-jobs',
      tokenAccess: true,
      // RFC-212/RFC-305: permission-gated whole connection; access changes re-run it.
      revalidation: {
        refreshActor: true,
        cache: { kind: 'none', why: 'no frameGate — permission gate at upgrade' },
        rerunUpgradeGate: true,
      },
      helloName: () => 'memory-distill-jobs',
      pathRe: /^\/ws\/memory-distill-jobs$/,
      samplePath: '/ws/memory-distill-jobs',
      parse: () => ({ kind: 'memory-distill-jobs' }),
      broadcaster: topics.memoryDistillJobs,
      channelKeyOf: () => topics.memoryDistillJobs.key,
      // RFC-305: the upgrade uses the same explicit capabilities as HTTP. Role
      // presets may supply them, but this consumer never inspects the role.
      upgradeGate: async (actor) =>
        actor.permissions.has('memory-distill-jobs:manage') &&
        actor.permissions.has('memory:update')
          ? true
          : {
              code: 'permission-required',
              message: 'memory-distill-jobs channel requires memory-distill-jobs:manage',
            },
    },
    'scheduled-tasks': {
      kind: 'scheduled-tasks',
      tokenAccess: true,
      // RFC-212: pure in-memory decision (actor.permissions + msg.ownerUserId),
      // no cache — the stale source is the frozen permission set.
      revalidation: {
        refreshActor: true,
        cache: { kind: 'none', why: 'pure in-memory check on actor.permissions + ownerUserId' },
        rerunUpgradeGate: { na: 'no upgradeGate — this channel filters per frame' },
      },
      helloName: () => 'scheduled-tasks',
      pathRe: /^\/ws\/scheduled-tasks$/,
      samplePath: '/ws/scheduled-tasks',
      parse: () => ({ kind: 'scheduled-tasks' }),
      broadcaster: topics.scheduledTasks,
      channelKeyOf: () => topics.scheduledTasks.key,
      // RFC-159 — per-frame owner filter. Every frame carries `ownerUserId`; the
      // owner + actors with `tasks:read:all` receive it, everyone else drops. No DB
      // lookup (unlike tasks-list) since the owner rides on the message.
      frameGate: async (ctx, msg) =>
        ctx.actor.permissions.has('tasks:read:all') || msg.ownerUserId === ctx.actor.user.id,
    },
    'intent-sessions': {
      kind: 'intent-sessions',
      // RFC-247 D7 puts `intent:*` permanently out of a token's reach; the socket would be a back door to it.
      tokenAccess: false,
      // RFC-234/RFC-305: pure in-memory decision — creator or an actor with
      // `intent:audit`; canAuditIntentSessions is the single source.
      revalidation: {
        refreshActor: true,
        cache: { kind: 'none', why: 'pure in-memory check on actor permission + ownerUserId' },
        rerunUpgradeGate: { na: 'no upgradeGate — this channel filters per frame' },
      },
      helloName: () => 'intent-sessions',
      pathRe: /^\/ws\/intent-sessions$/,
      samplePath: '/ws/intent-sessions',
      parse: () => ({ kind: 'intent-sessions' }),
      broadcaster: topics.intentSessions,
      channelKeyOf: () => topics.intentSessions.key,
      frameGate: async (ctx, msg) =>
        ctx.actor.permissions.has('intent:audit') || msg.ownerUserId === ctx.actor.user.id,
    },
    'mcp-runtime-tests': {
      kind: 'mcp-runtime-tests',
      tokenAccess: true,
      revalidation: {
        refreshActor: true,
        cache: {
          kind: 'none',
          why: 'pure in-memory check on actor permission and broadcast owner context',
        },
        rerunUpgradeGate: { na: 'no upgradeGate — this channel filters per frame' },
      },
      helloName: () => 'mcp-runtime-tests',
      pathRe: /^\/ws\/mcp-runtime-tests$/,
      samplePath: '/ws/mcp-runtime-tests',
      parse: () => ({ kind: 'mcp-runtime-tests' }),
      broadcaster: topics.mcpRuntimeTests,
      channelKeyOf: () => topics.mcpRuntimeTests.key,
      frameGate: async (ctx, _msg, deliveryContext) =>
        deliveryContext?.kind === 'mcp-runtime-test-owner' &&
        deliveryContext.ownerUserId === ctx.actor.user.id,
    },
    // RFC-312 —— 在线状态。整条连接在升级时就被 `users:presence` 挡住，因此**没有 frameGate**：
    // 这一条直接消掉了"逐帧权限判定会连坐过滤控制帧"的整类问题。权限被收回时
    // rerunUpgradeGate 会关掉连接（4403），客户端据此清空 store——服务端不需要任何重同步协议。
    presence: {
      kind: 'presence',
      // RFC-312: a person's online state, not task data; a token is a machine identity.
      tokenAccess: false,
      revalidation: {
        refreshActor: true,
        cache: { kind: 'none', why: 'no frameGate — whole-connection permission gate at upgrade' },
        rerunUpgradeGate: true,
      },
      helloName: () => 'presence',
      pathRe: /^\/ws\/presence$/,
      samplePath: '/ws/presence',
      parse: () => ({ kind: 'presence' }),
      broadcaster: topics.presence,
      channelKeyOf: () => topics.presence.key,
      upgradeGate: async (actor) =>
        actor.permissions.has('users:presence')
          ? true
          : {
              code: 'permission-required',
              message: 'presence channel requires users:presence',
            },
      // 登记 + 快照都在这里，理由有二：
      //   ①presence 只统计 /ws/presence 连接，这本来就是**通道自己的事**，
      //     放进 platform/websocket/server.ts 会长出 per-channel 分支（rfc152-ws-task-channel 的 ratchet 正是防这个）；
      //   ②`onOpenExtra` 跑在升级门与 handleOpen 的 epoch 复核**之后**，
      //     满足"登记必须在完整鉴权之后"——否则升级途中被撤销的连接会制造一次假上线并挂满宽限期。
      // 取快照与发送之间**不得有 await**：否则会出现"增量先到被前端丢弃、旧快照后到"的永久陈旧。
      onOpenExtra: async (ws) => {
        installLease(ws, () => presence.connections.open(ws.data.authority))
        sendJson(ws, {
          type: 'presence.snapshot',
          online: [...presence.query.snapshot()],
        })
      },
      // RFC-312 实现门 P1 —— 复核冻结期间的 `presence.changed` 会被丢弃（见
      // `resync` 的类型注释），而 presence 是累积式增量流，丢一帧就永久
      // 错到该用户下次翻转。解冻后重发一次**全量快照**：它是幂等的、与开连接时走的是同一
      // 条 `applyPresenceSnapshot` 路径，因此不需要任何新的重放协议或客户端分支。
      resync: (ws) => {
        sendJson(ws, {
          type: 'presence.snapshot',
          online: [...presence.query.snapshot()],
        })
      },
    },
    // RFC-633 §10 —— 运行观测的统计已变。整条连接在升级时由 `tasks:read` 挡住（与读统计的 HTTP 路由同一个权限点）：
    // `observation.changed` / `.backfill` / `.lag` 只说「哪些范围换了版本」，不带数字，可见范围由每次重取自己判，
    // 所以发给通道上的每条连接；`observation.job` 带的是一个统计任务的进度，只发给正在看那个任务的账号
    // （投影把关注者随帧放在进程内上下文里，不上线）。
    // 它取代 2026-10-14 随 RFC-371 v2 退役的观测通道，路径不同（`/ws/observation`）。
    observation: {
      kind: 'observation',
      // RFC-633: a token that may read the statistics may follow their versions (the frames carry no numbers).
      tokenAccess: true,
      revalidation: {
        refreshActor: true,
        cache: {
          kind: 'none',
          why: 'pure in-memory check on the job watchers the producer attaches to each job frame',
        },
        rerunUpgradeGate: true,
      },
      helloName: () => 'observation',
      pathRe: /^\/ws\/observation$/,
      samplePath: '/ws/observation',
      parse: () => ({ kind: 'observation' }),
      broadcaster: topics.observation,
      channelKeyOf: () => topics.observation.key,
      upgradeGate: async (actor) =>
        actor.permissions.has('tasks:read')
          ? true
          : {
              code: 'permission-required',
              message: 'observation channel requires tasks:read',
            },
      frameGate: async (ctx, msg, context) => observationFrameVisible(ctx.actor, msg, context),
    },
  }
}

/**
 * RFC-633 §10 —— who receives an `/ws/observation` frame: a job frame only an account the producer
 * named as one of the job's watchers; every other frame everyone on the (already gated) channel.
 */
export function observationFrameVisible(
  actor: Actor,
  msg: ObservationWsMessage,
  context: ObservationBroadcastContext | undefined,
): boolean {
  switch (msg.type) {
    case 'observation.job':
      return context?.kind === 'observation.job-watchers' && context.userIds.has(actor.user.id)
    case 'observation.changed':
    case 'observation.backfill':
    case 'observation.lag':
      return true
    default: {
      // RFC-740: a frame type added to the union must say who receives it. Nothing publishes one from outside the
      // union; such a frame still goes to everyone on the channel, as before.
      const _exhaustive: never = msg
      void _exhaustive
      return true
    }
  }
}
