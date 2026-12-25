// RFC-739 (design §2.1, §12.2): a check asks for the designs it can be linked to, and a reconsideration is closed by the
// saved watch it was handed to. Both answers cross four modules (memory asks, Development Automation knows the designs,
// Digital Employee decides who sees a case, Task Execution decides who sees the task), and until RFC-739 they were written
// in the application graph, where no test went through them. This one asks the daemon's own routes.
import { expect, test } from 'bun:test'
import { canonicalJson, reviewHandoffRef, type GraphDesignDocument } from '@agent-workflow/shared'
import { createReviewChecks } from '@/modules/memory/application/reviewChecks'
import { createReviewCheckStore } from '@/modules/memory/infrastructure/reviewCheckStore'
import { createGraphDesignArtifacts } from '@/modules/development-automation/infrastructure/graph-development/designArtifacts'
import { createGraphDesignStore } from '@/modules/development-automation/infrastructure/graph-development/designStore'
import { EvidenceStore } from '@/modules/development-automation/infrastructure/local/fileEvidenceStore'
import { createPat } from './helpers/auth/patStore'
import { createSession } from './helpers/auth/sessionStore'
import { buildActor } from './helpers/auth/actor'
import { bookingDesign } from './helpers/graphDesign'
import {
  seedCase,
  seedEmployee,
  seedEmployeeRevision,
  seedTask,
  seedWorkflow,
} from './helpers/observationSeed'
import { describeEachProviderHttpApplication } from './helpers/providerHttpApplicationScope'
import { source } from './helpers/reviewExperiment'
import { createUser } from './helpers/userFixture'

const REPOSITORY = 'repo-a'

/** A design of the current shape with one saved watch whose alternatives end with the handoff it answers. */
function designWithWatch(id: string, caseId: string, marker: string): GraphDesignDocument {
  const document = bookingDesign()
  return {
    ...document,
    schemaVersion: 2,
    id,
    caseId,
    title: `Booking of ${caseId}`,
    obligations: document.obligations.map((obligation) => ({
      ...obligation,
      stage: 'candidate' as const,
      expectation: { sourceIds: ['request'], expected: 'one booking', inference: '', pending: '' },
      verification: {
        kind: 'manual' as const,
        owner: null,
        when: null,
        instructions: 'book twice',
      },
    })),
    decisionWatches: [
      {
        id: 'watch-1',
        requirementId: 'booking',
        source: { id: 'before', revision: 3, digest: '0'.repeat(64) },
        anchor: 'retain',
        premise: 'still valid',
        revisitWhen: 'the contract changes',
        alternatives: `Look at it again ${marker}`,
        dependencyIds: ['booking'],
        paths: [],
        decision: { label: 'retain', description: 'keep', rationale: '', tradeoff: '' },
        fingerprints: [],
        blobs: [],
      },
    ],
  } as GraphDesignDocument
}

