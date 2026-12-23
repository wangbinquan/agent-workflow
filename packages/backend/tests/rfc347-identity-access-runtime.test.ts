// RFC-395 II-pre：用户夹具改接生产 identity-access 运行时，保留原用例意图。
// RFC-347 — trusted authority mint, explicit runtime lifetime and exact
// compatibility-debt ledger.  Existing RFC-305/RFC-312 suites remain the
// behavior oracle; this file locks the new seams that those suites did not
// previously have a way to observe.
import { describe, expect, test } from 'bun:test'
import { readFileSync, readdirSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import { createInMemoryDb } from './helpers/sqliteDatabase'
import type { DbClient } from '../src/platform/persistence/sqlite/databaseClient'
import {
  createIdentityAccessRuntime,
  type IdentityAccessRuntime,
} from '../src/modules/identity-access/composition'
import { trustedContextMetadata } from '../src/modules/identity-access/application/operationContext'
import type { DirectRequestAuthority } from '../src/modules/identity-access/public/participants'
import { admitTestDirectAuthority } from './helpers/identityAccessAuthority'

import { composeDisabledOwnerRuntimeTests } from '@/modules/resource-catalog/composition/mcpRuntimeTestPersistence'
const BACKEND_ROOT = resolve(import.meta.dir, '..')
const SRC_ROOT = resolve(BACKEND_ROOT, 'src')

function seedUser(db: DbClient, id: string, status: 'active' | 'disabled' = 'active'): void {
  db.$client
    .query(
      `INSERT INTO users (id, username, display_name, role, status, force_password_change,
                          created_at, updated_at, schema_version, access_revision)
       VALUES (?, ?, ?, 'admin', ?, 0, 0, 0, 1, 0)`,
    )
    .run(id, id, id, status)
}

function walkTypeScript(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(directory, entry.name)
    if (entry.isDirectory()) return walkTypeScript(path)
    return entry.isFile() && entry.name.endsWith('.ts') ? [path] : []
  })
}

const productionSources = walkTypeScript(SRC_ROOT).map((path) => ({
  path: relative(BACKEND_ROOT, path),
  source: readFileSync(path, 'utf8'),
}))

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
}

// RFC-370 CI: reuse the original comment projection of this fixed source snapshot.
// The original six-query case repeated this work and exceeded 5s on macOS.
const callSources = productionSources.map(({ path, source }) => ({
  path,
  source: stripComments(source),
}))

function callPaths(needle: string): string[] {
  return callSources
    .filter(({ source }) => source.includes(needle))
    .map(({ path }) => path)
    .sort()
}

function importPaths(needle: string): string[] {
  return productionSources
    .filter(({ source }) => source.includes(needle))
    .map(({ path }) => path)
    .sort()
}

function source(path: string): string {
  return readFileSync(resolve(BACKEND_ROOT, path), 'utf8')
}

