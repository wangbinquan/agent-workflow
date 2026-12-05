// RFC-650 — the channel table is built per channel access (runtime-management's factory); fixtures that used the old
// module-level `WS_CHANNELS` build one here.
import {
  buildRealtimeWebSocketChannels,
  type RealtimePresence,
  type RealtimeWebSocketChannelTable,
} from '../../src/modules/runtime-management/composition'
import type { RealtimeChannelAccess } from '../../src/modules/runtime-management/public/participants'
import {
  erasedSpecOf,
  type ErasedChannelSpec,
  type WsChannelKind,
} from '../../src/platform/websocket/registry'
import type { DirectRequestAuthority } from '../../src/modules/identity-access/public/participants'
import type { Actor } from './auth/actor'
import { STUB_PRESENCE } from './identityAccessWs'
import { STUB_REALTIME_CHANNELS } from './realtimeRuntime'

export function testChannelTable(
  channels: RealtimeChannelAccess = STUB_REALTIME_CHANNELS,
  presence: RealtimePresence = STUB_PRESENCE,
): RealtimeWebSocketChannelTable {
  return buildRealtimeWebSocketChannels({ channels, presence })
}

/** A table built over the stub channel access — for the static declarations (paths, hello names, gates present). */
export const WS_CHANNELS: RealtimeWebSocketChannelTable = testChannelTable()
export const WS_CHANNEL_KINDS = Object.keys(WS_CHANNELS) as readonly WsChannelKind[]

export function testSpecOf(
  kind: WsChannelKind,
  channels: RealtimeChannelAccess = STUB_REALTIME_CHANNELS,
  presence: RealtimePresence = STUB_PRESENCE,
): ErasedChannelSpec<Actor, DirectRequestAuthority> {
  return erasedSpecOf(testChannelTable(channels, presence), kind)
}
