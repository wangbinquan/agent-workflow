// RFC-650 — the channel table is built per channel access (runtime-management's factory); fixtures that used the old
// module-level `WS_CHANNELS` build one here.
// RFC-668 — and over the topics it subscribes on: a case that publishes hands the table the same set it publishes on
// (a fresh set by default, so nothing leaks between cases). RFC-671: the channel kinds are the table's catalog.
import {
  buildRealtimeWebSocketChannels,
  type RealtimeWebSocketTopics,
} from '../../src/modules/runtime-management/composition'
import type { RealtimePresence } from '../../src/modules/runtime-management/application/ports/realtimePresence'
import type { RealtimeWebSocketChannelTable } from '../../src/modules/runtime-management/infrastructure/realtimeWebSocketChannels'
import type { RealtimeChannelAccess } from '../../src/modules/runtime-management/public/participants'
import { erasedSpecOf, type ErasedChannelSpec } from '../../src/platform/websocket/registry'
import type { DirectRequestAuthority } from '../../src/modules/identity-access/public/participants'
import type { Actor } from './auth/actor'
import { STUB_PRESENCE } from './identityAccessWs'
import { STUB_REALTIME_CHANNELS } from './realtimeRuntime'
import { testRealtimeTopics } from './realtimeTopics'

/** The channel kinds, in path match order: the keys of the table. */
export type RealtimeChannelKind = keyof RealtimeWebSocketChannelTable

/** The path parameters a connection of one of the channel kinds carries: what the table's `parse` hands back. */
export type RealtimeChannelParams = NonNullable<
  ReturnType<RealtimeWebSocketChannelTable[RealtimeChannelKind]['parse']>
>

export function testChannelTable(
  channels: RealtimeChannelAccess = STUB_REALTIME_CHANNELS,
  presence: RealtimePresence = STUB_PRESENCE,
  topics: RealtimeWebSocketTopics = testRealtimeTopics(),
): RealtimeWebSocketChannelTable {
  return buildRealtimeWebSocketChannels({ channels, presence, topics })
}

/** A table built over the stub channel access — for the static declarations (paths, hello names, gates present). */
export const WS_CHANNELS: RealtimeWebSocketChannelTable = testChannelTable()
export const WS_CHANNEL_KINDS = Object.keys(WS_CHANNELS) as readonly RealtimeChannelKind[]

export function testSpecOf(
  kind: RealtimeChannelKind,
  channels: RealtimeChannelAccess = STUB_REALTIME_CHANNELS,
  presence: RealtimePresence = STUB_PRESENCE,
  topics: RealtimeWebSocketTopics = testRealtimeTopics(),
): ErasedChannelSpec<Actor, DirectRequestAuthority> {
  return erasedSpecOf(testChannelTable(channels, presence, topics), kind)
}
