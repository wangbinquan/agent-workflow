// RFC-395 II-pre：用户夹具改接生产 identity-access 运行时，保留原用例意图。
// RFC-212 PR-2 — revalidation behaviour (AC-1 … AC-4b, AC-8, T6 ratchet).
//
// Drives a connections instance's `revalidateAll` (RFC-649) directly against a real in-memory DB with
// fake sockets that record close(code, reason) and expose their mutable
// `ws.data.actor`. That keeps the auth logic deterministic — no Bun.serve
// timing — while still exercising the real gates (taskVisibleTo, aclBypassShortCircuit
// reads ws.data.actor per frame) and the real credential re-resolution.
//
// The end-to-end wire path (a live socket actually closing with code 4401/4403)
// rides on the existing real-server WS suites once the frame path is unchanged;
// this file owns the decision logic. See design/RFC-212 §7.

import { taskFixture, workflowFixture } from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { beforeEach, describe, expect, test } from 'bun:test'
import type { ServerWebSocket } from 'bun'
import { eq } from 'drizzle-orm'
import { resolve } from 'node:path'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { createLogger } from '../src/platform/logging/logger'
import { createSession, revokeSession } from './helpers/auth/sessionStore'
import { createInMemoryDb } from './helpers/sqliteDatabase'
import type { DbClient } from '../src/platform/persistence/sqlite/databaseClient'
import { createUser, disableUser, patchUser } from './helpers/userFixture'

import {
  AUTHORITY_REVALIDATION,
  createWebSocketConnections,
  WS_CLOSE_AUTH_REVOKED,
  WS_CLOSE_NOT_VISIBLE,
  type WebSocketConnections,
} from '../src/platform/websocket/connections'
// RFC-719: the owners' revalidation triggers (resource-catalog's ACL trigger, collaboration's membership trigger).
import { RESOURCE_ACL_REVALIDATION } from '../src/modules/resource-catalog/composition/resourceAcl'
import { TASK_MEMBERS_REVALIDATION } from '../src/modules/collaboration/composition'
import type { WsConnectionData, WsCredential } from '../src/platform/websocket/registry'
import type { RealtimeChannelParams } from '../src/modules/runtime-management/infrastructure/realtimeWebSocketChannels'
import { testSpecOf } from './helpers/realtimeWebSocketChannels'
import type { Actor } from './helpers/auth/actor'
import { createIdentityAccessRuntime } from '../src/modules/identity-access/composition'
import {
  admitWsIdentity,
  stubIdentityAccessWs,
  TEST_DIRECT_AUTHORITY,
  type IdentityAccessWsFixture,
} from './helpers/identityAccessWs'

import type { DirectRequestAuthority } from '../src/modules/identity-access/public/participants'
import type { RealtimeRuntime } from '../src/modules/runtime-management/public/participants'
import { composeTestSqliteRealtimeRuntime } from './helpers/realtimeRuntime'

import { composeDisabledOwnerRuntimeTests } from '@/modules/resource-catalog/composition/mcpRuntimeTestPersistence'
const log = createLogger('test')
// RFC-649: one connection instance per case (the daemon builds one per application), so no reset is needed.
let connections: WebSocketConnections = createWebSocketConnections({ log })

type TestConnectionData = WsConnectionData<Actor, DirectRequestAuthority>

interface FakeWs {
  ws: ServerWebSocket<TestConnectionData>
  closes: Array<{ code: number; reason: string }>
  sent: unknown[]
  events: string[]
}

const identityByActor = new WeakMap<
  Actor,
  {
    readonly authority: DirectRequestAuthority
    readonly identityAccess: IdentityAccessWsFixture
    readonly realtime: RealtimeRuntime
  }
>()

