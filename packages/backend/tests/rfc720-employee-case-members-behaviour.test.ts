// RFC-720 (RFC-294 S21 step 2) — the employee case membership rules leave bootstrap for digital-employee's application;
// these behaviour tests were written first and ran green on HEAD 00d781f73 (both engines) before the move.
//
// ① the members routes (`GET` / `PUT /api/employee-cases/:id/members`): a scripted walk over owner, collaborator,
//    observer, stranger, bypass, the daemon token, inactive and system references, owner transfers and duplicates —
//    statuses, bodies, error codes and the `employee-case.members.changed` frames with their audiences equal the
//    transcript recorded on HEAD (`fixtures/rfc720-employee-case-members-transcript.json`; member rows sorted, their
//    order being the engine's row order), every frame delivered before the response resolved; the launch route's
//    collaborator check (`POST /api/digital-employees/:id/cases`, the same active-account rule before any launch) too;
// ② the graph design's "case changed" callback (no behaviour test pinned it before RFC-720): the
//    `employee-case.changed` frame carries the case's members ∪ owner, the tasks-list gate lets exactly them (and
//    `tasks:read:all`) through, and a failing read is logged as `graph design refresh unavailable` without failing the
//    graph write that announced it.
import { describe, expect, test } from 'bun:test'
import { canonicalJson, type GraphDesignDocument } from '@agent-workflow/shared'
import { createLocalGraphDevelopmentArtifactPort } from '@/modules/development-automation/composition/evidenceStaging'
import { createGraphDesignArtifacts } from '@/modules/development-automation/infrastructure/graph-development/designArtifacts'
import { createGraphDesignStore } from '@/modules/development-automation/infrastructure/graph-development/designStore'
import type { TasksListBroadcastContext } from '@/modules/runtime-management/public/types'
import type { TasksListRealtimeTopic } from '@/modules/task-execution/composition'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { TasksListWsMessage } from '@agent-workflow/shared'
import { buildActor } from './helpers/auth/actor'
import {
  EMPLOYEE_CASE_DAEMON_TOKEN,
  employeeCaseMembersTranscript,
  seedEmployeeCase,
  seedEmployeeCaseMember,
  type TranscriptStep,
} from './helpers/employeeCaseMembersTranscript'
import { eventually } from './helpers/eventually'
import { bookingDesign } from './helpers/graphDesign'
import { describeEachProviderHttpApplication } from './helpers/providerHttpApplicationScope'
import { useScopedLogger } from './helpers/scopedLogger'
import { WS_CHANNELS } from './helpers/realtimeWebSocketChannels'
import { createUser } from './helpers/userFixture'
import golden from './fixtures/rfc720-employee-case-members-transcript.json'

const OPTIONS = {
  token: EMPLOYEE_CASE_DAEMON_TOKEN,
  opencodeVersion: '1.14.25',
  dbVersion: 1,
  tempPrefix: 'aw-rfc720-members-',
} as const

/** Member rows in user-id order: the panel lists them in the engine's row order, which differs between engines. */
function canonical(transcript: readonly TranscriptStep[]): unknown {
  return transcript.map((step) => {
    const body = step.body as { members?: { user: { id: string } }[] } | null
    if (body === null || typeof body !== 'object' || !Array.isArray(body.members)) return step
    return {
      ...step,
      body: {
        ...body,
        members: [...body.members].sort((a, b) =>
          a.user.id < b.user.id ? -1 : a.user.id > b.user.id ? 1 : 0,
        ),
      },
    }
  })
}

describeEachProviderHttpApplication('RFC-720 ① employee case members routes', OPTIONS, (scope) => {
  test('the walk equals the transcript recorded on HEAD (bodies, codes, frames, audiences)', async () => {
    const opened = await scope.open()
    const transcript = await employeeCaseMembersTranscript({
      db: scope.harness.db,
      app: opened.app,
      tasksList: opened.realtimeTopics.tasksList,
    })
    expect(canonical(transcript)).toEqual(golden)
  }, 60_000)
})