describeEachProviderHttpApplication(
  'RFC-739 designs and watches a check can point at, asked of the daemon itself',
  { token: 'f'.repeat(64), tempPrefix: 'rfc739-handoffs-', dbVersion: 1, opencodeVersion: null },
  (scope) => {
    async function world() {
      const { app, appHome } = await scope.open()
      const { db } = scope.harness
      const account = async (username: string) =>
        createUser(db, { username, displayName: username, role: 'user', password: 'longEnough' })
      const owner = await account('check-owner')
      const stranger = await account('case-stranger')
      await seedWorkflow(db, 'reviewed-flow', 'Reviewed', '{}')
      await seedTask(db, {
        id: source.taskId,
        workflowId: 'reviewed-flow',
        status: 'done',
        startedAt: 1,
        ownerUserId: owner.id,
      })
      const designer = { name: 'Designer', typeId: 'graph-development', at: 1 }
      await seedEmployee(db, { id: 'designer', ...designer })
      await seedEmployeeRevision(db, { employeeId: 'designer', ...designer })
      for (const [id, ownerUserId] of [
        ['case-own', owner.id],
        ['case-other', stranger.id],
      ] as const)
        await seedCase(db, {
          id,
          employeeId: 'designer',
          typeId: 'graph-development',
          ownerUserId,
          createdAt: 1,
        })

      // The check itself is made without the routes: opening one needs a whole reviewed document, which is not the subject.
      const unused = async (): Promise<never> => {
        throw new Error('not part of making the check')
      }
      const actor = buildActor({
        source: 'session',
        user: { ...owner, role: 'user', status: 'active' },
      })
      const checks = createReviewChecks({
        store: createReviewCheckStore(db),
        runs: {
          visible: async () => true,
          target: unused,
          method: unused,
          planTrial: unused,
          reconcile: unused,
          commentOrigin: unused,
        },
        source: async () => ({ ...source, repoId: REPOSITORY }),
        designTargets: unused,
        watchDestination: unused,
        suggest: unused,
        handoff: unused,
        memoryStatus: unused,
      })
      const opened = await checks.create(actor, {
        requestId: 'open',
        repoId: REPOSITORY,
        taskId: source.taskId,
        docVersionId: source.docVersionId,
        commentId: source.commentId,
      })
      const handed = await checks.action(actor, opened.id, {
        action: 'handoff',
        requestId: 'hand-over',
        expectedVersion: opened.version,
        revision: 1,
        kind: 'reconsider',
        body: 'Reconsider the booking rule',
        reference: '',
      })
      const handoff = handed.handoffs[0]!
      const marker = reviewHandoffRef(opened.id, handoff.revision, handoff.id)

      const designs = createGraphDesignStore(db)
      const artifacts = createGraphDesignArtifacts(new EvidenceStore(appHome))
      const seedDesign = async (id: string, caseId: string, alternativesEnd: string) => {
        const document = designWithWatch(id, caseId, alternativesEnd)
        const artifact = await artifacts.put([
          { path: 'design.json', content: canonicalJson(document) },
        ])
        await designs.create(
          {
            id,
            caseId,
            revision: 1,
            presentationJson: '{}',
            presentationRevision: 1,
            createdAt: 1,
            updatedAt: 1,
          },
          { ...artifact, designId: id, revision: 1, requestId: `seed-${id}`, createdAt: 1 },
        )
      }
      await seedDesign('design-own', 'case-own', marker)
      await seedDesign('design-other', 'case-other', marker)

      const session = (await createSession({ db, userId: owner.id })).token
      const strangersSession = (await createSession({ db, userId: stranger.id })).token
      const limited = async (scopes: Parameters<typeof createPat>[0]['scopes']) =>
        (await createPat({ db, userId: owner.id, name: 'limited', scopes, purpose: 'general' }))
          .token
      const ask = async (token: string, path: string, body?: unknown) => {
        const reply = await app.request('/api/' + path, {
          method: body === undefined ? 'GET' : 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        })
        return { status: reply.status, body: (await reply.json()) as unknown }
      }
      const resume = (token: string, requestId: string, designId: string, watchId = 'watch-1') =>
        ask(token, `review-checks/${opened.id}/actions`, {
          action: 'resume-handoff',
          requestId,
          handoffId: handoff.id,
          watch: { designId, revision: 1, watchId },
        })
      return { check: opened.id, session, strangersSession, limited, ask, resume }
    }

    // The checks ask Collaboration who sees the task a comment was written in; that the assembly asks this was never tested.
    test('a check that came from a task somebody cannot see is not there for them', async () => {
      const { check, session, strangersSession, ask } = await world()
      const list = `review-checks?repoId=${REPOSITORY}&filter=all`
      expect(await ask(session, list)).toMatchObject({ status: 200, body: { total: 1 } })
      expect(await ask(session, `review-checks/${check}`)).toMatchObject({ status: 200 })
      expect(await ask(strangersSession, list)).toMatchObject({ status: 200, body: { total: 0 } })
      expect(await ask(strangersSession, `review-checks/${check}`)).toMatchObject({
        status: 404,
        body: { code: 'review-check-not-found' },
      })
    }, 60_000)

    test('only designs of cases the person may work on are offered, and none without the right to change them', async () => {
      const { check, session, limited, ask } = await world()
      const own = [{ id: 'design-own', title: 'Booking of case-own', revision: 1 }]
      const lookup = `review-checks/${check}?lookup=designs&designName=`
      expect(await ask(session, `${lookup}booking`)).toEqual({ status: 200, body: own })
      expect(await ask(session, `${lookup}something-else`)).toEqual({ status: 200, body: [] })
      // Every token may read designs (RFC-247). Changing the check does not make a person one who may change the case.
      const changing = await limited(['tasks:update'])
      expect(await ask(changing, `${lookup}booking`)).toEqual({ status: 200, body: [] })
      const developing = await limited(['tasks:update', 'development-missions:interact'])
      expect(await ask(developing, `${lookup}booking`)).toEqual({ status: 200, body: own })
    }, 60_000)

    test('a reconsideration is closed by the watch it was handed to, and by no other', async () => {
      const { session, resume } = await world()
      const unavailable = { status: 422, body: { ok: false, code: 'review-watch-unavailable' } }
      expect(await resume(session, 'no-such-watch', 'design-own', 'watch-2')).toMatchObject(
        unavailable,
      )
      expect(await resume(session, 'no-such-design', 'design-none')).toMatchObject(unavailable)
      // Somebody else's case answers as the case routes do: there is no such case.
      expect((await resume(session, 'other-case', 'design-other')).status).toBe(404)

      const linked = await resume(session, 'the-watch', 'design-own')
      expect(linked).toMatchObject({
        status: 200,
        body: {
          handoffs: [
            {
              state: 'linked',
              reference: 'design-own@1/watch-1',
              design: {
                designId: 'design-own',
                revision: 1,
                watchId: 'watch-1',
                caseId: 'case-own',
                requirementId: 'booking',
                sourceRevision: 3,
                anchor: 'retain',
              },
            },
          ],
        },
      })
    }, 60_000)
  },
)