function fakeConn(
  actor: Actor,
  credential: WsCredential,
  channel: RealtimeChannelParams,
  realtime?: RealtimeRuntime,
): FakeWs {
  const closes: Array<{ code: number; reason: string }> = []
  const sent: unknown[] = []
  const events: string[] = []
  const storedIdentity = identityByActor.get(actor)
  const identity = storedIdentity ?? {
    authority: TEST_DIRECT_AUTHORITY,
    identityAccess: stubIdentityAccessWs(actor.authorityRevision ?? 0),
  }
  const selectedRealtime = realtime ?? storedIdentity?.realtime
  if (selectedRealtime === undefined) {
    throw new Error('realtime-runtime-not-composed-for-test-connection')
  }
  const data: TestConnectionData = {
    channel,
    spec: testSpecOf(channel.kind, selectedRealtime.channels, identity.identityAccess.presence),
    lifecycle: connections,
    actor,
    authority: identity.authority,
    accountFence: identity.identityAccess.accountFence,
    credentials: selectedRealtime.credentials,
    credential,
    closing: false,
    revalidating: false,
    upgradeEpoch: 0,
    unsubscribe: () => {},
    visibilityCache: new Map(),
  }
  const ws = {
    data,
    send(payload: string) {
      const frame = JSON.parse(payload) as { type?: string }
      sent.push(frame)
      events.push(`send:${frame.type ?? 'unknown'}`)
      return payload.length
    },
    close(code: number, reason: string) {
      closes.push({ code, reason })
      events.push(`close:${code}`)
    },
  } as unknown as ServerWebSocket<TestConnectionData>
  return { ws, closes, sent, events }
}

async function seedUser(
  db: DbClient,
  username: string,
  role: 'admin' | 'user',
): Promise<{ id: string; actor: Actor; credential: WsCredential; token: string }> {
  const user = await createUser(db, {
    username,
    displayName: username,
    role,
    password: 'longEnoughPassword',
  })
  const { token } = await createSession({ db, userId: user.id })
  const identityAccessRuntime = createIdentityAccessRuntime({
    runtimeTests: composeDisabledOwnerRuntimeTests(),
    db,
  })
  const identity = await admitWsIdentity(identityAccessRuntime, user.id)
  const actor = identity.actor
  const realtime = composeTestSqliteRealtimeRuntime({ db, identityAccess: identityAccessRuntime })
  identityByActor.set(actor, { ...identity, realtime })
  // RFC-647: the credential is a handle the same local adapter issued at upgrade.
  const { credential } = await realtime.credentials.resolveUpgrade({
    url: `http://localhost/ws/workflows?token=${encodeURIComponent(token)}`,
    header: () => null,
  })
  return { id: user.id, actor, credential, token }
}

async function seedTask(db: DbClient, ownerUserId: string): Promise<string> {
  const workflowId = `wf_${ownerUserId}`
  await workflowFixture(db, {
    id: workflowId,
    name: 'wf',
    definition: '{}',
    createdAt: 0,
    updatedAt: 0,
  })
  const taskId = `task_${ownerUserId}`
  await taskFixture(db, {
    id: taskId,
    name: 't',
    workflowId,
    workflowSnapshot: '{}',
    repoPath: '/r',
    worktreePath: '/w',
    baseBranch: 'main',
    branch: 'b',
    status: 'running',
    inputs: '{}',
    startedAt: Date.now(),
    ownerUserId,
  })
  return taskId
}

beforeEach(() => {
  connections = createWebSocketConnections({ log })
})

describe('RFC-338 revalidation load containment', () => {
  test('one pass resolves a shared credential once while refreshing every connection', async () => {
    const db = createInMemoryDb()
    const user = await seedUser(db, 'shared-credential', 'user')
    const composed = identityByActor.get(user.actor)?.realtime
    if (composed === undefined) throw new Error('test realtime runtime was not composed')
    let resolutions = 0
    const realtime: RealtimeRuntime = Object.freeze({
      channels: composed.channels,
      credentials: Object.freeze({
        ...composed.credentials,
        async reresolve(credential: WsCredential, now?: number) {
          resolutions += 1
          return await composed.credentials.reresolve(credential, now)
        },
      }),
    })
    const first = fakeConn(user.actor, user.credential, { kind: 'tasks-list' }, realtime)
    const second = fakeConn(user.actor, user.credential, { kind: 'tasks-list' }, realtime)
    connections.track(first.ws)
    connections.track(second.ws)

    const stats = await connections.revalidateAll(TASK_MEMBERS_REVALIDATION)

    expect(resolutions).toBe(1)
    expect(stats).toEqual({ scanned: 2, closedAuth: 0, closedGate: 0, refreshed: 2 })
    expect(first.ws.data.actor.user.id).toBe(user.id)
    expect(second.ws.data.actor.user.id).toBe(user.id)
  })
})

