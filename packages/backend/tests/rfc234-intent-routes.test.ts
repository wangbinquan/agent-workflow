// RFC-395 II-pre：用户夹具改接生产 identity-access 运行时，保留原用例意图。
// RFC-234 §6 (T7) — intent-session route locks:
//  end-to-end stubbed flow (create → generated draft with server-issued slots
//  → commit → resources land), creator-only 404 shape (stranger AND manager),
//  admin read-only audit, in-flight 409, and the route-boundary error codes
//  `intent-invalid` / `invalid-json` (named here for route-error-code-coverage).

import { patchAgentFixture, readAgentFixtures } from './helpers/model'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { beforeEach, expect, test } from 'bun:test'
import { asc, eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import { createSession } from './helpers/auth/sessionStore'
import { SYSTEM_USER_ID } from '@agent-workflow/shared'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { Hono } from 'hono'
import {
  describeEachProviderHttpApplication,
  type ProviderHttpApplicationScope,
} from './helpers/providerHttpApplicationScope'
import { createUser } from './helpers/userFixture'
import { seedBuiltinRuntimes, updateRuntime } from './helpers/runtimeRegistryApplication'
import { runtimeRegistryPersistence } from './helpers/runtimeRegistryPersistence'
import { emptySystemAgentOutputEvidence } from '@/modules/task-execution/application/systemAgentRun'
import type {
  SystemAgentRunOptions,
  SystemAgentRunResult,
} from '@/modules/task-execution/infrastructure/local/nativeSystemAgentRun'
import { composeTestIdentityAccess } from './helpers/identityAccessRuntime'

const DAEMON_TOKEN = 'a'.repeat(64)

// RFC-359 AC-6 —— 原来是**模块级** beforeEach/afterEach（对整文件生效，混两种引擎必错，
// pre-flight 的 MODULE-LEVEL-HARNESS）+ 两个普通 describe。整段钩子上提进注册面。
//
// 关键判据：`runTurn` 是**逐请求**取的（`src/modules/intent/inbound/http/intentSessionRoutes.ts`
// 在 `dispatchIntentTurn(...)` 入参里现取 `deps.runTurn`），**不是**装载期捕获。所以文件里
// 那两处「换一套 stub 重建应用」可以直接塌成「换 `currentRunFn` 目标」——不必重开应用
// （重开会换掉 app home，把用例中途写进去的东西一起丢掉）。
let db: PersistenceDb
let app: Hono
let ownerToken: string
let strangerToken: string
let managerToken: string
let strangerUserId: string
let currentRunFn: ((opts: SystemAgentRunOptions) => Promise<SystemAgentRunResult>) | undefined

const CHANGESET = JSON.stringify({
  $schema_version: 1,
  ops: [
    {
      opId: 'op-1',
      action: 'create',
      resourceType: 'agent',
      tempRef: '$new:auditor',
      payload: {
        name: 'auditor',
        description: 'audits',
        outputs: ['findings'],
        bodyMd: 'You audit.',
      },
    },
  ],
})

function stubRun(
  kind: 'changeset' | 'questions',
): (opts: SystemAgentRunOptions) => Promise<SystemAgentRunResult> {
  return async (opts) => {
    const nonce = /nonce="([^"]+)"/.exec(opts.prompt)?.[1] ?? ''
    const body =
      kind === 'changeset'
        ? `<port name="summary">built it</port><port name="changeset">${CHANGESET.replace(
            /&/g,
            '&',
          ).replace(/</g, '<')}</port>`
        : `<port name="summary">need info</port><port name="questions">${JSON.stringify([
            { id: 'q1', question: 'which?', options: ['a', 'b'], multiSelect: false },
          ]).replace(/</g, '<')}</port>`
    return {
      status: 'ok',
      exitCode: 0,
      eventText: `<workflow-output nonce="${nonce}">${body}</workflow-output>`,
      stderrTail: '',
      durationMs: 3,
      scratchDir: '/tmp/x',
      scratchRetained: false,
      outputEvidence: emptySystemAgentOutputEvidence(),
    }
  }
}

function stubQuestionsWithRequests(
  requests: Array<{ resourceType: 'agent'; name: string; reason: string }>,
): (opts: SystemAgentRunOptions) => Promise<SystemAgentRunResult> {
  return async (opts) => {
    const nonce = /nonce="([^"]+)"/.exec(opts.prompt)?.[1] ?? ''
    const questions = [
      { id: 'q1', question: 'Continue?', options: ['yes', 'no'], multiSelect: false },
    ]
    return {
      status: 'ok',
      exitCode: 0,
      eventText:
        `<workflow-output nonce="${nonce}">` +
        '<port name="summary">need context</port>' +
        `<port name="questions">${JSON.stringify(questions)}</port>` +
        `<port name="requests">${JSON.stringify(requests)}</port>` +
        '</workflow-output>',
      stderrTail: '',
      durationMs: 3,
      scratchDir: '/tmp/x',
      scratchRetained: false,
      outputEvidence: emptySystemAgentOutputEvidence(),
    }
  }
}

async function req(token: string, path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers)
  headers.set('authorization', `Bearer ${token}`)
  if (init.body !== undefined) headers.set('content-type', 'application/json')
  return app.request(path, { ...init, headers })
}

async function pollDetail(token: string, id: string, until: (d: never) => boolean): Promise<never> {
  for (let i = 0; i < 200; i++) {
    const res = await req(token, `/api/intent-sessions/${id}`)
    if (res.status === 200) {
      const detail = (await res.json()) as never
      if (until(detail)) return detail
    }
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error('poll timed out')
}

async function waitForCondition(until: () => boolean): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (until()) return
    await new Promise((resolveWait) => setTimeout(resolveWait, 10))
  }
  throw new Error('condition timed out')
}

const SCOPE_OPTIONS = {
  token: DAEMON_TOKEN,
  opencodeVersion: null,
  dbVersion: 1,
  tempPrefix: 'rfc234-intent-routes-',
  intentTestDependencies: {
    runFn: (opts: SystemAgentRunOptions): Promise<SystemAgentRunResult> => {
      if (currentRunFn === undefined) throw new Error('rfc234 runFn not installed')
      return currentRunFn(opts)
    },
  },
} as const