interface Delivered {
  readonly message: TasksListWsMessage
  readonly context: TasksListBroadcastContext | undefined
}

function listen(topic: TasksListRealtimeTopic): { frames: Delivered[]; stop: () => void } {
  const frames: Delivered[] = []
  const stop = topic.subscribe(topic.key, (message, context) => frames.push({ message, context }))
  return { frames, stop }
}

/** A graph design for `caseId` in the application's own stores (rows and the standalone artifact root). */
async function seedGraphDesign(db: PersistenceDb, appHome: string, caseId: string) {
  const value: GraphDesignDocument = { ...bookingDesign(), id: `design-${caseId}`, caseId }
  const artifacts = createGraphDesignArtifacts(createLocalGraphDevelopmentArtifactPort(appHome))
  const artifact = await artifacts.put([{ path: 'design.json', content: canonicalJson(value) }])
  await createGraphDesignStore(db).create(
    {
      id: value.id,
      caseId,
      revision: 1,
      presentationJson: '{}',
      presentationRevision: 1,
      createdAt: 1,
      updatedAt: 1,
    },
    { ...artifact, designId: value.id, revision: 1, requestId: 'initial', createdAt: 1 },
  )
  return value.id
}

async function account(db: PersistenceDb, name: string, role: 'admin' | 'user' = 'user') {
  const row = await createUser(db, {
    username: `rfc720-graph-${name}`,
    displayName: name,
    role,
    password: 'longEnoughPassword',
  })
  return buildActor({
    user: { id: row.id, username: row.username, displayName: name, role, status: 'active' },
    source: 'session',
  })
}