describe('RFC-212 AC-1 — task member removal closes the task socket', () => {
  test('member sees the task before removal, socket closes 4403 after (positive control included)', async () => {
    const db = createInMemoryDb()
    const owner = await seedUser(db, 'owner', 'user')
    const member = await seedUser(db, 'member', 'user')
    const taskId = await seedTask(db, owner.id)
    const { taskCollaborators } = tablesOf(db)
    await insertOne(db, taskCollaborators, {
      taskId,
      userId: member.id,
      role: 'collaborator',
      addedBy: owner.id,
      addedAt: Date.now(),
    })

    const conn = fakeConn(member.actor, member.credential, { kind: 'task', taskId })
    connections.track(conn.ws)

    // Positive control: while a member, revalidation keeps the socket open.
    const before = await connections.revalidateAll(TASK_MEMBERS_REVALIDATION)
    expect(conn.closes).toEqual([])
    expect(before.refreshed).toBe(1)
    expect(before.closedGate).toBe(0)

    // Remove the member (owner keeps the task), then revalidate. Remove via a
    // direct DB write, NOT the service — updateTaskMembers fires its own
    // fire-and-forget trigger, which would race this deterministic assertion.
    // (That the service DOES fire the trigger is covered by the T6 ratchet and
    // the AC-1-via-service end-to-end note below.)
    await db.delete(taskCollaborators).where(eq(taskCollaborators.taskId, taskId))
    const after = await connections.revalidateAll(TASK_MEMBERS_REVALIDATION)
    expect(conn.closes).toEqual([{ code: WS_CLOSE_NOT_VISIBLE, reason: 'task-not-visible' }])
    expect(after.closedGate).toBe(1)
    // Closed connections are untracked, so a second pass sees nothing.
    expect(connections.live()).toEqual([])
  })
})

describe('RFC-212 AC-2 — demotion refreshes the actor (admin short-circuit + permission set)', () => {
  test('a demoted admin loses tasks:read:all: task socket for a foreign task closes', async () => {
    const db = createInMemoryDb()
    const owner = await seedUser(db, 'owner', 'user')
    const admin = await seedUser(db, 'root', 'admin')
    // A second admin so demoting the first is not blocked by last-admin protection.
    await seedUser(db, 'root2', 'admin')
    const taskId = await seedTask(db, owner.id)

    // The admin can see a task it does not own via tasks:read:all.
    const conn = fakeConn(admin.actor, admin.credential, { kind: 'task', taskId })
    connections.track(conn.ws)
    // RFC-719: the dead `user-patched` reason is gone; a demotion reaches live sockets as the targeted authority pass.
    const before = await connections.revalidateAll(AUTHORITY_REVALIDATION, Date.now(), {
      userId: admin.id,
      revision: 0,
    })
    expect(conn.closes).toEqual([])
    // White-box: the actor object was replaced (not merely mutated in place).
    expect(conn.ws.data.actor).not.toBe(admin.actor)
    expect(conn.ws.data.actor.user.role).toBe('admin')
    expect(before.refreshed).toBe(1)

    // Demote to user via the real Web-UI path.
    await patchUser(db, admin.id, {
      access: { role: 'user', additionalPermissions: [], expectedRevision: 0 },
    })
    await connections.revalidateAll(AUTHORITY_REVALIDATION, Date.now(), {
      userId: admin.id,
      revision: 1,
    })
    expect(conn.ws.data.actor.user.role).toBe('user')
    expect(conn.ws.data.actor.permissions.has('tasks:read:all')).toBe(false)
    expect(conn.closes).toEqual([{ code: WS_CLOSE_NOT_VISIBLE, reason: 'task-not-visible' }])
  })
})

describe('RFC-212 AC-3 — revoked / disabled credentials close with 4401', () => {
  test('revoking the session closes the socket regardless of channel', async () => {
    const db = createInMemoryDb()
    const user = await seedUser(db, 'alice', 'user')
    const conn = fakeConn(user.actor, user.credential, { kind: 'workflows' })
    connections.track(conn.ws)

    const { userSessions } = tablesOf(db)
    await revokeSession(db, (await db.select().from(userSessions).limit(1))[0]!.id)
    await connections.revalidateAll({ reason: 'session-revoked' })
    expect(conn.closes).toEqual([{ code: WS_CLOSE_AUTH_REVOKED, reason: 'auth-revoked' }])
  })

  test('disabling the user closes even a silent socket (no frame required)', async () => {
    const db = createInMemoryDb()
    const admin = await seedUser(db, 'root', 'admin')
    const victim = await seedUser(db, 'victim', 'user')
    const conn = fakeConn(victim.actor, victim.credential, { kind: 'memories' })
    connections.track(conn.ws)

    await disableUser(db, victim.id, Date.now(), admin.id)
    // RFC-719: disabling revokes the user's sessions; identity-access labels that pass `sessions-revoked-bulk`.
    await connections.revalidateAll({ reason: 'sessions-revoked-bulk' })
    expect(conn.closes).toEqual([{ code: WS_CLOSE_AUTH_REVOKED, reason: 'auth-revoked' }])
  })
})

