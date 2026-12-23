// RFC-370: one deployment-selected identity adapter must cover the complete
// WebSocket lifetime, including upgrade/open revalidation and synchronous expiry.
import { testChannelTable } from './helpers/realtimeWebSocketChannels'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { expect, test } from 'bun:test'
import type { ServerWebSocket } from 'bun'
import { createIdentityAccessRuntime } from '@/modules/identity-access/composition'
import { admitDurableWorkOwner } from '@/modules/identity-access/infrastructure/local/localCredentialAdmission'
import type { WebSocketAuthenticationParticipant } from '@/modules/identity-access/public/participants'
import { buildWebSocketAdapter } from '@/platform/websocket/server'
import { createWebSocketConnections, WS_CLOSE_AUTH_REVOKED } from '@/platform/websocket/connections'
import { TASK_MEMBERS_REVALIDATION } from '@/modules/collaboration/composition'
import type { WsConnectionData } from '@/platform/websocket/registry'
import { testRealtimeTopics } from './helpers/realtimeTopics'
import { createLogger } from '@/platform/logging/logger'
import { mintOpaqueIdentity } from '@/platform/contracts/opaqueIdentity'
import { describeEachProvider } from './helpers/eachProvider'
import { composeTestProviderRealtimeRuntime } from './helpers/realtimeRuntime'

import { composeDisabledOwnerRuntimeTests } from '@/modules/resource-catalog/composition/mcpRuntimeTestPersistence'
describeEachProvider('RFC-370 selected WebSocket identity adapter', (harness) => {
  test('uses alternate credentials for upgrade, open, coalesced refresh and frame expiry', async () => {
    const { users } = tablesOf(harness.db)
    await insertOne(harness.db, users, {
      id: 'ws-adapter-user',
      username: 'ws-adapter-user',
      displayName: 'WS adapter user',
      role: 'admin',
      status: 'active',
      createdAt: 0,
      updatedAt: 0,
      schemaVersion: 1,
    })
    const identityAccess = createIdentityAccessRuntime({
      runtimeTests: composeDisabledOwnerRuntimeTests(),
      db: harness.db,
    })
    const identity = await admitDurableWorkOwner(identityAccess, 'ws-adapter-user')
    if (identity === null) throw new Error('fixture identity missing')
    const reference = mintOpaqueIdentity<'websocket-credential'>()
    let expiresAt: number | null = null
    let resolutions = 0
    let release!: () => void
    const barrier = new Promise<void>((resolve) => {
      release = resolve
    })
    const credentials: WebSocketAuthenticationParticipant = {
      async resolveUpgrade(request) {
        expect(new URL(request.url).searchParams.has('token')).toBe(false)
        if (request.header('X-Fixture-Identity') !== 'fixture-subject') {
          return { actor: null, authority: null, credential: reference }
        }
        await barrier
        return { ...identity, credential: reference }
      },
      async reresolve(credential) {
        expect(credential).toBe(reference)
        resolutions += 1
        return identity
      },
      revalidationKey(credential) {
        expect(credential).toBe(reference)
        return 'fixture-subject:fixture-1'
      },
      expiresAt(credential) {
        expect(credential).toBe(reference)
        return expiresAt
      },
    }
    const realtime = composeTestProviderRealtimeRuntime({
      binding: harness.applicationBinding,
      neutralDb: harness.db,
      identityAccess,
    })
    const log = createLogger('rfc370-ws-fixture')
    const connections = createWebSocketConnections({ log })
    // RFC-668: the table subscribes on these topics; the case publishes presence on the same set.
    const topics = testRealtimeTopics()
    const adapter = buildWebSocketAdapter({
      credentials,
      channels: testChannelTable(
        realtime.channels,
        {
          connections: identityAccess.presenceConnections,
          query: identityAccess.presenceQuery,
        },
        topics,
      ),
      accountFence: identityAccess.accountFence,
      connections,
    })
    const sockets: ServerWebSocket<WsConnectionData>[] = []
    const request = () =>
      new Request('http://localhost/ws/presence', {
        headers: { 'X-Fixture-Identity': 'fixture-subject' },
      })
    async function upgrade() {
      let data: WsConnectionData | undefined
      expect(
        await adapter.tryUpgrade(request(), {
          upgrade(_request, options) {
            data = options.data
            return true
          },
        }),
      ).toBe(true)
      if (data === undefined) throw new Error('upgrade did not receive connection data')
      const sent: string[] = []
      const closed: number[] = []
      const socket = {
        data,
        send(payload: string) {
          sent.push(payload)
          return payload.length
        },
        close(code: number) {
          closed.push(code)
        },
      } as unknown as ServerWebSocket<WsConnectionData>
      sockets.push(socket)
      return { socket, sent, closed }
    }
    try {
      let settled = false
      const firstPending = upgrade().then((connection) => {
        settled = true
        return connection
      })
      await Promise.resolve()
      expect(settled).toBe(false)
      release()
      const first = await firstPending
      // Advance the existing epoch between upgrade and open. Open must use
      // this same adapter, before subscribing or registering presence.
      await connections.revalidation.revokedAndWait(TASK_MEMBERS_REVALIDATION)
      await adapter.handlers.open(first.socket)
      expect(resolutions).toBe(1)
      expect(first.sent.some((frame) => JSON.parse(frame).type === 'presence.snapshot')).toBe(true)
      const second = await upgrade()
      await adapter.handlers.open(second.socket)
      await connections.revalidation.revokedAndWait(TASK_MEMBERS_REVALIDATION)
      // Both were frozen, refreshed by one resolution and thawed.
      for (const { socket, closed } of [first, second]) {
        expect(socket.data.revalidating).toBe(false)
        expect(closed).toEqual([])
      }
      expect(resolutions).toBe(2)

      const beforeExpiry = first.sent.length
      expiresAt = Date.now() - 1
      topics.presence.publish({
        type: 'presence.changed',
        changes: [{ userId: 'ws-adapter-user', online: true }],
      })
      expect(first.sent).toHaveLength(beforeExpiry)
      expect(first.closed).toEqual([WS_CLOSE_AUTH_REVOKED])
      expect(second.closed).toEqual([WS_CLOSE_AUTH_REVOKED])
      expect(resolutions).toBe(2)
      const rejected = await adapter.tryUpgrade(new Request('http://localhost/ws/presence'), {
        upgrade() {
          throw new Error('missing fixture identity must not upgrade')
        },
      })
      expect(rejected).toBeInstanceOf(Response)
      expect((rejected as Response).status).toBe(401)
    } finally {
      release()
      for (const socket of sockets) adapter.handlers.close(socket)
      identityAccess.shutdown()
    }
  })
})