describe('RFC-347 direct authority runtime', () => {
  test('one admission resolves once, reuses the opaque handle and rejects foreign/plain handles', async () => {
    const db = createInMemoryDb()
    seedUser(db, 'direct-user')
    let sequence = 0
    const runtime = createIdentityAccessRuntime({
      runtimeTests: composeDisabledOwnerRuntimeTests(),
      db,
      id: () => `operation-${++sequence}`,
      now: () => 1_234,
    })
    const foreignRuntime = createIdentityAccessRuntime({
      runtimeTests: composeDisabledOwnerRuntimeTests(),
      db,
    })

    const identity = await admitTestDirectAuthority(runtime.directAuthority, {
      userId: 'direct-user',
      source: 'session',
    })
    expect(identity).not.toBeNull()
    expect(runtime.diagnostics.snapshot().authorityReresolution).toBe(1)
    expect(Object.keys(identity!.authority)).toEqual([])

    const context = runtime.contexts.fromAuthority(identity!.authority, 'http')
    expect(context.authority).toBe(identity!.authority)
    expect(context).toMatchObject({ operationId: 'operation-1', now: 1_234 })
    expect(runtime.contexts.resolveCommandContext(context)).toEqual({
      userId: 'direct-user',
      source: 'session',
    })
    expect(runtime.diagnostics.snapshot().authorityReresolution).toBe(1)

    expect(() => foreignRuntime.contexts.fromAuthority(identity!.authority, 'http')).toThrow(
      'foreign-direct-request-authority',
    )
    expect(() => runtime.contexts.fromAuthority({} as DirectRequestAuthority, 'http')).toThrow(
      'foreign-direct-request-authority',
    )

    // Production runtime objects do not carry the plain-principal/raw-presence
    // fixture faces.  Their explicit test peer is composeIdentityAccess().
    expect('fromAuthenticatedPrincipal' in runtime.contexts).toBe(false)
    expect('delegatedContexts' in runtime).toBe(false)
    expect('trackUserPresence' in runtime).toBe(false)
    expect('getUserPresence' in runtime).toBe(false)
    const compileOnlyProductionSurface = (productionRuntime: IdentityAccessRuntime): void => {
      // @ts-expect-error production contexts accept only a minted opaque handle
      productionRuntime.contexts.fromAuthenticatedPrincipal(
        { userId: 'x', source: 'session' },
        'http',
      )
      // @ts-expect-error direct admission accepts only an inbound-adapter credential brand
      productionRuntime.directAuthority.fromSession({ userId: 'x' })
      // @ts-expect-error raw presence tracker is an explicit fixture-only face
      void productionRuntime.trackUserPresence
    }
    void compileOnlyProductionSurface

    runtime.shutdown()
    foreignRuntime.shutdown()
  })

  test('session, PAT and daemon admissions preserve their distinct resolved projections', async () => {
    const db = createInMemoryDb()
    seedUser(db, 'transport-user')
    const runtime = createIdentityAccessRuntime({
      runtimeTests: composeDisabledOwnerRuntimeTests(),
      db,
    })
    const session = await admitTestDirectAuthority(runtime.directAuthority, {
      userId: 'transport-user',
      source: 'session',
    })
    const pat = await admitTestDirectAuthority(runtime.directAuthority, {
      userId: 'transport-user',
      source: 'pat',
      patScopes: ['users:read'],
      patPurpose: 'mcp_only',
      patId: 'pat-1',
    })
    const daemon = await admitTestDirectAuthority(runtime.directAuthority, {
      userId: '__system__',
      source: 'daemon',
    })

    expect(session?.actor.source).toBe('session')
    expect(pat?.actor).toMatchObject({ source: 'pat', purpose: 'mcp_only', patId: 'pat-1' })
    expect(daemon?.actor).toMatchObject({ source: 'daemon', user: { id: '__system__' } })
    expect(runtime.diagnostics.snapshot().authorityReresolution).toBe(3)
    runtime.shutdown()
  })
})