describe('RFC-324 —— 授权面变更要通知客户端让 ACL 判定失效', () => {
  test('resource-acl-changed 给每条活连接发一帧；不关连接、不发 authority.changed', async () => {
    const db = createInMemoryDb()
    const alice = await seedUser(db, 'acl-alice', 'user')
    const bob = await seedUser(db, 'acl-bob', 'user')
    const aliceConn = fakeConn(alice.actor, alice.credential, { kind: 'workflows' })
    const bobConn = fakeConn(bob.actor, bob.credential, { kind: 'memories' })
    connections.track(aliceConn.ws)
    connections.track(bobConn.ws)

    const stats = await connections.revalidateAll(RESOURCE_ACL_REVALIDATION)

    expect(stats).toMatchObject({ scanned: 2, refreshed: 2, closedAuth: 0, closedGate: 0 })
    // 这一帧是「降档后不刷新页面也切只读」的唯一信号：重扫本身只回答「这条连接还能
    // 不能留着」，而 write → read 的人仍然看得见，重扫对他什么也不做。
    expect(aliceConn.sent).toEqual([{ type: 'resource-acl.changed' }])
    expect(bobConn.sent, '与频道无关：任何页面都可能正拿着一份 ACL 判定').toEqual([
      { type: 'resource-acl.changed' },
    ])
    expect(aliceConn.closes, '授权面变更不该关任何连接——降档的人仍然看得见').toEqual([])
    expect(bobConn.closes).toEqual([])
  })

  test('其它 reason 不发这一帧（避免变成"什么都刷一遍"的广播）', async () => {
    const db = createInMemoryDb()
    const alice = await seedUser(db, 'acl-quiet', 'user')
    const conn = fakeConn(alice.actor, alice.credential, { kind: 'workflows' })
    connections.track(conn.ws)

    await connections.revalidateAll(TASK_MEMBERS_REVALIDATION)
    expect(conn.sent).toEqual([])
  })
})

describe('RFC-305 targeted authority refresh', () => {
  test('refreshes only the changed subject and emits a revision-only control frame', async () => {
    const db = createInMemoryDb()
    const alice = await seedUser(db, 'target-alice', 'user')
    const bob = await seedUser(db, 'other-bob', 'user')
    const aliceConn = fakeConn(alice.actor, alice.credential, { kind: 'workflows' })
    const bobConn = fakeConn(bob.actor, bob.credential, { kind: 'workflows' })
    connections.track(aliceConn.ws)
    connections.track(bobConn.ws)
    db.$client.query('UPDATE users SET access_revision = 1 WHERE id = ?').run(alice.id)
    db.$client
      .query(
        'INSERT INTO user_permission_grants ' +
          '(user_id, permission, granted_by_user_id, granted_at) VALUES (?, ?, ?, ?)',
      )
      .run(alice.id, 'scripts:author', bob.id, 1)

    const stats = await connections.revalidateAll(AUTHORITY_REVALIDATION, Date.now(), {
      userId: alice.id,
      revision: 1,
    })

    expect(stats).toMatchObject({ scanned: 1, refreshed: 1 })
    expect(aliceConn.ws.data.actor.authorityRevision).toBe(1)
    expect(aliceConn.ws.data.actor.permissions.has('scripts:author')).toBe(true)
    expect(aliceConn.sent).toEqual([{ type: 'authority.changed', revision: 1 }])
    expect(bobConn.ws.data.actor.authorityRevision).toBe(0)
    expect(bobConn.sent).toEqual([])
  })

  test('emits authority.changed before a revoked channel gate closes with 4403', async () => {
    const db = createInMemoryDb()
    const target = await seedUser(db, 'gate-revoked-admin', 'admin')
    const conn = fakeConn(target.actor, target.credential, { kind: 'memory-distill-jobs' })
    connections.track(conn.ws)

    db.$client
      .query("UPDATE users SET role = 'user', access_revision = 1 WHERE id = ?")
      .run(target.id)
    const stats = await connections.revalidateAll(AUTHORITY_REVALIDATION, Date.now(), {
      userId: target.id,
      revision: 1,
    })

    expect(conn.sent).toEqual([{ type: 'authority.changed', revision: 1 }])
    expect(conn.closes).toEqual([{ code: WS_CLOSE_NOT_VISIBLE, reason: 'permission-required' }])
    expect(conn.events).toEqual(['send:authority.changed', `close:${WS_CLOSE_NOT_VISIBLE}`])
    expect(stats).toMatchObject({ scanned: 1, refreshed: 1, closedGate: 1 })
  })

  test('fails closed and reports a catastrophic targeted refresh failure', async () => {
    const db = createInMemoryDb()
    const alice = await seedUser(db, 'target-failure', 'user')
    const conn = fakeConn(alice.actor, alice.credential, {
      kind: 'invalid-test-channel',
    } as unknown as RealtimeChannelParams)
    connections.track(conn.ws)
    const observed = new Promise<unknown>((resolveFailure) => {
      connections.revalidation.authorityChanged(alice.id, 0, resolveFailure)
    })

    await expect(observed).resolves.toMatchObject({ message: expect.any(String) })
    expect(conn.closes).toEqual([
      { code: WS_CLOSE_AUTH_REVOKED, reason: 'auth-revalidation-failed' },
    ])
  })
})

