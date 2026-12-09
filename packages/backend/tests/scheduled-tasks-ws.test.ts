// RFC-159 — scheduled-tasks WS channel: per-frame owner/admin gate.
//
// Every frame carries ownerUserId; the owner + tasks:read:all admins receive it,
// everyone else drops (no DB lookup).
import { expect, test } from 'bun:test'

import type { ScheduledTaskWsMessage } from '@agent-workflow/shared'
import { buildActor, type Actor } from './helpers/auth/actor'
import { describeEachProvider } from './helpers/eachProvider'
import { WS_CHANNELS } from './helpers/realtimeWebSocketChannels'
import { testRealtimeTopics } from './helpers/realtimeTopics'

function actor(id: string, role: 'admin' | 'user' = 'user'): Actor {
  return buildActor({
    user: { id, username: id, displayName: id, role, status: 'active' },
    source: 'session',
  })
}

describeEachProvider('RFC-159 — scheduled-tasks WS frame gate', (_harness) => {
  const spec = WS_CHANNELS['scheduled-tasks']
  const gate = spec.frameGate!
  // RFC-650: a frame gate reads only the actor and its cache (no database handle).
  const ctx = (a: Actor) => ({ actor: a, cache: new Map<string, boolean>() })
  const msg: ScheduledTaskWsMessage = { type: 'scheduled.fired', id: 's1', ownerUserId: 'bob' }

  test('owner receives, stranger drops, admin receives', async () => {
    expect(await gate(ctx(actor('bob')), msg)).toBe(true)
    expect(await gate(ctx(actor('carol')), msg)).toBe(false)
    expect(await gate(ctx(actor('admin', 'admin')), msg)).toBe(true)
  })

  test('path + hello wiring', () => {
    expect(spec.pathRe.test('/ws/scheduled-tasks')).toBe(true)
    expect(spec.helloName({ kind: 'scheduled-tasks' })).toBe('scheduled-tasks')
  })

  // RFC-668 (replaces the shared-reset case): subscribers cannot leak between applications because each application
  // builds its own topic — one application's frames never reach another's subscribers, with no reset hook involved.
  test('each application owns its scheduled-task topic', () => {
    const first = testRealtimeTopics().scheduledTasks
    const second = testRealtimeTopics().scheduledTasks
    const received: ScheduledTaskWsMessage[] = []
    const stop = first.subscribe(first.key, (message) => {
      received.push(message)
    })
    expect(first.subscriberCount()).toBe(1)
    expect(second.subscriberCount()).toBe(0)

    second.publish(msg)
    expect(received).toEqual([])
    first.publish(msg)
    expect(received).toEqual([msg])

    stop()
    expect(first.subscriberCount()).toBe(0)
  })
})