describe('RFC-347 delegated and presence participants', () => {
  test('closed schedule/webhook/call variants bind their real source and attempt identities', async () => {
    const db = createInMemoryDb()
    seedUser(db, 'owner')
    seedUser(db, 'inactive', 'disabled')
    let sequence = 0
    const runtime = createIdentityAccessRuntime({
      runtimeTests: composeDisabledOwnerRuntimeTests(),
      db,
      id: () => `delegated-operation-${++sequence}`,
      now: () => 9_000,
    })

    const automatic = await runtime.delegatedRequests.forSchedule({
      ownerUserId: 'owner',
      scheduleId: 'schedule-1',
      invocation: { kind: 'automatic', occurrenceAt: 1_700_000_000_000 },
    })
    expect(automatic?.context).toMatchObject({
      correlationId: 'schedule-1',
      causationId: '1700000000000',
      now: 9_000,
    })
    expect(trustedContextMetadata(automatic!.context)).toEqual({
      source: 'schedule',
      transport: 'delegated',
    })
    expect('idempotencyKey' in automatic!.context).toBe(true)

    const manual = await runtime.delegatedRequests.forSchedule({
      ownerUserId: 'owner',
      scheduleId: 'schedule-1',
      invocation: { kind: 'manual' },
    })
    expect(manual?.context.correlationId).toBe('schedule-1')
    expect('idempotencyKey' in manual!.context).toBe(false)

    const webhook = await runtime.delegatedRequests.forWebhook({
      ownerUserId: 'owner',
      triggerId: 'trigger-1',
      deliveryId: 'delivery-1',
      fireId: 'fire-1',
    })
    expect(webhook?.context.causationId).toBe('fire-1')
    expect(trustedContextMetadata(webhook!.context).source).toBe('webhook')

    const call = await runtime.delegatedRequests.forCall({
      kind: 'call-workgroup',
      ownerUserId: 'owner',
      parentTaskId: 'parent-task',
      parentNodeRunId: 'parent-node-run',
    })
    expect(call?.context).toMatchObject({
      correlationId: 'parent-task',
      causationId: 'parent-node-run',
    })
    expect(trustedContextMetadata(call!.context).source).toBe('call-workgroup')
    expect(
      await runtime.delegatedRequests.forCall({
        kind: 'call-workflow',
        ownerUserId: 'inactive',
        parentTaskId: 'parent-task',
        parentNodeRunId: 'inactive-attempt',
      }),
    ).toBeNull()
    expect(runtime.diagnostics.snapshot().authorityReresolution).toBe(5)
    runtime.shutdown()
  })

  test('presence leases are session-only and release is idempotent', async () => {
    const db = createInMemoryDb()
    seedUser(db, 'viewer')
    const runtime = createIdentityAccessRuntime({
      runtimeTests: composeDisabledOwnerRuntimeTests(),
      db,
    })
    const session = await admitTestDirectAuthority(runtime.directAuthority, {
      userId: 'viewer',
      source: 'session',
    })
    const pat = await admitTestDirectAuthority(runtime.directAuthority, {
      userId: 'viewer',
      source: 'pat',
      patScopes: ['users:read'],
      patPurpose: 'mcp_only',
    })
    const lease = runtime.presenceConnections.open(session!.authority)
    expect(lease).not.toBeNull()
    expect(runtime.presenceQuery.snapshot()).toContain('viewer')
    expect(runtime.presenceConnections.open(pat!.authority)).toBeNull()
    expect(() => {
      lease!.release()
      lease!.release()
    }).not.toThrow()
    runtime.shutdown()
  })
})

