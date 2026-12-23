// RFC-395 II-pre：用户夹具改接生产 identity-access 运行时，保留原用例意图。
import { openApplicationWork } from './helpers/applicationWorkFixture'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { beforeEach, describe, expect, test } from 'bun:test'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import { eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import { CreateAgentSchema, DEFAULT_CONFIG } from '@agent-workflow/shared'
import { buildActor, type Actor } from './helpers/auth/actor'
import { resumeQueuedIntentWorkingSetsForTest as resumeQueuedIntentWorkingSets } from './helpers/intentResourceCatalogBinding'
import {
  reserveExactIntentRetry,
  reserveIntentCurrentAction,
  reserveIntentIteration,
} from '@/modules/intent/application/iteration'
import { insertUserTurnAndReserve, sessionManifest } from '@/modules/intent/application/session'
import { createIntentSession } from './helpers/intentSession'
import {
  cancelIntentTurn,
  createIntentTurnActivity,
  INTENT_BUILDER_SYSTEM_PROMPT,
} from '@/modules/intent/application/turnEngine'
import {
  activateIntentWorkingSetChange,
  retryIntentWorkingSetChange,
  submitIntentWorkingSetChange,
} from '@/modules/intent/application/workingSet'
import { createUser } from './helpers/userFixture'
import { seedBuiltinRuntimes } from './helpers/runtimeRegistryApplication'
import { createIdentityAccessRuntime } from '../src/modules/identity-access/composition'
import { composeDurableWorkOwnerAdmission } from '@/modules/identity-access/composition/authentication'
import { composeIntentPersistence } from '../src/modules/intent/composition/persistence'
import { composeIntentContextResourceAuthorizationFactory } from '../src/modules/resource-catalog/composition/intentContextAuthorization'
import { composeIntentDumpAuxiliaryQueries } from '../src/modules/intent/composition/auxiliaryQueries'
import { composeNativeIntentTurnRuntimeResolverForTest as composeIntentTurnRuntimeResolver } from './helpers/intentResourceCatalogBinding'
import type {
  IntentContextResourceAuthorization,
  IntentPersistence,
} from '../src/modules/intent/application/ports/intentPersistence'
import type {
  SystemAgentRunOptions,
  SystemAgentRunResult,
} from '@/modules/task-execution/infrastructure/local/nativeSystemAgentRun'
import { emptySystemAgentOutputEvidence } from '@/modules/task-execution/application/systemAgentRun'
import {
  intentGraphValidationForTest,
  intentResourceCatalogBinding,
} from './helpers/intentResourceCatalogBinding'
import { intentResourceVisibility } from '@/modules/intent/application/resourceCatalog'
import { runtimeRegistryPersistence } from './helpers/runtimeRegistryPersistence'
import { createAgent } from './helpers/model/resourceWrites'
import { createAgentExecutionQueries } from '@/modules/resource-catalog/infrastructure/executionResourceQueries'

import { composeDisabledOwnerRuntimeTests } from '@/modules/resource-catalog/composition/mcpRuntimeTestPersistence'
import { createRuntimeProfileRows } from '@/modules/runtime-management/composition/runtimeProfileRows'
let db: PersistenceDb
let actor: Actor
let persistence: IntentPersistence
let visibility: IntentContextResourceAuthorization

// RFC-359（AC-6）—— 这一格只读一个提示词常量，压根不碰库；此前却挂着一个建库的
// `beforeEach`，于是整份文件被算进「钉死在单引擎上」的账。夹具删掉即可。
describe('RFC-293 native compatibility', () => {
  test('intent builder keeps the ordinary runtime tool surface', () => {
    expect(INTENT_BUILDER_SYSTEM_PROMPT).toContain('ordinary runtime tools')
    expect(INTENT_BUILDER_SYSTEM_PROMPT).not.toContain('NO shell')
    expect(INTENT_BUILDER_SYSTEM_PROMPT).not.toContain('NO network')
    expect(INTENT_BUILDER_SYSTEM_PROMPT).not.toContain('NO write access')
  })
})

async function setupIntentFixture(selectedDb: PersistenceDb) {
  db = selectedDb
  persistence = composeIntentPersistence({
    createRuntimeRows: createRuntimeProfileRows,
    db,
    createAgentExecutionQueries,
    contextAuthorization: composeIntentContextResourceAuthorizationFactory(),
  })
  await seedBuiltinRuntimes(runtimeRegistryPersistence(db))
  const owner = await createUser(db, {
    username: `owner-${ulid().toLowerCase()}`,
    displayName: 'Owner',
    role: 'user',
    password: 'longEnoughPassword',
  })
  actor = buildActor({
    user: {
      id: owner.id,
      username: owner.username,
      displayName: owner.displayName,
      role: owner.role,
      status: owner.status,
    },
    source: 'session',
  })
  visibility = intentResourceVisibility(intentResourceCatalogBinding(db, actor))
}

async function createBareSession(message = 'build it') {
  return (await createIntentSession(persistence, visibility, actor, { message })).session
}

async function seedFakeRoot(sessionId: string) {
  const { intentSessions } = tablesOf(db)
  return await db
    .update(intentSessions)
    .set({
      contextManifestJson: JSON.stringify([
        {
          handle: 'res#agent#1',
          resourceType: 'agent',
          resourceId: 'legacy-resource',
          root: true,
          detail: false,
        },
      ]),
      handleWatermarkJson: JSON.stringify({ agent: 1 }),
    })
    .where(eq(intentSessions.id, sessionId))
}

async function insertDraft(sessionId: string) {
  const id = ulid()
  const hash = `sha256:${'a'.repeat(64)}`
  const { intentDrafts, intentSessions } = tablesOf(db)
  await insertOne(db, intentDrafts, {
    id,
    sessionId,
    revision: 1,
    changesetJson: JSON.stringify({ $schema_version: 1, ops: [] }),
    validationJson: JSON.stringify({ errors: [], credentialFindings: [] }),
    draftHash: hash,
    contextRevision: 0,
    createdAt: Date.now(),
  })

  await db
    .update(intentSessions)
    .set({ currentDraftId: id })
    .where(eq(intentSessions.id, sessionId))

  return { id, hash }
}

describeEachProvider('RFC-293 Intent working state', (harness) => {
  beforeEach(async () => {
    await setupIntentFixture(harness.db)
  })

  test('idle working-context save applies once and reserves its automatic successor', async () => {
    const session = await createBareSession()
    await seedFakeRoot(session.id)
    const input = {
      clientMutationId: ulid(),
      expectedTurnSeq: 1,
      expectedContextRevision: 0,
      mode: 'after-current' as const,
      delta: { additions: [], removals: ['res#agent#1'] },
    }

    const submitted = await submitIntentWorkingSetChange(
      persistence,
      visibility,
      actor,
      session.id,
      input,
      50,
    )
    expect(submitted.change.state).toBe('applied')
    if (submitted.reservation === null) throw new Error('automatic successor was not reserved')
    const { intentSessions, intentTurns } = tablesOf(db)
    const fresh = (
      await db.select().from(intentSessions).where(eq(intentSessions.id, session.id))
    )[0]!
    expect(fresh.contextRevision).toBe(1)
    expect([submitted.change.resultingTurnId, fresh.inFlightTurnId]).toEqual([
      submitted.reservation.turnId,
      submitted.reservation.turnId,
    ])
    expect(sessionManifest(fresh)[0]?.root).toBe(false)
    expect(
      (await db.select().from(intentTurns).where(eq(intentTurns.sessionId, session.id))).map(
        (t) => t.kind,
      ),
    ).toEqual(['message', 'message', 'running'])

    const replay = await submitIntentWorkingSetChange(
      persistence,
      visibility,
      actor,
      session.id,
      input,
      50,
    )
    expect(replay.change.id).toBe(submitted.change.id)
    expect(replay.reservation).toBeNull()
  })

  test('running save queues, cancel drains exactly one successor, and a failed delta is replaceable', async () => {
    const session = await createBareSession()
    await seedFakeRoot(session.id)
    await insertUserTurnAndReserve(
      persistence,
      actor,
      session.id,
      'message',
      { message: 'running' },
      50,
    )
    const { intentSessions, intentWorkingSetChanges } = tablesOf(db)
    const running = (
      await db.select().from(intentSessions).where(eq(intentSessions.id, session.id))
    )[0]!
    const queued = await submitIntentWorkingSetChange(
      persistence,
      visibility,
      actor,
      session.id,
      {
        clientMutationId: ulid(),
        expectedTurnSeq: running.turnSeq,
        expectedContextRevision: running.contextRevision,
        mode: 'after-current',
        delta: { additions: [], removals: ['res#agent#1'] },
      },
      50,
    )
    expect(queued.change.state).toBe('queued')
    expect(queued.reservation).toBeNull()
    expect(await cancelIntentTurn(createIntentTurnActivity(), persistence, actor, session.id)).toBe(
      true,
    )
    const drained = await activateIntentWorkingSetChange(
      persistence,
      visibility,
      actor,
      session.id,
      50,
    )
    expect(drained.reservation).not.toBeNull()
    expect(
      (await activateIntentWorkingSetChange(persistence, visibility, actor, session.id, 50))
        .reservation,
    ).toBeNull()

    const failedSession = await createBareSession('fail and replace')
    const failed = await submitIntentWorkingSetChange(
      persistence,
      visibility,
      actor,
      failedSession.id,
      {
        clientMutationId: ulid(),
        expectedTurnSeq: 1,
        expectedContextRevision: 0,
        mode: 'after-current',
        delta: { additions: [], removals: ['res#agent#404'] },
      },
      50,
    )
    expect(failed.change.state).toBe('failed')
    expect(
      (
        await retryIntentWorkingSetChange(
          persistence,
          visibility,
          actor,
          failedSession.id,
          failed.change.id,
          50,
        )
      ).change?.state,
    ).toBe('failed')
    await seedFakeRoot(failedSession.id)
    const replacement = await submitIntentWorkingSetChange(
      persistence,
      visibility,
      actor,
      failedSession.id,
      {
        clientMutationId: ulid(),
        expectedTurnSeq: 1,
        expectedContextRevision: 0,
        mode: 'after-current',
        replacesChangeId: failed.change.id,
        delta: { additions: [], removals: ['res#agent#1'] },
      },
      50,
    )
    expect(replacement.change.state).toBe('applied')
    expect(
      (
        await db
          .select()
          .from(intentWorkingSetChanges)
          .where(eq(intentWorkingSetChanges.id, failed.change.id))
      )[0]?.state,
    ).toBe('canceled')
  })

  test('refine keeps the source current; discard is permanent across failure retry', async () => {
    const session = await createBareSession()
    const draft = await insertDraft(session.id)
    const refined = await reserveIntentIteration(
      persistence,
      actor,
      session.id,
      {
        mode: 'refine-current',
        clientMutationId: ulid(),
        expectedTurnSeq: 1,
        expectedContextRevision: 0,
        sourceDraftId: draft.id,
        sourceDraftHash: draft.hash,
        feedback: 'make it simpler',
      },
      50,
    )
    expect(refined.reservation).not.toBeNull()
    const { intentSessions, intentDraftResolutions, intentTurns } = tablesOf(db)
    expect(
      (await db.select().from(intentSessions).where(eq(intentSessions.id, session.id)))[0]
        ?.currentDraftId,
    ).toBe(draft.id)
    expect(await cancelIntentTurn(createIntentTurnActivity(), persistence, actor, session.id)).toBe(
      true,
    )

    const afterRefine = (
      await db.select().from(intentSessions).where(eq(intentSessions.id, session.id))
    )[0]!
    const regenerated = await reserveIntentIteration(
      persistence,
      actor,
      session.id,
      {
        mode: 'regenerate',
        clientMutationId: ulid(),
        expectedTurnSeq: afterRefine.turnSeq,
        expectedContextRevision: 0,
        sourceDraftId: draft.id,
        sourceDraftHash: draft.hash,
      },
      50,
    )
    expect(regenerated.reservation).not.toBeNull()
    expect(
      (await db.select().from(intentSessions).where(eq(intentSessions.id, session.id)))[0]
        ?.currentDraftId,
    ).toBeNull()
    expect(
      (
        await db
          .select()
          .from(intentDraftResolutions)
          .where(eq(intentDraftResolutions.draftId, draft.id))
      )[0]?.reason,
    ).toBe('discarded')
    expect(await cancelIntentTurn(createIntentTurnActivity(), persistence, actor, session.id)).toBe(
      true,
    )
    const failedTurn = (
      await db.select().from(intentTurns).where(eq(intentTurns.id, regenerated.receipt.agentTurnId))
    )[0]!
    const retried = await reserveExactIntentRetry(
      persistence,
      actor,
      session.id,
      {
        clientMutationId: ulid(),
        sourceTurnId: failedTurn.id,
        expectedTurnSeq: failedTurn.seq,
        expectedContextRevision: 0,
      },
      50,
    )
    expect(retried.reservation).not.toBeNull()
    expect(
      (await db.select().from(intentSessions).where(eq(intentSessions.id, session.id)))[0]
        ?.currentDraftId,
    ).toBeNull()
    expect(
      (
        await db
          .select()
          .from(intentDraftResolutions)
          .where(eq(intentDraftResolutions.draftId, draft.id))
      )[0]?.reason,
    ).toBe('discarded')
  })

  test('continues from a committed checkpoint with no current candidate', async () => {
    const session = await createBareSession()
    const { intentSessions } = tablesOf(db)
    await db.update(intentSessions).set({ commitSeq: 3 }).where(eq(intentSessions.id, session.id))

    const continued = await reserveIntentIteration(
      persistence,
      actor,
      session.id,
      {
        mode: 'continue-checkpoint',
        clientMutationId: ulid(),
        expectedTurnSeq: 1,
        expectedContextRevision: 0,
        sourceCommitSeq: 3,
        feedback: 'add a review workflow',
      },
      50,
    )
    expect(continued.reservation).not.toBeNull()
    expect(continued.receipt.replayed).toBe(false)
  })

  test('questions and resource suggestions submit as one action and one successor', async () => {
    const session = await createBareSession()
    const agent = await createAgent(
      db,
      CreateAgentSchema.parse({ name: 'auditor', description: 'Audits changes' }),
      { ownerUserId: actor.user.id, actor },
    )
    const sourceTurnId = ulid()
    const { intentTurns, intentSessions } = tablesOf(db)
    await insertOne(db, intentTurns, {
      id: sourceTurnId,
      sessionId: session.id,
      seq: 2,
      role: 'agent',
      kind: 'questions',
      contentJson: JSON.stringify({
        questions: [
          { id: 'q1', question: 'Scope?', options: ['small', 'large'], multiSelect: false },
        ],
        mountRequests: [{ resourceType: 'agent', name: 'auditor', reason: 'reuse the reviewer' }],
      }),
      contextRevision: 0,
      createdAt: Date.now(),
    })

    await db.update(intentSessions).set({ turnSeq: 2 }).where(eq(intentSessions.id, session.id))

    const input = {
      clientMutationId: ulid(),
      sourceTurnId,
      expectedTurnSeq: 2,
      expectedContextRevision: 0,
      answers: [{ id: 'q1', picked: ['small'] }],
      decisions: [
        {
          resourceType: 'agent' as const,
          name: 'auditor',
          action: 'approve' as const,
          resourceId: agent.id,
        },
      ],
    }
    const action = await reserveIntentCurrentAction(
      persistence,
      visibility,
      actor,
      session.id,
      input,
      50,
    )
    expect(action.reservation).not.toBeNull()
    const fresh = (
      await db.select().from(intentSessions).where(eq(intentSessions.id, session.id))
    )[0]!
    expect(fresh.turnSeq).toBe(4)
    expect(fresh.contextRevision).toBe(1)
    expect(
      sessionManifest(fresh)
        .filter((entry) => entry.root)
        .map((entry) => entry.resourceId),
    ).toEqual([agent.id])
    expect(
      (await db.select().from(intentTurns).where(eq(intentTurns.sessionId, session.id))).map(
        (turn) => turn.kind,
      ),
    ).toEqual(['message', 'questions', 'answers', 'running'])
    const replay = await reserveIntentCurrentAction(
      persistence,
      visibility,
      actor,
      session.id,
      input,
      50,
    )
    expect(replay.receipt).toEqual({ ...action.receipt, replayed: true })
    expect(replay.reservation).toBeNull()
  })

  // RFC-359（AC-6）—— 这一格此前住在一个 SQLite 专属的 describe 里（自建 `createInMemoryDb`），
  // 与本块判据同源却只喂一个引擎。搬进来之后 boot 恢复这条在两个引擎上各跑一遍。
  test('boot recovery resumes an idle queued working-context successor without a browser', async () => {
    const session = await createBareSession('resume after restart')
    await seedFakeRoot(session.id)
    await insertUserTurnAndReserve(
      persistence,
      actor,
      session.id,
      'message',
      { message: 'running' },
      50,
    )
    const { intentSessions, intentWorkingSetChanges } = tablesOf(db)
    const running = (
      await db.select().from(intentSessions).where(eq(intentSessions.id, session.id))
    )[0]!
    const queued = await submitIntentWorkingSetChange(
      persistence,
      visibility,
      actor,
      session.id,
      {
        clientMutationId: ulid(),
        expectedTurnSeq: running.turnSeq,
        expectedContextRevision: running.contextRevision,
        mode: 'after-current',
        delta: { additions: [], removals: ['res#agent#1'] },
      },
      50,
    )
    expect(queued.change.state).toBe('queued')
    expect(await cancelIntentTurn(createIntentTurnActivity(), persistence, actor, session.id)).toBe(
      true,
    )
    const runFn = async (opts: SystemAgentRunOptions): Promise<SystemAgentRunResult> => {
      const nonce = /nonce="([^"]+)"/.exec(opts.prompt)?.[1] ?? ''
      const changeset = JSON.stringify({
        $schema_version: 1,
        ops: [
          {
            opId: 'op-1',
            action: 'create',
            resourceType: 'agent',
            tempRef: '$new:resumed',
            payload: {
              name: 'resumed-agent',
              description: 'resumed',
              outputs: ['result'],
              bodyMd: 'Resume.',
            },
          },
        ],
      })
      return {
        status: 'ok',
        exitCode: 0,
        eventText:
          `<workflow-output nonce="${nonce}">` +
          '<port name="summary">resumed</port>' +
          `<port name="changeset">${changeset}</port>` +
          '</workflow-output>',
        stderrTail: '',
        durationMs: 1,
        scratchDir: '/tmp/rfc293-resumed',
        scratchRetained: false,
        outputEvidence: emptySystemAgentOutputEvidence(),
      }
    }
    expect(
      (
        await resumeQueuedIntentWorkingSets({
          persistence,
          events: { publish: () => {} },
          work: openApplicationWork(),
          ownerAdmission: composeDurableWorkOwnerAdmission(
            createIdentityAccessRuntime({ runtimeTests: composeDisabledOwnerRuntimeTests(), db }),
          ),
          appHome: '/tmp',
          configSnapshot: DEFAULT_CONFIG,
          runtimeResolver: composeIntentTurnRuntimeResolver(persistence),
          dumpAuxiliary: composeIntentDumpAuxiliaryQueries({
            configuration: { read: () => ({}) },
            persistence,
            platformInventory: Object.freeze({
              async listRows() {
                return []
              },
            }),
          }),
          // RFC-358: 与生产装配一致——boot 恢复起的轮次同样跑工作流图校验。
          graphValidation: intentGraphValidationForTest(db),
          resourceCatalogFor: (candidate) => intentResourceCatalogBinding(db, candidate),
          runFn,
        })
      ).resumed,
    ).toBe(1)
    for (let i = 0; i < 100; i++) {
      const fresh = (
        await db.select().from(intentSessions).where(eq(intentSessions.id, session.id))
      )[0]
      if (fresh?.inFlightTurnId === null) break
      await new Promise((resolveWait) => setTimeout(resolveWait, 5))
    }
    const fresh = (
      await db.select().from(intentSessions).where(eq(intentSessions.id, session.id))
    )[0]!
    expect(fresh.inFlightTurnId).toBeNull()
    expect(fresh.currentDraftId).not.toBeNull()
    expect(
      (
        await db
          .select()
          .from(intentWorkingSetChanges)
          .where(eq(intentWorkingSetChanges.id, queued.change.id))
      )[0]?.state,
    ).toBe('applied')
  })
})