async function setUp(scope: ProviderHttpApplicationScope): Promise<void> {
  db = scope.harness.db
  await seedBuiltinRuntimes(runtimeRegistryPersistence(db))
  await updateRuntime(runtimeRegistryPersistence(db), 'opencode', { model: 'openai/gpt-5' })
  currentRunFn = stubRun('changeset')
  app = (await scope.open()).app
  const owner = await createUser(db, {
    username: 'owner',
    displayName: 'Owner',
    role: 'user',
    password: 'longEnoughPassword',
  })
  const stranger = await createUser(db, {
    username: 'stranger',
    displayName: 'Stranger',
    role: 'user',
    password: 'longEnoughPassword',
  })
  strangerUserId = stranger.id
  const manager = await createUser(db, {
    username: 'mgr',
    displayName: 'Manager',
    role: 'manager',
    password: 'longEnoughPassword',
  })
  ownerToken = (await createSession({ db, userId: owner.id })).token
  strangerToken = (await createSession({ db, userId: stranger.id })).token
  managerToken = (await createSession({ db, userId: manager.id })).token
}

describeEachProviderHttpApplication('intent session routes', SCOPE_OPTIONS, (scope) => {
  beforeEach(async () => {
    await setUp(scope)
  })

  test('stubbed end-to-end: create → draft+slots → commit → resource lands', async () => {
    const created = await req(ownerToken, '/api/intent-sessions', {
      method: 'POST',
      body: JSON.stringify({ message: '给我一个审计 agent' }),
    })
    expect(created.status).toBe(201)
    const session = (await created.json()) as { id: string }

    const detail = (await pollDetail(
      ownerToken,
      session.id,
      (d) => (d as { currentDraft: unknown }).currentDraft !== null,
    )) as {
      session: { inFlight: boolean; currentDraftRevision: number }
      turns: Array<{ kind: string }>
      currentDraft: {
        id: string
        revision: number
        draftHash: string
        stale: boolean
        slots: Array<{ kind: string; slotId: string }>
        validation: { errors: string[] }
      }
    }
    expect(detail.session.inFlight).toBe(false)
    expect(detail.turns.map((t) => t.kind)).toEqual(['message', 'changeset'])
    expect(detail.currentDraft.stale).toBe(false)
    expect(detail.currentDraft.validation.errors).toEqual([])
    expect(detail.currentDraft.slots.some((s) => s.slotId === 'name:op-1')).toBe(true)

    const listed = (await (await req(ownerToken, '/api/intent-sessions')).json()) as Array<{
      id: string
      currentDraftRevision: number | null
    }>
    expect(listed.find((item) => item.id === session.id)?.currentDraftRevision).toBe(
      detail.currentDraft.revision,
    )

    const commit = await req(ownerToken, `/api/intent-sessions/${session.id}/commit`, {
      method: 'POST',
      body: JSON.stringify({
        clientMutationId: ulid(),
        draftRevision: detail.currentDraft.revision,
        draftHash: detail.currentDraft.draftHash,
        decisions: [],
      }),
    })
    expect(commit.status).toBe(200)
    const receipt = (await commit.json()) as {
      applied: Array<{ resourceId: string; name: string }>
    }
    expect(receipt.applied.length).toBe(1)
    const settledDetail = (await (
      await req(ownerToken, `/api/intent-sessions/${session.id}`)
    ).json()) as {
      commits: Array<{ draftId: string }>
    }
    expect(settledDetail.commits[0]?.draftId).toBe(detail.currentDraft.id)
    // 中立面没有 bun:sqlite 的同步终结符：查询回数组，取第一行。
    const agentRow = (await readAgentFixtures(db, { id: receipt.applied[0]?.resourceId ?? '' }))[0]
    expect(agentRow?.name).toBe('auditor')
    expect(agentRow?.ownerUserId).not.toBeNull()
  })

  test('RFC-293 continuously refines, discards, commits a checkpoint, then continues', async () => {
    const created = await req(ownerToken, '/api/intent-sessions', {
      method: 'POST',
      body: JSON.stringify({ message: 'build an iterative auditor' }),
    })
    const session = (await created.json()) as { id: string }
    const first = (await pollDetail(
      ownerToken,
      session.id,
      (value) => (value as { currentDraft: unknown }).currentDraft !== null,
    )) as {
      session: { turnSeq: number; contextRevision: number }
      currentDraft: { id: string; revision: number; draftHash: string }
    }
    expect(
      (
        await req(ownerToken, `/api/intent-sessions/${session.id}/iterations`, {
          method: 'POST',
          body: JSON.stringify({
            mode: 'refine-current',
            clientMutationId: ulid(),
            expectedTurnSeq: first.session.turnSeq,
            expectedContextRevision: first.session.contextRevision,
            sourceDraftId: first.currentDraft.id,
            sourceDraftHash: first.currentDraft.draftHash,
            feedback: 'make the result easier to reuse',
          }),
        })
      ).status,
    ).toBe(202)
    const refined = (await pollDetail(
      ownerToken,
      session.id,
      (value) =>
        (value as { currentDraft: { revision: number } | null }).currentDraft?.revision === 2,
    )) as {
      session: { turnSeq: number; contextRevision: number }
      currentDraft: { id: string; revision: number; draftHash: string }
      drafts: Array<{ id: string; lifecycle: string }>
      composerSource: { kind: string; revision?: number }
    }
    expect(refined.drafts.find((draft) => draft.id === first.currentDraft.id)?.lifecycle).toBe(
      'superseded',
    )
    expect(refined.composerSource).toMatchObject({ kind: 'current-draft', revision: 2 })

    expect(
      (
        await req(ownerToken, `/api/intent-sessions/${session.id}/iterations`, {
          method: 'POST',
          body: JSON.stringify({
            mode: 'regenerate',
            clientMutationId: ulid(),
            expectedTurnSeq: refined.session.turnSeq,
            expectedContextRevision: refined.session.contextRevision,
            sourceDraftId: refined.currentDraft.id,
            sourceDraftHash: refined.currentDraft.draftHash,
          }),
        })
      ).status,
    ).toBe(202)
    const regenerated = (await pollDetail(
      ownerToken,
      session.id,
      (value) =>
        (value as { currentDraft: { revision: number } | null }).currentDraft?.revision === 3,
    )) as {
      session: { turnSeq: number; contextRevision: number }
      currentDraft: { id: string; revision: number; draftHash: string }
      drafts: Array<{ id: string; lifecycle: string }>
    }
    expect(refined.currentDraft.id).not.toBe(regenerated.currentDraft.id)
    expect(
      regenerated.drafts.find((draft) => draft.id === refined.currentDraft.id)?.lifecycle,
    ).toBe('discarded')

    const commit = await req(ownerToken, `/api/intent-sessions/${session.id}/commit`, {
      method: 'POST',
      body: JSON.stringify({
        clientMutationId: ulid(),
        draftRevision: regenerated.currentDraft.revision,
        draftHash: regenerated.currentDraft.draftHash,
        decisions: [],
      }),
    })
    expect(commit.status).toBe(200)
    const checkpoint = (await (
      await req(ownerToken, `/api/intent-sessions/${session.id}`)
    ).json()) as {
      session: { turnSeq: number; contextRevision: number; commitSeq: number; status: string }
      currentDraft: null
      drafts: Array<{ id: string; lifecycle: string; commitSeq: number | null }>
      composerSource: { kind: string; commitSeq?: number }
    }
    expect(checkpoint.currentDraft).toBeNull()
    expect(checkpoint.session.status).toBe('active')
    expect(checkpoint.composerSource).toEqual({ kind: 'latest-checkpoint', commitSeq: 1 })
    expect(
      checkpoint.drafts.find((draft) => draft.id === regenerated.currentDraft.id),
    ).toMatchObject({ lifecycle: 'committed', commitSeq: 1 })

    const continued = await req(ownerToken, `/api/intent-sessions/${session.id}/iterations`, {
      method: 'POST',
      body: JSON.stringify({
        mode: 'continue-checkpoint',
        clientMutationId: ulid(),
        expectedTurnSeq: checkpoint.session.turnSeq,
        expectedContextRevision: checkpoint.session.contextRevision,
        sourceCommitSeq: checkpoint.session.commitSeq,
        feedback: 'continue with a second useful revision',
      }),
    })
    expect(continued.status).toBe(202)
    const afterContinue = (await pollDetail(
      ownerToken,
      session.id,
      (value) =>
        ((value as { currentDraft: { revision: number } | null }).currentDraft?.revision ?? 0) > 3,
    )) as { composerSource: { kind: string }; session: { status: string } }
    expect(afterContinue.composerSource.kind).toBe('current-draft')
    expect(afterContinue.session.status).toBe('active')
  })

  test('RFC-293 queues a running working-context batch and automatically runs one successor', async () => {
    const targetResponse = await req(ownerToken, '/api/agents', {
      method: 'POST',
      body: JSON.stringify({
        name: 'context-auditor',
        description: 'Reusable context',
        outputs: ['findings'],
        bodyMd: 'Audit.',
      }),
    })
    const target = (await targetResponse.json()) as { id: string }
    let releaseFirst!: () => void
    const firstBlocked = new Promise<void>((resolveBlock) => {
      releaseFirst = resolveBlock
    })
    let calls = 0
    const changesetRun = stubRun('changeset')
    // 换 stub 即可（`runTurn` 逐请求取），不必重建应用。
    currentRunFn = async (opts) => {
      calls += 1
      if (calls === 1) await firstBlocked
      return changesetRun(opts)
    }

    const created = await req(ownerToken, '/api/intent-sessions', {
      method: 'POST',
      body: JSON.stringify({ message: 'build with late context' }),
    })
    const session = (await created.json()) as {
      id: string
      turnSeq: number
      contextRevision: number
    }
    await waitForCondition(() => calls === 1)
    const queued = await req(ownerToken, `/api/intent-sessions/${session.id}/working-set`, {
      method: 'POST',
      body: JSON.stringify({
        clientMutationId: ulid(),
        expectedTurnSeq: session.turnSeq,
        expectedContextRevision: session.contextRevision,
        mode: 'after-current',
        delta: {
          additions: [{ resourceType: 'agent', resourceId: target.id }],
          removals: [],
        },
      }),
    })
    expect(queued.status).toBe(202)
    expect((await queued.json()) as { state: string }).toMatchObject({ state: 'queued' })
    releaseFirst()
    const settled = (await pollDetail(ownerToken, session.id, (value) => {
      const detail = value as {
        session: { inFlight: boolean }
        mounts: Array<{ resourceId: string }>
        currentDraft: { revision: number } | null
      }
      return (
        !detail.session.inFlight &&
        detail.mounts.some((mount) => mount.resourceId === target.id) &&
        (detail.currentDraft?.revision ?? 0) >= 2
      )
    })) as {
      workingSetChange: { state: string; resultingTurnId: string | null }
      turns: Array<{ role: string; kind: string; content: Record<string, unknown> }>
    }
    expect(calls).toBe(2)
    expect(settled.workingSetChange).toMatchObject({ state: 'applied' })
    expect(settled.workingSetChange.resultingTurnId).not.toBeNull()
    expect(
      settled.turns.filter(
        (turn) => turn.role === 'user' && typeof turn.content.workingSetChangeId === 'string',
      ),
    ).toHaveLength(1)
  })

  test('intent:audit grant/revoke changes cross-owner reads without changing owner-only writes', async () => {
    const created = await req(ownerToken, '/api/intent-sessions', {
      method: 'POST',
      body: JSON.stringify({ message: 'x' }),
    })
    const session = (await created.json()) as { id: string }

    const asStranger = await req(strangerToken, `/api/intent-sessions/${session.id}`)
    expect(asStranger.status).toBe(404)
    const asManager = await req(managerToken, `/api/intent-sessions/${session.id}`)
    expect(asManager.status).toBe(404)

    const identityAccess = composeTestIdentityAccess(db)
    const operator = (await identityAccess.localOperator.forUser(SYSTEM_USER_ID))!
    const context = operator.commandContext()
    await identityAccess.updateUserAccess.execute(context, {
      targetUserId: strangerUserId,
      access: {
        role: 'user',
        additionalPermissions: ['intent:audit'],
        expectedRevision: 0,
      },
    })

    // The existing user session observes the grant immediately.
    expect((await req(strangerToken, `/api/intent-sessions/${session.id}`)).status).toBe(200)
    const audited = (await (
      await req(strangerToken, '/api/intent-sessions?all=1')
    ).json()) as Array<{ id: string; ownerUserId?: string }>
    expect(audited.some((row) => row.id === session.id)).toBe(true)
    expect(audited.every((row) => typeof row.ownerUserId === 'string')).toBe(true)

    // Audit never grants mutation of someone else's session.
    const strangerMsg = await req(strangerToken, `/api/intent-sessions/${session.id}/messages`, {
      method: 'POST',
      body: JSON.stringify({ message: 'hi' }),
    })
    expect(strangerMsg.status).toBe(404)

    await identityAccess.updateUserAccess.execute(context, {
      targetUserId: strangerUserId,
      access: { role: 'user', additionalPermissions: [], expectedRevision: 1 },
    })
    expect((await req(strangerToken, `/api/intent-sessions/${session.id}`)).status).toBe(404)
    const list = (await (await req(strangerToken, '/api/intent-sessions')).json()) as Array<{
      id: string
    }>
    expect(list.some((s) => s.id === session.id)).toBe(false)

    // The daemon preset contains the same explicit capability.
    expect((await req(DAEMON_TOKEN, `/api/intent-sessions/${session.id}`)).status).toBe(200)
  })

  test('turn Session view reuses owner/admin read scope; user turns are typed 410', async () => {
    const created = await req(ownerToken, '/api/intent-sessions', {
      method: 'POST',
      body: JSON.stringify({ message: 'show the execution' }),
    })
    const session = (await created.json()) as { id: string }
    const detail = (await pollDetail(
      ownerToken,
      session.id,
      (d) => (d as { session: { inFlight: boolean } }).session.inFlight === false,
    )) as {
      turns: Array<{
        id: string
        role: 'user' | 'agent'
        execution: { captureState: string } | null
      }>
    }
    const agentTurn = detail.turns.find((turn) => turn.role === 'agent')
    const userTurn = detail.turns.find((turn) => turn.role === 'user')
    expect(agentTurn?.execution?.captureState).toBe('complete')
    expect(userTurn?.execution).toBeNull()

    const path = `/api/intent-sessions/${session.id}/turns/${agentTurn?.id ?? ''}/session`
    expect((await req(ownerToken, path)).status).toBe(200)
    expect((await req(DAEMON_TOKEN, path)).status).toBe(200)
    expect((await req(strangerToken, path)).status).toBe(404)
    expect((await req(managerToken, path)).status).toBe(404)

    const userPath = `/api/intent-sessions/${session.id}/turns/${userTurn?.id ?? ''}/session`
    const userResponse = await req(ownerToken, userPath)
    expect(userResponse.status).toBe(410)
    const body = (await userResponse.json()) as { error?: { code?: string }; code?: string }
    expect(body.error?.code ?? body.code).toBe('intent-turn-session-not-applicable')
  })

  test('in-flight 409 + malformed payloads name their error codes', async () => {
    const created = await req(ownerToken, '/api/intent-sessions', {
      method: 'POST',
      body: JSON.stringify({ message: 'x' }),
    })
    const session = (await created.json()) as { id: string }
    await pollDetail(
      ownerToken,
      session.id,
      (d) => (d as { session: { inFlight: boolean } }).session.inFlight === false,
    )

    const { intentSessions } = tablesOf(db)
    // Simulate an in-flight turn and assert the structural 409.
    await db
      .update(intentSessions)
      .set({ inFlightTurnId: ulid() })
      .where(eq(intentSessions.id, session.id))
    const blocked = await req(ownerToken, `/api/intent-sessions/${session.id}/messages`, {
      method: 'POST',
      body: JSON.stringify({ message: 'more' }),
    })
    expect(blocked.status).toBe(409)
    const blockedBody = (await blocked.json()) as { error?: { code?: string }; code?: string }
    expect(blockedBody.error?.code ?? blockedBody.code).toBe('intent-turn-in-flight')
    const afterBlocked = (await (
      await req(ownerToken, `/api/intent-sessions/${session.id}`)
    ).json()) as { turns: Array<{ kind: string; content: Record<string, unknown> }> }
    expect(
      afterBlocked.turns.some((turn) => turn.kind === 'message' && turn.content.message === 'more'),
    ).toBe(false)

    // Route-boundary error codes (route-error-code-coverage naming):
    const badJson = await req(ownerToken, '/api/intent-sessions', { method: 'POST', body: '{nope' })
    expect(badJson.status).toBe(422)
    const badJsonBody = (await badJson.json()) as { error?: { code?: string }; code?: string }
    expect(badJsonBody.error?.code ?? badJsonBody.code).toBe('invalid-json')

    const badPayload = await req(ownerToken, '/api/intent-sessions', {
      method: 'POST',
      body: JSON.stringify({ nope: true }),
    })
    expect(badPayload.status).toBe(422)
    const badPayloadBody = (await badPayload.json()) as { error?: { code?: string }; code?: string }
    expect(badPayloadBody.error?.code ?? badPayloadBody.code).toBe('intent-invalid')
  })

  // T13: modify-entry mounts ride the CREATE payload and land BEFORE the
  // auto-fired first turn (a post-create mount would 409 against it and the
  // first generation would run blind to its target). Invisible targets fail
  // the create with the uniform 404 shape.
  test('create with mounts: manifest seeded pre-turn; invisible target 404s', async () => {
    const seeded = await req(ownerToken, '/api/agents', {
      method: 'POST',
      body: JSON.stringify({
        name: 'mount-target',
        description: 'target',
        outputs: ['answer'],
        bodyMd: 'x',
      }),
    })
    expect(seeded.status).toBe(201)
    const target = (await seeded.json()) as { id: string }

    const created = await req(ownerToken, '/api/intent-sessions', {
      method: 'POST',
      body: JSON.stringify({
        message: 'adjust the mounted agent',
        mounts: [{ resourceType: 'agent', resourceId: target.id }],
      }),
    })
    expect(created.status).toBe(201)
    const session = (await created.json()) as { id: string }
    const detail = (await pollDetail(
      ownerToken,
      session.id,
      (d) => (d as { session: { inFlight: boolean } }).session.inFlight === false,
    )) as {
      mounts: Array<{
        handle: string
        resourceType: string
        resourceId: string
        displayName: string | null
        detail: boolean
      }>
    }
    // detail:true — the first turn already ran WITH the mount (that is the
    // point of create-time mounting) and its dump promoted the root to a
    // full-detail entry.
    expect(detail.mounts).toEqual([
      {
        handle: 'res#agent#1',
        resourceType: 'agent',
        resourceId: target.id,
        displayName: 'mount-target',
        detail: true,
      },
    ])

    const { agents } = tablesOf(db)
    // Mounted labels are a current actor-safe projection, never a historical
    // name leak. Revocation and deletion both keep the neutral mount shell.
    await patchAgentFixture(
      db,
      { id: target.id },
      { ownerUserId: strangerUserId, visibility: 'private' },
    )
    const revoked = (await (
      await req(ownerToken, `/api/intent-sessions/${session.id}`)
    ).json()) as { mounts: Array<{ displayName: string | null }> }
    expect(revoked.mounts[0]?.displayName).toBeNull()
    await db.delete(agents).where(eq(agents.id, target.id))
    const deleted = (await (
      await req(ownerToken, `/api/intent-sessions/${session.id}`)
    ).json()) as { mounts: Array<{ displayName: string | null }> }
    expect(deleted.mounts[0]?.displayName).toBeNull()

    // A stranger-invisible (here: nonexistent) target fails the CREATE.
    const bad = await req(ownerToken, '/api/intent-sessions', {
      method: 'POST',
      body: JSON.stringify({
        message: 'x',
        mounts: [{ resourceType: 'agent', resourceId: ulid() }],
      }),
    })
    expect(bad.status).toBe(404)
  })

  test('v22 additive keyset page returns canonical journey and preserves legacy array', async () => {
    // RFC-359 AC-6 —— 建完三条之后**等它们的回合各自落定**，再翻页。
    //
    // 为什么需要：POST 会顺带点燃一次意图回合，而那次回合会回写会话行
    // （`updatedAt` / `journey`），正是 keyset 游标排序依赖的列。SQLite 上这些写同 tick
    // 落盘、翻页时早已静止；PostgreSQL 是真往返，**回写会落在两次翻页之间**，于是第二页
    // 少一条（实测 3 次里红 1 次）。keyset 分页在数据集并发变动时本来就会漂——
    // 本用例要钉的是「分页形态」，不是「并发下的稳定性」，所以补因果屏障让数据集静止。
    const createdIds: string[] = []
    for (const message of ['page-a', 'page-b', 'page-c']) {
      const created = await req(ownerToken, '/api/intent-sessions', {
        method: 'POST',
        body: JSON.stringify({ message }),
      })
      expect(created.status).toBe(201)
      createdIds.push(((await created.json()) as { id: string }).id)
    }
    for (const id of createdIds) {
      await pollDetail(
        ownerToken,
        id,
        (d) => (d as { session: { inFlight: boolean } }).session.inFlight === false,
      )
    }

    const legacy = await req(ownerToken, '/api/intent-sessions')
    expect(Array.isArray(await legacy.json())).toBe(true)
    const legacyWithUnrelatedCursor = await req(
      ownerToken,
      '/api/intent-sessions?cursor=legacy-client-value',
    )
    expect(legacyWithUnrelatedCursor.status).toBe(200)
    expect((await legacyWithUnrelatedCursor.json()) as unknown[]).toHaveLength(3)

    const first = await req(ownerToken, '/api/intent-sessions?page=1&limit=2')
    expect(first.status).toBe(200)
    const firstPage = (await first.json()) as {
      items: Array<{ id: string; journey: { step: number; reason: string } }>
      nextCursor: string | null
    }
    expect(firstPage.items).toHaveLength(2)
    expect(firstPage.items.every((item) => item.journey.step >= 2)).toBe(true)
    expect(typeof firstPage.nextCursor).toBe('string')

    const second = await req(
      ownerToken,
      `/api/intent-sessions?page=1&limit=2&cursor=${encodeURIComponent(firstPage.nextCursor ?? '')}`,
    )
    const secondPage = (await second.json()) as {
      items: Array<{ id: string }>
      nextCursor: string | null
    }
    expect(secondPage.items).toHaveLength(1)
    expect(secondPage.nextCursor).toBeNull()
    expect(
      firstPage.items.some((firstItem) =>
        secondPage.items.some((secondItem) => secondItem.id === firstItem.id),
      ),
    ).toBe(false)

    expect((await req(ownerToken, '/api/intent-sessions?page=1&limit=0')).status).toBe(422)
    expect((await req(ownerToken, '/api/intent-sessions?page=1&cursor=not-json')).status).toBe(422)
  })

  test('archive/reopen is owner-only and cannot race an in-flight reservation', async () => {
    const created = await req(ownerToken, '/api/intent-sessions', {
      method: 'POST',
      body: JSON.stringify({ message: 'archive lifecycle' }),
    })
    const session = (await created.json()) as { id: string }
    await pollDetail(
      ownerToken,
      session.id,
      (value) => (value as { session: { inFlight: boolean } }).session.inFlight === false,
    )

    const { intentSessions } = tablesOf(db)
    await db

      .update(intentSessions)

      .set({ inFlightTurnId: ulid() })

      .where(eq(intentSessions.id, session.id))
    const blocked = await req(ownerToken, `/api/intent-sessions/${session.id}/archive`, {
      method: 'POST',
    })
    expect(blocked.status).toBe(409)
    expect(
      (await db.select().from(intentSessions).where(eq(intentSessions.id, session.id)))[0]?.status,
    ).toBe('active')

    await db

      .update(intentSessions)

      .set({ inFlightTurnId: null })

      .where(eq(intentSessions.id, session.id))
    expect(
      (await req(DAEMON_TOKEN, `/api/intent-sessions/${session.id}/archive`, { method: 'POST' }))
        .status,
    ).toBe(404)
    expect(
      (await req(ownerToken, `/api/intent-sessions/${session.id}/archive`, { method: 'POST' }))
        .status,
    ).toBe(200)
    const archived = (await (
      await req(ownerToken, `/api/intent-sessions/${session.id}`)
    ).json()) as { session: { status: string; journey: { kind: string; reason: string } } }
    expect(archived.session.status).toBe('archived')
    expect(archived.session.journey).toMatchObject({ kind: 'archived', reason: 'archived' })
    expect(
      (
        await req(ownerToken, `/api/intent-sessions/${session.id}/messages`, {
          method: 'POST',
          body: JSON.stringify({ message: 'must reopen first' }),
        })
      ).status,
    ).toBe(409)
    expect(
      (await req(ownerToken, `/api/intent-sessions/${session.id}/reopen`, { method: 'POST' }))
        .status,
    ).toBe(200)
  })

  test('v22 mount suggestions resolve actor-safe candidates and decide atomically', async () => {
    // 同上：换 stub，不重建应用。
    currentRunFn = stubQuestionsWithRequests([
      { resourceType: 'agent', name: 'mount-one', reason: 'first dependency' },
      { resourceType: 'agent', name: 'mount-two', reason: 'second dependency' },
      { resourceType: 'agent', name: 'missing-agent', reason: 'optional dependency' },
    ])
    const ids: Record<string, string> = {}
    for (const name of ['mount-one', 'mount-two']) {
      const created = await req(ownerToken, '/api/agents', {
        method: 'POST',
        body: JSON.stringify({
          name,
          description: `${name} description`,
          outputs: ['answer'],
          bodyMd: 'x',
        }),
      })
      expect(created.status).toBe(201)
      ids[name] = ((await created.json()) as { id: string }).id
    }
    await patchAgentFixture(
      db,
      { id: ids['mount-two']! },
      { ownerUserId: strangerUserId, visibility: 'public' },
    )
    const duplicate = await req(strangerToken, '/api/agents', {
      method: 'POST',
      body: JSON.stringify({
        name: 'mount-one',
        description: 'ambiguous duplicate',
        outputs: ['answer'],
        bodyMd: 'x',
      }),
    })
    expect(duplicate.status).toBe(201)
    const duplicateId = ((await duplicate.json()) as { id: string }).id
    await patchAgentFixture(db, { id: duplicateId }, { visibility: 'public' })
    const created = await req(ownerToken, '/api/intent-sessions', {
      method: 'POST',
      body: JSON.stringify({ message: 'compose from existing agents' }),
    })
    const session = (await created.json()) as { id: string }
    const detail = (await pollDetail(
      ownerToken,
      session.id,
      (value) => (value as { mountSuggestions: unknown }).mountSuggestions !== null,
    )) as {
      session: { turnSeq: number; contextRevision: number }
      mounts: unknown[]
      turns: Array<{ kind: string }>
      mountSuggestions: {
        sourceTurnId: string
        items: Array<{
          resourceType: 'agent'
          name: string
          candidates: Array<{ resourceId: string; description: string | null }>
        }>
      }
    }
    expect(detail.mountSuggestions.items.map((item) => item.name)).toEqual([
      'mount-one',
      'mount-two',
      'missing-agent',
    ])
    expect(detail.mountSuggestions.items[0]?.candidates).toHaveLength(2)
    expect(
      detail.mountSuggestions.items[0]?.candidates.some(
        (candidate) => candidate.description === 'mount-one description',
      ),
    ).toBe(true)
    expect(detail.mountSuggestions.items[2]?.candidates).toEqual([])

    const partial = await req(ownerToken, `/api/intent-sessions/${session.id}/mount-approvals`, {
      method: 'POST',
      body: JSON.stringify({
        sourceTurnId: detail.mountSuggestions.sourceTurnId,
        expectedTurnSeq: detail.session.turnSeq,
        expectedContextRevision: detail.session.contextRevision,
        decisions: [
          {
            resourceType: 'agent',
            name: 'mount-one',
            action: 'approve',
            resourceId: ids['mount-one'],
          },
        ],
      }),
    })
    expect(partial.status).toBe(422)

    const completeDecisions = [
      {
        resourceType: 'agent' as const,
        name: 'mount-one',
        action: 'approve' as const,
        resourceId: ids['mount-one'],
      },
      {
        resourceType: 'agent' as const,
        name: 'mount-two',
        action: 'approve' as const,
        resourceId: ids['mount-two'],
      },
      {
        resourceType: 'agent' as const,
        name: 'missing-agent',
        action: 'reject' as const,
      },
    ]
    const adminWrite = await req(
      DAEMON_TOKEN,
      `/api/intent-sessions/${session.id}/mount-approvals`,
      {
        method: 'POST',
        body: JSON.stringify({
          sourceTurnId: detail.mountSuggestions.sourceTurnId,
          expectedTurnSeq: detail.session.turnSeq,
          expectedContextRevision: detail.session.contextRevision,
          decisions: completeDecisions,
        }),
      },
    )
    expect(adminWrite.status).toBe(404)

    await patchAgentFixture(db, { id: ids['mount-two']! }, { visibility: 'private' })

    const failed = await req(ownerToken, `/api/intent-sessions/${session.id}/mount-approvals`, {
      method: 'POST',
      body: JSON.stringify({
        sourceTurnId: detail.mountSuggestions.sourceTurnId,
        expectedTurnSeq: detail.session.turnSeq,
        expectedContextRevision: detail.session.contextRevision,
        decisions: completeDecisions,
      }),
    })
    expect(failed.status).toBe(404)
    const afterFailed = (await (
      await req(ownerToken, `/api/intent-sessions/${session.id}`)
    ).json()) as { mounts: unknown[]; turns: Array<{ kind: string }> }
    expect(afterFailed.mounts).toEqual([])
    expect(afterFailed.turns.some((turn) => turn.kind === 'mount-approval')).toBe(false)

    await patchAgentFixture(db, { id: ids['mount-two']! }, { visibility: 'public' })

    const applied = await req(ownerToken, `/api/intent-sessions/${session.id}/mount-approvals`, {
      method: 'POST',
      body: JSON.stringify({
        sourceTurnId: detail.mountSuggestions.sourceTurnId,
        expectedTurnSeq: detail.session.turnSeq,
        expectedContextRevision: detail.session.contextRevision,
        decisions: completeDecisions,
      }),
    })
    expect(applied.status).toBe(200)
    const receipt = (await applied.json()) as {
      approved: Array<{ name: string; handle: string }>
      rejected: Array<{ name: string }>
      approvalTurnSeq: number
      resultingContextRevision: number
    }
    expect(receipt.approved.map((item) => item.name)).toEqual(['mount-one', 'mount-two'])
    expect(receipt.rejected.map((item) => item.name)).toEqual(['missing-agent'])
    expect(receipt.approvalTurnSeq).toBe(detail.session.turnSeq + 1)
    expect(receipt.resultingContextRevision).toBe(detail.session.contextRevision + 1)

    const staleReplay = await req(
      ownerToken,
      `/api/intent-sessions/${session.id}/mount-approvals`,
      {
        method: 'POST',
        body: JSON.stringify({
          sourceTurnId: detail.mountSuggestions.sourceTurnId,
          expectedTurnSeq: receipt.approvalTurnSeq,
          expectedContextRevision: receipt.resultingContextRevision,
          decisions: completeDecisions,
        }),
      },
    )
    expect(staleReplay.status).toBe(409)
    const staleBody = (await staleReplay.json()) as { error?: { code?: string }; code?: string }
    expect(staleBody.error?.code ?? staleBody.code).toBe('intent-approval-stale')

    const settled = (await (
      await req(ownerToken, `/api/intent-sessions/${session.id}`)
    ).json()) as {
      mounts: Array<{ displayName: string | null }>
      mountSuggestions: unknown
      turns: Array<{ kind: string }>
    }
    expect(settled.mounts.map((mount) => mount.displayName).sort()).toEqual([
      'mount-one',
      'mount-two',
    ])
    expect(settled.mountSuggestions).toBeNull()
    expect(settled.turns.filter((turn) => turn.kind === 'mount-approval')).toHaveLength(1)
  })

  // RFC-746: new questions are cleaned when they are read. A turn stored before that still holds what the model wrote, and
  // the page sends those texts back; refused or changed on the way in, that turn could never be answered.
  test('a question, an option and a suggestion that hold a NUL character can be answered and decided', async () => {
    currentRunFn = stubQuestionsWithRequests([
      { resourceType: 'agent', name: 'missing-agent', reason: 'optional dependency' },
    ])
    const { intentTurns } = tablesOf(db)
    const turnsOf = (sessionId: string) =>
      db
        .select()
        .from(intentTurns)
        .where(eq(intentTurns.sessionId, sessionId))
        .orderBy(asc(intentTurns.seq))
    const openQuestion = async () => {
      const created = await req(ownerToken, '/api/intent-sessions', {
        method: 'POST',
        body: JSON.stringify({ message: 'ask me first' }),
      })
      const { id } = (await created.json()) as { id: string }
      const detail = (await pollDetail(
        ownerToken,
        id,
        (value) => (value as { mountSuggestions: unknown }).mountSuggestions !== null,
      )) as {
        session: { turnSeq: number; contextRevision: number }
        mountSuggestions: { sourceTurnId: string }
      }
      const { sourceTurnId } = detail.mountSuggestions
      const source = (await turnsOf(id)).find((turn) => turn.id === sourceTurnId)
      await db
        .update(intentTurns)
        .set({
          contentJson: JSON.stringify({
            ...(JSON.parse(source?.contentJson ?? '{}') as object),
            questions: [
              {
                id: 'q\u0000',
                question: 'Continue\u0000?',
                options: ['yes\u0000', 'no'],
                multiSelect: false,
              },
            ],
            mountRequests: [{ resourceType: 'agent', name: 'missing\u0000agent' }],
          }),
        })
        .where(eq(intentTurns.id, sourceTurnId))
      return {
        id,
        position: {
          sourceTurnId,
          expectedTurnSeq: detail.session.turnSeq,
          expectedContextRevision: detail.session.contextRevision,
        },
        send: (to: string, body: unknown) =>
          req(ownerToken, `/api/intent-sessions/${id}/${to}`, {
            method: 'POST',
            body: JSON.stringify(body),
          }),
        settled: () =>
          pollDetail(
            ownerToken,
            id,
            (value) => (value as { session: { inFlight: boolean } }).session.inFlight === false,
          ),
      }
    }
    const answer = { id: 'q\u0000', picked: ['yes\u0000'] }
    const decision = { resourceType: 'agent', name: 'missing\u0000agent', action: 'reject' }
    const storedAnswer = { id: 'q\uFFFD', picked: ['yes\uFFFD'] }
    const storedDecision = { ...decision, name: 'missing\uFFFDagent' }

    const both = await openQuestion()
    const typed = await both.send('current-action', {
      ...both.position,
      clientMutationId: ulid(),
      answers: [{ ...answer, other: 'typed\u0000' }],
      decisions: [decision],
    })
    expect(typed.status).toBe(422)
    expect(await typed.json()).toMatchObject({
      code: 'text-nul-character',
      details: { field: 'answers.0.other' },
    })
    const request = {
      ...both.position,
      clientMutationId: ulid(),
      answers: [answer],
      decisions: [decision],
    }
    const accepted = await both.send('current-action', request)
    expect(accepted.status, await accepted.clone().text()).toBe(202)
    await both.settled()
    // The receipt is found by a digest of the request as it came in.
    const replayed = await both.send('current-action', request)
    expect(replayed.status).toBe(200)
    expect(await replayed.json()).toMatchObject({ replayed: true })
    const written = (await turnsOf(both.id)).find((turn) => turn.kind === 'answers')
    expect(JSON.parse(written?.contentJson ?? '{}')).toMatchObject({
      answers: [storedAnswer],
      mountDecisions: [storedDecision],
    })

    const answersOnly = await openQuestion()
    const answered = await answersOnly.send('answers', { answers: [answer] })
    expect(answered.status, await answered.clone().text()).toBe(202)
    await answersOnly.settled()
    const answers = (await turnsOf(answersOnly.id)).find((turn) => turn.kind === 'answers')
    expect(JSON.parse(answers?.contentJson ?? '{}')).toEqual({ answers: [storedAnswer] })

    const decisionsOnly = await openQuestion()
    const decided = await decisionsOnly.send('mount-approvals', {
      ...decisionsOnly.position,
      decisions: [decision],
    })
    expect(decided.status, await decided.clone().text()).toBe(200)
    const receipt = (await decided.json()) as { rejected: Array<{ name: string }> }
    expect(receipt.rejected.map((item) => item.name)).toEqual(['missing\uFFFDagent'])
  })

  // Design-gate P2-2 manager boundary: `?all=1` is an ADMIN audit affordance;
  // a manager gets their own sessions only — no bypass.
  test('manager ?all=1 lists own sessions only; admin sees all', async () => {
    await req(ownerToken, '/api/intent-sessions', {
      method: 'POST',
      body: JSON.stringify({ message: 'owner session' }),
    })
    await req(managerToken, '/api/intent-sessions', {
      method: 'POST',
      body: JSON.stringify({ message: 'manager session' }),
    })
    const asManager = await req(managerToken, '/api/intent-sessions?all=1')
    expect(asManager.status).toBe(200)
    const managerRows = (await asManager.json()) as Array<{
      title: string
      ownerUserId?: string
    }>
    expect(managerRows.map((row) => row.title)).toEqual(['manager session'])
    expect(managerRows[0]?.ownerUserId).toBeUndefined()
    const asAdmin = await req(DAEMON_TOKEN, '/api/intent-sessions?all=1')
    const adminRows = (await asAdmin.json()) as Array<{ ownerUserId?: string }>
    expect(adminRows.length).toBe(2)
    expect(adminRows.every((row) => typeof row.ownerUserId === 'string')).toBe(true)

    const managerPage = await req(
      managerToken,
      '/api/intent-sessions?page=1&limit=1&status=active&all=1',
    )
    expect(managerPage.status).toBe(200)
    const managerPageBody = (await managerPage.json()) as {
      items: Array<{ title: string; ownerUserId?: string }>
      nextCursor: string | null
    }
    expect(managerPageBody.items.map((item) => item.title)).toEqual(['manager session'])
    expect(managerPageBody.items[0]?.ownerUserId).toBeUndefined()
    expect(managerPageBody.nextCursor).toBeNull()
    const adminPage = await req(
      DAEMON_TOKEN,
      '/api/intent-sessions?page=1&limit=1&status=active&all=1',
    )
    const adminPageBody = (await adminPage.json()) as {
      items: Array<{ ownerUserId?: string }>
      nextCursor: string | null
    }
    expect(adminPageBody.items).toHaveLength(1)
    expect(typeof adminPageBody.items[0]?.ownerUserId).toBe('string')
    expect(typeof adminPageBody.nextCursor).toBe('string')
  })

  // Codex impl-gate P2-4 — owner-only mutations keep the 404 shape for EVERY
  // non-owner, including the system admin who may read the session.
  test('retry/cancel keep the 404 shape for admin and manager alike', async () => {
    const created = await req(ownerToken, '/api/intent-sessions', {
      method: 'POST',
      body: JSON.stringify({ message: 'x' }),
    })
    const session = (await created.json()) as { id: string }
    await pollDetail(
      ownerToken,
      session.id,
      (d) => (d as { session: { inFlight: boolean } }).session.inFlight === false,
    )
    for (const token of [DAEMON_TOKEN, managerToken, strangerToken]) {
      for (const path of ['retry', 'cancel-turn']) {
        const res = await req(token, `/api/intent-sessions/${session.id}/${path}`, {
          method: 'POST',
        })
        expect(res.status).toBe(404)
        // Route-local code named here for route-error-code-coverage: these two
        // owner-only mutations raise `intent-session-not-found` in the ROUTE
        // (the read already succeeded for the admin), not in the service.
        const body = (await res.json()) as { error?: { code?: string }; code?: string }
        expect(body.error?.code ?? body.code).toBe('intent-session-not-found')
      }
    }
  })

  // AC-11: the resource-side provenance annotation is scoped to session
  // viewers (creator + system admin). Everyone else — and every miss — gets
  // the SAME `[]` shape: no resource-existence oracle, no foreign-activity
  // leak. Locks the real pipeline row (written by commit), not a seeded one.
  test('provenance read: creator/admin see rows, others get uniform empty', async () => {
    const created = await req(ownerToken, '/api/intent-sessions', {
      method: 'POST',
      body: JSON.stringify({ message: 'build an auditor' }),
    })
    const session = (await created.json()) as { id: string }
    const detail = (await pollDetail(
      ownerToken,
      session.id,
      (d) => (d as { currentDraft: unknown }).currentDraft !== null,
    )) as { currentDraft: { revision: number; draftHash: string } }
    const commit = await req(ownerToken, `/api/intent-sessions/${session.id}/commit`, {
      method: 'POST',
      body: JSON.stringify({
        clientMutationId: ulid(),
        draftRevision: detail.currentDraft.revision,
        draftHash: detail.currentDraft.draftHash,
        decisions: [],
      }),
    })
    expect(commit.status).toBe(200)
    const receipt = (await commit.json()) as { applied: Array<{ resourceId: string }> }
    const agentId = receipt.applied[0]?.resourceId ?? ''

    const mine = await req(ownerToken, `/api/intent-provenance/agent/${agentId}`)
    expect(mine.status).toBe(200)
    const mineRows = (await mine.json()) as Array<{ sessionId: string; sessionTitle: string }>
    expect(mineRows.length).toBe(1)
    expect(mineRows[0]?.sessionId).toBe(session.id)

    // Stranger and manager: [] even though the row exists (manager: no bypass).
    for (const token of [strangerToken, managerToken]) {
      const res = await req(token, `/api/intent-provenance/agent/${agentId}`)
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual([])
    }
    // System admin audits.
    const asAdmin = await req(DAEMON_TOKEN, `/api/intent-provenance/agent/${agentId}`)
    expect(((await asAdmin.json()) as unknown[]).length).toBe(1)

    // Unknown id → same empty shape; malformed type → intent-invalid.
    const miss = await req(ownerToken, `/api/intent-provenance/agent/${ulid()}`)
    expect(miss.status).toBe(200)
    expect(await miss.json()).toEqual([])
    const badType = await req(ownerToken, `/api/intent-provenance/nonsense/${agentId}`)
    expect(badType.status).toBe(422)
  })
})

// RFC-348 D4 — `hint` is a closed enum of INTENT_RESOURCE_TYPES (it used to be a
// free-text string the doc never rendered). A roster value is accepted; anything
// else is rejected at the route boundary (422) instead of being silently stored.
describeEachProviderHttpApplication('intent session hint (RFC-348)', SCOPE_OPTIONS, (scope) => {
  beforeEach(async () => {
    await setUp(scope)
  })

  test('roster value is accepted, free text is rejected with 422', async () => {
    const ok = await req(ownerToken, '/api/intent-sessions', {
      method: 'POST',
      body: JSON.stringify({ message: '给我一个工作流', hint: 'workflow' }),
    })
    expect(ok.status).toBe(201)
    const bad = await req(ownerToken, '/api/intent-sessions', {
      method: 'POST',
      body: JSON.stringify({ message: '给我一个工作流', hint: 'foo' }),
    })
    expect(bad.status).toBe(422)
    const body = (await bad.json()) as { error?: { code?: string }; code?: string }
    expect(JSON.stringify(body)).toContain('intent-invalid')
  })
})