describe('RFC-347 exact production source locks', () => {
  test('runtime composition has one explicit root family and no ambient/WS cycle', () => {
    expect(callPaths('composeIdentityAccess(')).toEqual([
      'src/modules/identity-access/composition.ts',
    ])
    // RFC-427: the CLI command assembly moved from main.ts to bootstrap/commandBootstraps.ts.
    expect(callPaths('createIdentityAccessRuntime(')).toEqual([
      'src/bootstrap/commandBootstraps.ts',
      'src/bootstrap/daemonModules/providerCore.ts',
      'src/modules/identity-access/composition.ts',
    ])
    expect(importPaths('identity-access/composition')).toEqual([
      'src/bootstrap/commandBootstraps.ts',
      // RFC-370 M0 / §9.2 V9: hosted assembly lives only in bootstrap, which
      // composes the CrewStation credential adapters.
      'src/bootstrap/crewstation.ts',
      // RFC-658: the cross-context closure binds identity-access's active-user read for task-execution's launches and
      // recovery (the daemon and the maintenance worker share the closure).
      'src/bootstrap/crossContextClosure.ts',
      'src/bootstrap/daemonApplication.ts',
      'src/bootstrap/daemonHttpComposition.ts',
      'src/bootstrap/daemonModules/providerCore.ts',
      // RFC-639: the auth runtime, token call audit and their types moved into identity-access's composition root, so the
      // daemon session input, the daemon start and the maintenance job and worker assembly take them from there.
      'src/bootstrap/daemonSessionInput.ts',
      'src/bootstrap/daemonStart.ts',
      // RFC-359 AC-1（plan §5hn 之后的盘点，第 3 刀）：`bootstrap/daemonStart.ts` 是 SQLite 的第三个
      // 组合根，列表行的 owner 身份投影在这里装配后注入任务路由——与另外两个根同形
      //（`server.ts` / `postgresqlDaemonApplication.ts` 早就在这张表上）。
      'src/bootstrap/deploymentProfile.ts',
      // RFC-734: the two halves of `server.ts`.
      'src/bootstrap/httpApplication.ts',
      'src/bootstrap/httpRoutes.ts',
      'src/bootstrap/maintenanceJobBindings.ts',
      'src/bootstrap/maintenanceWorkerGraph.ts',
      'src/bootstrap/persistenceSchema.ts',
      // RFC-431: the standalone profile states the local credential adapters as its selection.
      'src/bootstrap/standalone.ts',
      'src/modules/identity-access/composition/userOperations.ts',
    ])
    expect(source('src/modules/identity-access/composition.ts')).not.toContain('/ws/')
    expect(source('src/modules/identity-access/composition.ts')).not.toContain('/websocket/')
    const transport = productionSources.filter(({ path }) =>
      path.startsWith('src/platform/websocket/'),
    )
    expect(transport.length).toBeGreaterThanOrEqual(6)
    for (const file of transport) {
      expect(file.source).not.toContain('identity-access/composition')
      expect(file.source).not.toContain('composeIdentityAccess(')
    }
  })

  test('plain direct mint and central current/inherited Actor constructors have no consumer', () => {
    expect(callPaths('.fromAuthenticatedPrincipal(')).toEqual([
      'src/modules/identity-access/application/operationContext.ts',
    ])
    expect(callPaths('buildCurrentActor(')).toEqual([])
    expect(callPaths('buildInheritedActor(')).toEqual([])
    // Credential admission adapters are the only Actor mints: the local one, and
    // RFC-370 M0's CrewStation gateway identity (an authenticated session).
    expect(callPaths('.fromSession(')).toEqual([
      'src/modules/identity-access/infrastructure/crewstation/crewStationAuthentication.ts',
      'src/modules/identity-access/infrastructure/local/localCredentialAdmission.ts',
    ])
    // RFC-370 M3 API automation: behind the CrewStation gateway a request
    // carries the CS user session plus the same AW user's personal access token.
    expect(callPaths('.fromPat(')).toEqual([
      'src/modules/identity-access/infrastructure/crewstation/crewStationAuthentication.ts',
      'src/modules/identity-access/infrastructure/local/localCredentialAdmission.ts',
    ])
    expect(callPaths('.fromDaemon(')).toEqual([
      'src/modules/identity-access/infrastructure/local/localCredentialAdmission.ts',
    ])
    // RFC-640: the operation authority adapter is the binding method implemented in identity-access.
    const authorityAdapter = source('src/modules/identity-access/application/operationContext.ts')
    expect(authorityAdapter).not.toContain('authorityFromAuthenticatedPrincipal')
    expect(authorityAdapter).toContain(
      'return this.legacyProjectionForAuthority(this.authorityForLegacyProjection(projection))',
    )
  })

  test('delegated arms and compatibility projection debt match the exact owner ledger', () => {
    expect(callPaths('.forSchedule(')).toEqual([
      'src/modules/integration/application/scheduledTasks.ts',
    ])
    expect(callPaths('.forWebhook(')).toEqual([
      'src/modules/integration/application/webhookDispatch.ts',
    ])
    expect(callPaths('.forEventAutomation(')).toEqual([
      'src/modules/identity-access/application/adapters/event-automation-adapter.ts',
    ])
    // RFC-404: the call node's delegated actor moved with its binding out of nodeMechanics.ts.
    // RFC-420: and out of the binding into application/childCallInheritance.ts.
    expect(callPaths('.forCall(')).toEqual([
      'src/modules/task-execution/application/childCallInheritance.ts',
    ])
    // 兼容投影只剩模块内部一个使用者（LocalOperatorContextFactory）；composition
    // 不再把它作为 participant 转出去（RFC-349 还清了 dispatcher 那笔债之后）。
    expect(importPaths('/legacyActorProjection')).toEqual([
      'src/modules/identity-access/application/operationContext.ts',
    ])
    // RFC-349 把这笔债还了：启动恢复不再手捏投影（`admitDurableWorkOwner` 正式 admit
    // 属主），最后一个生产 consumer 消失后 `legacyProjection` 这个兼容出口本身也删了。
    expect(callPaths('.legacyProjection.fromResolvedSubject(')).toEqual([])
    expect(source('src/modules/identity-access/public/participants.ts')).not.toContain(
      'LegacyActorProjectionFactory',
    )
    // PostgreSQL daemon 组合根从这份账本里退出去了：它手捏的 `systemActor` 拿不到注册表
    // 句柄，四条 daemon 自用路径（动态工作流校验 / 工作组启动 / 数字员工执行的
    // agents·workflows 读与 resourceAuthorityFor）在真库上必抛
    // `foreign-legacy-actor-projection`，现改为 `admitDaemonIdentity` 正式 admit。
    // 判据与复现见 `rfc349-postgresql-daemon-system-identity.test.ts`。
    // RFC-642: the shared builder retired with `auth/actor.ts`; memory's re-read composes its actor through its own
    // pure rule, the one production composition left outside identity-access. The substring scan also sees the
    // defining file, as it saw `auth/actor.ts` before.
    expect(callPaths('buildActor(')).toEqual([])
    expect(callPaths('actorFromAccount(')).toEqual([
      'src/modules/memory/application/actorFromAccount.ts',
      'src/modules/memory/infrastructure/memoryCatalogOperations.ts',
    ])
  })

  test('bootstrap admin and local CLI remain distinct exact participants', () => {
    // RFC-639: the auth routes moved into identity-access's inbound/http.
    const authRoutes = source('src/modules/identity-access/inbound/http/authRoutes.ts')
    expect(authRoutes).toContain('auth.completeBootstrap({')
    expect(authRoutes).not.toContain('identityAccess.initialUserAccess')
    expect(authRoutes).not.toMatch(/directAuthority\.(?:fromSession|fromPat|fromDaemon)\(/)
    expect(authRoutes).not.toContain('fromAuthenticatedPrincipal(')

    // RFC-359 W4-D8：OIDC 建号是 identity-access 自己的 infrastructure，直接用同一份写模型；跨 context 的
    // TransactionScope 认领桥（initialUserAccess.forTransaction / *InTransaction）随两个 provider 适配器退役，
    // bootstrap 首管理员只剩 auth.completeBootstrap 这一条路。
    const participants = source('src/modules/identity-access/public/participants.ts')
    const composition = source('src/modules/identity-access/composition.ts')
    expect(participants).not.toContain('InitialUserAccessProvisioner')
    expect(participants).not.toContain('TransactionScope')
    expect(composition).not.toContain('TransactionScope')
    expect(composition).not.toContain('initialUserAccess')

    // RFC-427: the CLI identity assembly moved from main.ts to bootstrap/commandBootstraps.ts.
    const mainRoot = source('src/bootstrap/commandBootstraps.ts')
    expect(mainRoot).toContain('.localOperator.forUser(')
    expect(mainRoot).not.toMatch(/directAuthority\.(?:fromSession|fromPat|fromDaemon)\(/)
    expect(mainRoot).not.toContain('fromAuthenticatedPrincipal(')

    const packageConsumer = source('src/cli/package.ts')
    expect(packageConsumer).toContain('resolveLocalIdentityByUsername(username)')
    expect(mainRoot).toContain('identityAccess.localOperator.forUser(user.id)')
    expect(packageConsumer).not.toContain('identity-access/composition')
    expect(packageConsumer).not.toMatch(/directAuthority\.(?:fromSession|fromPat|fromDaemon)\(/)
    expect(packageConsumer).not.toContain('fromAuthenticatedPrincipal(')
  })
})
