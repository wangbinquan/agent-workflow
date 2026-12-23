import { describe, expect, test } from 'bun:test'
import type { ServerWebSocket } from 'bun'

import { buildActor } from './helpers/auth/actor'
import type { DirectRequestAuthority } from '../src/modules/identity-access/public/participants'
import type { RealtimeRuntime } from '../src/modules/runtime-management/public/participants'
import { createWebSocketConnections } from '../src/platform/websocket/connections'
import {
  buildWebSocketAdapter,
  WS_CLOSE_PROVIDER_TRANSITION,
} from '../src/platform/websocket/server'
import type { WsConnectionData } from '../src/platform/websocket/registry'
import { stubIdentityAccessWs } from './helpers/identityAccessWs'
import { testChannelTable } from './helpers/realtimeWebSocketChannels'
import {
  STUB_REALTIME_CHANNELS,
  STUB_REALTIME_CREDENTIALS,
  stubRealtimeCredential,
} from './helpers/realtimeRuntime'
import { holdsSockets } from './helpers/webSocketRevalidation'

const ACTOR = buildActor({
  user: {
    id: 'ws-admission-user',
    username: 'ws-admission-user',
    displayName: 'WS Admission User',
    role: 'admin',
    status: 'active',
  },
  source: 'session',
})

const AUTHORITY = Object.freeze({}) as DirectRequestAuthority

const REALTIME: RealtimeRuntime = Object.freeze({
  channels: STUB_REALTIME_CHANNELS,
  credentials: Object.freeze({
    ...STUB_REALTIME_CREDENTIALS,
    async resolveUpgrade() {
      return {
        actor: ACTOR,
        authority: AUTHORITY,
        credential: stubRealtimeCredential({ kind: 'session', hash: 'hash', expiresAt: null }),
      }
    },
    async reresolve() {
      return null
    },
  }),
})

function createAdapter() {
  return buildWebSocketAdapter({
    credentials: REALTIME.credentials,
    channels: testChannelTable(REALTIME.channels),
    accountFence: stubIdentityAccessWs().accountFence,
    connections: createWebSocketConnections(),
  })
}

async function acceptUpgrade(adapter: ReturnType<typeof createAdapter>) {
  let data: WsConnectionData | null = null
  const result = await adapter.tryUpgrade(
    new Request('http://localhost/ws/tasks?token=session-token'),
    {
      upgrade(_request, options) {
        data = options.data
        return true
      },
    },
  )
  expect(result).toBe(true)
  if (data === null) throw new Error('upgrade did not capture websocket data')

  const closes: Array<{ code: number; reason: string }> = []
  const socket = {
    data,
    send(payload: string) {
      return payload.length
    },
    close(code: number, reason: string) {
      closes.push({ code, reason })
    },
  } as unknown as ServerWebSocket<WsConnectionData>
  return { socket, closes }
}

describe('RFC-349 provider-session WebSocket admission', () => {
  test('closed admission rejects new upgrades without invoking Bun upgrade', async () => {
    const adapter = createAdapter()
    await adapter.admission.close()
    let upgradeCalled = false

    const response = await adapter.tryUpgrade(
      new Request('http://localhost/ws/tasks?token=session-token'),
      {
        upgrade() {
          upgradeCalled = true
          return true
        },
      },
    )

    expect(upgradeCalled).toBe(false)
    expect(response).toBeInstanceOf(Response)
    expect((response as Response).status).toBe(503)
    expect(await (response as Response).json()).toEqual({
      ok: false,
      code: 'ws-admission-closed',
      message: 'websocket admission is closed for a provider transition',
    })
  })

  test('close drains tracked sockets before resolving', async () => {
    const adapter = createAdapter()
    const { socket, closes } = await acceptUpgrade(adapter)
    await adapter.handlers.open(socket)

    await adapter.admission.close()

    expect(closes).toEqual([{ code: WS_CLOSE_PROVIDER_TRANSITION, reason: 'provider-transition' }])
    expect(await holdsSockets(adapter.connections, socket)).toEqual([false])
  })

  test('close waits for an accepted upgrade that has not reached open', async () => {
    const adapter = createAdapter()
    const { socket, closes } = await acceptUpgrade(adapter)
    let drained = false
    const drain = adapter.admission.close().then(() => {
      drained = true
    })
    await Promise.resolve()
    expect(drained).toBe(false)

    await adapter.handlers.open(socket)
    await drain

    expect(drained).toBe(true)
    expect(closes).toEqual([{ code: WS_CLOSE_PROVIDER_TRANSITION, reason: 'provider-transition' }])
    expect(await holdsSockets(adapter.connections, socket)).toEqual([false])
  })

  test('reopening is allowed only after the prior live set drained', async () => {
    const adapter = createAdapter()
    await adapter.admission.close()
    adapter.admission.open()

    const { socket, closes } = await acceptUpgrade(adapter)
    await adapter.handlers.open(socket)
    expect(closes).toEqual([])
    adapter.handlers.close(socket)
    // The client's own close leaves nothing for the next transition to close.
    await adapter.admission.close()
    expect(closes).toEqual([])
  })
})

// RFC-650 — token admission is the channel declaration's `tokenAccess` (no per-channel Set in the server). The refusal
// branches had no end-to-end case; these drive the real adapter with a PAT actor.
describe('RFC-650 token admission on the adapter', () => {
  function patAdapter(purpose: 'general' | 'mcp_only') {
    const actor = buildActor({
      user: {
        id: 'ws-token-user',
        username: 'ws-token-user',
        displayName: 'WS Token User',
        role: 'admin',
        status: 'active',
      },
      source: 'pat',
      patPurpose: purpose,
    })
    const credentials = Object.freeze({
      ...STUB_REALTIME_CREDENTIALS,
      async resolveUpgrade() {
        return {
          actor,
          authority: AUTHORITY,
          credential: stubRealtimeCredential({ kind: 'pat', hash: 'hash', expiresAt: null }),
        }
      },
    })
    return buildWebSocketAdapter({
      credentials,
      channels: testChannelTable(REALTIME.channels),
      accountFence: stubIdentityAccessWs().accountFence,
      connections: createWebSocketConnections(),
    })
  }

  async function upgrade(adapter: ReturnType<typeof patAdapter>, path: string) {
    let upgraded = false
    const result = await adapter.tryUpgrade(
      new Request(`http://localhost${path}?token=pat-token`),
      {
        upgrade() {
          upgraded = true
          return true
        },
      },
    )
    return { result, upgraded }
  }

  test('a general token cannot open a channel that declares no token access (presence)', async () => {
    const { result, upgraded } = await upgrade(patAdapter('general'), '/ws/presence')
    expect(upgraded).toBe(false)
    expect((result as Response).status).toBe(403)
    expect(((await (result as Response).json()) as { code: string }).code).toBe(
      'token-forbidden-channel',
    )
  })

  test('a general token passes the token checks on a channel that declares token access (tasks)', async () => {
    const { result, upgraded } = await upgrade(patAdapter('general'), '/ws/tasks')
    expect([result, upgraded]).toEqual([true, true])
  })

  test('an MCP-only token cannot open any WebSocket', async () => {
    const { result, upgraded } = await upgrade(patAdapter('mcp_only'), '/ws/tasks')
    expect(upgraded).toBe(false)
    expect((result as Response).status).toBe(403)
    expect(((await (result as Response).json()) as { code: string }).code).toBe('token-mcp-only')
  })
})