describeEachProviderHttpApplication(
  'RFC-720 ② graph design “case changed” audience',
  OPTIONS,
  (scope) => {
    test('members ∪ owner hear employee-case.changed; the tasks-list gate lets nobody else through', async () => {
      const opened = await scope.open()
      const db = scope.harness.db
      const owner = await account(db, 'owner')
      const collaborator = await account(db, 'collaborator')
      const observer = await account(db, 'observer')
      const stranger = await account(db, 'stranger')
      const auditor = await account(db, 'auditor', 'admin')
      const caseId = await seedEmployeeCase(db, owner.user.id)
      await seedEmployeeCaseMember(db, caseId, collaborator.user.id, 'collaborator')
      await seedEmployeeCaseMember(db, caseId, observer.user.id, 'observer')
      const designId = await seedGraphDesign(db, opened.appHome, caseId)
      const { frames, stop } = listen(opened.realtimeTopics.tasksList)
      try {
        await opened.modules.digitalEmployee.graph.queries.savePresentation(designId, {
          expectedRevision: 1,
          views: {},
        })
        await eventually(
          async () => frames.length,
          (count) => count > 0,
          { what: 'employee-case.changed frame' },
        )
        expect(frames).toHaveLength(1)
        const [{ message, context }] = frames as [Delivered]
        expect(message).toEqual({ type: 'employee-case.changed', caseId })
        expect(context?.kind).toBe('employee-case.members-changed-audience')
        if (context?.kind !== 'employee-case.members-changed-audience') return
        expect(context.caseId).toBe(caseId)
        expect([...context.visibleUserIds].sort()).toEqual(
          [owner.user.id, collaborator.user.id, observer.user.id].sort(),
        )
        const gate = WS_CHANNELS['tasks-list'].frameGate!
        const hears = async (actor: typeof owner) =>
          await gate({ actor, cache: new Map() }, message, context)
        for (const member of [owner, collaborator, observer]) expect(await hears(member)).toBe(true)
        expect(await hears(stranger)).toBe(false)
        // tasks:read:all sees every case frame (the gate's rule, unchanged by RFC-720).
        expect(await hears(auditor)).toBe(true)
      } finally {
        stop()
      }
    }, 60_000)

    test('a case without an owner: its members only', async () => {
      const opened = await scope.open()
      const db = scope.harness.db
      const observer = await account(db, 'lone-observer')
      const caseId = await seedEmployeeCase(db, null)
      await seedEmployeeCaseMember(db, caseId, observer.user.id, 'observer')
      const designId = await seedGraphDesign(db, opened.appHome, caseId)
      const { frames, stop } = listen(opened.realtimeTopics.tasksList)
      try {
        await opened.modules.digitalEmployee.graph.queries.savePresentation(designId, {
          expectedRevision: 1,
          views: {},
        })
        await eventually(
          async () => frames.length,
          (count) => count > 0,
          { what: 'employee-case.changed frame' },
        )
        const context = frames[0]!.context
        expect(context?.kind).toBe('employee-case.members-changed-audience')
        if (context?.kind !== 'employee-case.members-changed-audience') return
        expect([...context.visibleUserIds]).toEqual([observer.user.id])
      } finally {
        stop()
      }
    }, 60_000)

    test('a failing read is logged as `graph design refresh unavailable`; the graph write still succeeds and nothing is published', async () => {
      const opened = await scope.open()
      const db = scope.harness.db
      // The design names a case that does not exist: the member read throws `employee-case-not-found`.
      const caseId = 'rfc720-case-without-row'
      const designId = await seedGraphDesign(db, opened.appHome, caseId)
      const lines: string[] = []
      const { frames, stop } = listen(opened.realtimeTopics.tasksList)
      const logger = useScopedLogger()
      logger.setStdoutWriter((line) => {
        lines.push(line)
      })
      logger.configure({ jsonMode: true })
      try {
        await opened.modules.digitalEmployee.graph.queries.savePresentation(designId, {
          expectedRevision: 1,
          views: {},
        })
        const warned = await eventually(
          async () =>
            lines
              .map((line) => JSON.parse(line) as Record<string, unknown>)
              .filter((entry) => entry.message === 'graph design refresh unavailable'),
          (found) => found.length > 0,
          { what: 'graph design refresh warning' },
        )
        expect(warned).toHaveLength(1)
        expect(warned[0]).toMatchObject({ level: 'warn', service: 'daemon', caseId })
        expect(String(warned[0]!.error)).toContain('employee case not found')
        expect(frames).toEqual([])
      } finally {
        stop()
        logger.restore()
      }
    }, 60_000)
  },
)

describe('RFC-720 ① the recorded transcript', () => {
  test('covers every route outcome the walk is meant to pin', () => {
    const steps = golden as { step: string; status: number; body: unknown; frames: unknown[] }[]
    expect(steps.length).toBeGreaterThanOrEqual(30)
    expect(new Set(steps.map((s) => s.status))).toEqual(new Set([200, 403, 404, 422]))
    expect(steps.filter((s) => s.frames.length > 0).length).toBeGreaterThanOrEqual(7)
    // Every refusal the walk pins, by status and code: the route's body errors, the inactive references (the members
    // routes and the launch route), the owner gate and the not-found answers. A golden re-recorded from a walk that
    // lost one of them would still match the walk; this keeps the list of pinned outcomes honest.
    const refusals = new Map<string, readonly [number, string]>()
    for (const step of steps) {
      const body = step.body as { code?: unknown } | null
      if (step.status === 200 || body === null || typeof body !== 'object') continue
      if (typeof body.code !== 'string') continue
      refusals.set(`${step.status} ${body.code}`, [step.status, body.code])
    }
    expect([...refusals.keys()].sort().map((key) => refusals.get(key))).toEqual([
      [403, 'forbidden'],
      [404, 'employee-case-not-found'],
      [404, 'employee-definition-not-found'],
      [422, 'members-invalid'],
      [422, 'members-user-invalid'],
    ])
  })
})