describe('RFC-212 AC-4 — cache handling by channel kind', () => {
  test('AC-4a: a caching channel has its visibility cache cleared on revalidation', async () => {
    const db = createInMemoryDb()
    const user = await seedUser(db, 'alice', 'user')
    const conn = fakeConn(user.actor, user.credential, { kind: 'workflows' })
    conn.ws.data.visibilityCache.set('wf:stale', true)
    connections.track(conn.ws)

    await connections.revalidateAll(RESOURCE_ACL_REVALIDATION)
    expect(conn.ws.data.visibilityCache.size).toBe(0)
    expect(conn.closes).toEqual([])
  })

  test('AC-4b: an uncached channel is not closed and keeps working via the fresh actor', async () => {
    const db = createInMemoryDb()
    const user = await seedUser(db, 'alice', 'user')
    const conn = fakeConn(user.actor, user.credential, { kind: 'scheduled-tasks' })
    connections.track(conn.ws)

    const stats = await connections.revalidateAll(RESOURCE_ACL_REVALIDATION)
    expect(conn.closes).toEqual([])
    expect(stats.refreshed).toBe(1)
    // Cache stays empty (nothing to clear) — the actor is what got refreshed.
    expect(conn.ws.data.visibilityCache.size).toBe(0)
  })
})

describe('RFC-212 AC-8 — revalidation does not write last_used_at', () => {
  test('a full rescan touches no user_sessions row', async () => {
    const db = createInMemoryDb()
    const user = await seedUser(db, 'alice', 'user')
    const conn = fakeConn(user.actor, user.credential, { kind: 'workflows' })
    connections.track(conn.ws)
    const { userSessions } = tablesOf(db)
    const before = (await db.select().from(userSessions).limit(1))[0]!.lastUsedAt

    await connections.revalidateAll(RESOURCE_ACL_REVALIDATION, before + 60_000)
    expect((await db.select().from(userSessions).limit(1))[0]!.lastUsedAt).toBe(before)
  })
})

