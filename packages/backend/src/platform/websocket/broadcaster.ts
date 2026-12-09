// Process-local pub/sub for WebSocket fan-out. Synchronous + best-effort: a slow consumer doesn't block other consumers. A
// single daemon process means no cross-process bus is needed.
//
// RFC-668 (RFC-294 S18 step 1) — platform keeps the mechanism only: the keyed fan-out and the two topic shapes. A channel's
// key, its message and delivery-context types and its instance belong to the channel's owner; the composition root
// builds one topic per channel per daemon application (`bootstrap/realtimeTopics.ts`) and hands the same instance to the
// owner's publishers and to the channel table. The task and tasks-list singletons below are S18 step 2's.

import { createLogger } from '@/platform/logging/logger'

const log = createLogger('ws.broadcaster')

export type ChannelKey = string

type Listener<M, C> = (msg: M, context: C | undefined) => void

class TypedBroadcaster<M, C = never> {
  private subs = new Map<ChannelKey, Set<Listener<M, C>>>()

  subscribe(channel: ChannelKey, listener: Listener<M, C>): () => void {
    let set = this.subs.get(channel)
    if (set === undefined) {
      set = new Set()
      this.subs.set(channel, set)
    }
    set.add(listener)
    return () => {
      const s = this.subs.get(channel)
      if (s === undefined) return
      s.delete(listener)
      if (s.size === 0) this.subs.delete(channel)
    }
  }

  broadcast(channel: ChannelKey, msg: M, context?: C): void {
    const set = this.subs.get(channel)
    if (set === undefined) return
    for (const listener of set) {
      try {
        listener(msg, context)
      } catch (err) {
        log.warn('listener threw', {
          channel,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
  }

  /** Test helper. */
  subscriberCount(channel: ChannelKey): number {
    return this.subs.get(channel)?.size ?? 0
  }

  /** Test helper. */
  reset(): void {
    this.subs.clear()
  }
}

/**
 * RFC-668 — one channel's topic with a fixed key. Publishers only `publish`; the channel table subscribes under `key`
 * (its `channelKeyOf` returns `topic.key`), so neither side names a key the other could drift from.
 */
export class RealtimeTopic<M, C = never> {
  readonly #broadcaster = new TypedBroadcaster<M, C>()

  constructor(readonly key: ChannelKey) {}

  /** Synchronous delivery to every subscriber; a throwing subscriber is logged and the rest still receive. */
  publish(msg: M, context?: C): void {
    this.#broadcaster.broadcast(this.key, msg, context)
  }

  subscribe(channel: ChannelKey, listener: Listener<M, C>): () => void {
    return this.#broadcaster.subscribe(channel, listener)
  }

  /** Test helper. */
  subscriberCount(): number {
    return this.#broadcaster.subscriberCount(this.key)
  }
}

/** RFC-668 — a parameterized channel's topic (one key per member, e.g. one import batch). */
export class RealtimeTopicFamily<M, C = never> {
  readonly #broadcaster = new TypedBroadcaster<M, C>()

  constructor(readonly keyOf: (member: string) => ChannelKey) {}

  publish(member: string, msg: M, context?: C): void {
    this.#broadcaster.broadcast(this.keyOf(member), msg, context)
  }

  subscribe(channel: ChannelKey, listener: Listener<M, C>): () => void {
    return this.#broadcaster.subscribe(channel, listener)
  }

  /** Test helper. */
  subscriberCount(member: string): number {
    return this.#broadcaster.subscriberCount(this.keyOf(member))
  }
}

// -----------------------------------------------------------------------------
// S18 step 2 — the task and tasks-list channels are still module-level singletons.
// -----------------------------------------------------------------------------

export const TASK_CHANNEL = (taskId: string): ChannelKey => `task:${taskId}`
export const TASKS_LIST_CHANNEL: ChannelKey = 'tasks-list'

import type { TaskWsMessage, TasksListWsMessage } from '@agent-workflow/shared'

export interface TaskMembersChangedAudienceContext {
  kind: 'task.members-changed-audience'
  taskId: string
  /** Union of the before/after owner + collaborator audiences. */
  visibleUserIds: ReadonlySet<string>
}

export interface TaskDeletedAudienceContext {
  kind: 'task.deleted-audience'
  taskId: string
  /** Owner + collaborators frozen before the task row disappears. */
  visibleUserIds: ReadonlySet<string>
}

/** RFC-330 —— employee case owner / members changed; before ∪ after audience. */
export interface EmployeeCaseMembersChangedAudienceContext {
  kind: 'employee-case.members-changed-audience'
  caseId: string
  visibleUserIds: ReadonlySet<string>
}

export type TasksListBroadcastContext =
  | TaskMembersChangedAudienceContext
  | TaskDeletedAudienceContext
  | EmployeeCaseMembersChangedAudienceContext

export const taskBroadcaster = new TypedBroadcaster<TaskWsMessage>()
export const tasksListBroadcaster = new TypedBroadcaster<
  TasksListWsMessage,
  TasksListBroadcastContext
>()

/** Reset the two remaining module-level broadcasters — only used in tests between cases (S18 step 2 removes it). */
export function resetBroadcastersForTests(): void {
  taskBroadcaster.reset()
  tasksListBroadcaster.reset()
}