describe('RFC-212 T6 — write-surface ratchet', () => {
  // The audit's lesson: a function-body-level check ("this function calls
  // triggerRevalidation") is coarser than the bug (patchUser calling it only in
  // its role branch). Assert at the WRITE surface instead: any function that
  // narrows a credential/authorization must fire the trigger.
  const SRC = resolve(import.meta.dir, '..', 'src')

  function fnBodyContaining(file: string, marker: RegExp): { body: string; found: boolean } {
    const text = readFileSync(file, 'utf8')
    const idx = text.search(marker)
    if (idx < 0) return { body: '', found: false }
    // marker matches the function signature itself; slice to the next export.
    const after = text.slice(idx)
    const next = after.indexOf('\nexport ', 1)
    return { body: after.slice(0, next < 0 ? undefined : next), found: true }
  }

  test('every credential/authorization write point announces itself after its write', () => {
    // Anchor each on the FUNCTION SIGNATURE, not on a statement shape. RFC-649: the write points call the port they
    // were handed (no process-wide trigger is left); bootstrap binds each port to the application's connections.
    const points: Array<{ file: string; marker: RegExp; reason: string; call: string }> = [
      {
        // RFC-674: the membership use case moved into collaboration's application.
        file: 'modules/collaboration/application/taskMembership.ts',
        marker: /export async function updateTaskMembers\(/,
        reason: 'task-members-changed',
        call: 'await realtime.membersChanged()',
      },
      {
        // The notification belongs to the ACL write itself, not to one of its
        // callers. Anchoring on `composeResourceAclOperationApplication` used to
        // leave the mounts that call `updateResourceAcl` directly (digital
        // employee, development config, capability template) unguarded — and
        // they did stop notifying when RFC-345 cut them over.
        file: 'modules/resource-catalog/composition/resourceAcl.ts',
        marker: /export function updateResourceAcl\(/,
        reason: 'resource-acl-changed',
        call: 'options.notice.aclChanged()',
      },
      {
        file: 'modules/resource-catalog/composition/resourceAcl.ts',
        marker: /export function composeOwnedResourceAclEndpoints\(/,
        reason: 'resource-acl-changed',
        call: 'aclChangeNotice.aclChanged()',
      },
      {
        file: 'bootstrap/daemonApplication.ts',
        marker: /export async function composeDaemonApplication</,
        reason: 'resource-acl-changed',
        call: 'realtimeRevalidation.revoked(RESOURCE_ACL_REVALIDATION)',
      },
      {
        file: 'bootstrap/daemonApplication.ts',
        marker: /export async function composeDaemonApplication</,
        reason: 'task-members-changed',
        call: 'realtimeRevalidation.revokedAndWait(TASK_MEMBERS_REVALIDATION)',
      },
      {
        file: 'bootstrap/daemonModules/scheduledTasks.ts',
        marker: /export function composeDaemonScheduledTaskModules\(/,
        reason: 'resource-acl-changed',
        call: 'input.revalidation.revoked(RESOURCE_ACL_REVALIDATION)',
      },
    ]
    const offenders: string[] = []
    for (const p of points) {
      const { body, found } = fnBodyContaining(resolve(SRC, p.file), p.marker)
      if (!found) {
        offenders.push(`${p.file}: write surface for '${p.reason}' not found (marker moved?)`)
        continue
      }
      if (!body.includes(p.call)) {
        offenders.push(`${p.file}: '${p.reason}' write point does not call ${p.call}`)
      }
    }
    expect(offenders).toEqual([])
  })

  test('no other function writes users.role/status without firing the trigger', () => {
    // Catch a NEW write point: scan every service/auth source for a
    // `db.update(users).set(` that assigns role or status, and require its
    // enclosing function to trigger. Frozen allowlist = 0.
    const roots = ['services', 'auth']
    const offenders: string[] = []
    for (const root of roots) {
      const dir = resolve(SRC, root)
      // RFC-638: `src/services/` no longer holds any source and a clean checkout has no such directory.
      if (!existsSync(dir)) continue
      for (const name of readdirSync(dir)) {
        if (!name.endsWith('.ts')) continue
        const text = readFileSync(resolve(dir, name), 'utf8')
        const re = /update\(users\)\.set\(([\s\S]{0,120}?)\)/g
        let m: RegExpExecArray | null
        while ((m = re.exec(text)) !== null) {
          const setBlock = m[1]!
          const setsAuth = /\b(role|status)\b/.test(setBlock)
          if (!setsAuth) continue
          // WIDENING writes (reactivate → status:'active') can only GRANT access,
          // so they never need to close a socket. Only narrowing writes must
          // trigger. A bare `status: 'active'` with no other auth field is the
          // reactivate path; skip it. Everything else must trigger.
          const onlyReactivate =
            /status:\s*'active'/.test(setBlock) &&
            !/\brole\b/.test(setBlock) &&
            !/'disabled'/.test(setBlock)
          if (onlyReactivate) continue
          const start = text.lastIndexOf('export async function', m.index)
          const after = text.slice(start)
          const next = after.indexOf('\nexport ', 1)
          const body = after.slice(0, next < 0 ? undefined : next)
          // RFC-649: the free trigger functions became the injected port's methods. Since RFC-638 / RFC-643 both scanned
          // roots are gone and narrowing user writes live in identity-access, which notifies through its identity events
          // (`onCredentialRevoked`, `authorityRevisionChanged`; RFC-305's tests lock them); this scan is a tripwire if a
          // root reappears.
          if (!body.includes('.revoked(') && !body.includes('.revokedAndWait(')) {
            offenders.push(
              `${root}/${name}: update(users) sets role/status (narrowing) but does not trigger revalidation`,
            )
          }
        }
      }
    }
    expect(offenders).toEqual([])
  })
})
