// RFC-737: which of the two kinds of development employees a round belongs to, what a daemon does for the graph employees
// when it starts, and what an ended execution sets off. These rules used to stand in bootstrap and in the composition.
import { describe, expect, test } from 'bun:test'
import type { EmployeeCaseDetailProjectionInputV1 } from '@/modules/digital-employee/public/types'
import {
  joinPlatformToolCatalogs,
  platformWorkItemsByPlan,
} from '@/modules/development-automation/application/adapters/digital-employee-adapter'
import { employeeWorkspaceByPlan } from '@/modules/development-automation/application/adapters/task-execution-adapter'
import { developmentEmployeeTypePackage } from '@/modules/development-automation/application/employeeTypePackageRegistration'
import { createMissionTerminalObservations } from '@/modules/development-automation/application/executionTerminalObserver'
import { createGraphCaseDetailProjection } from '@/modules/development-automation/application/graph-development/caseDetailProjection'
import { GRAPH_DELIVERY_EMPLOYEE_TYPE } from '@/modules/development-automation/application/graph-development/deliveryLifecycle'
import {
  GRAPH_CONTEXT_TYPE,
  GRAPH_EMPLOYEE_TYPE,
} from '@/modules/development-automation/application/graph-development/employeeType'
import { createGraphEmployeeStart } from '@/modules/development-automation/application/graph-development/graphStart'
import { createMissionCollaborationQuery } from '@/modules/development-automation/application/missionCollaboration'
import { createRevisionContentReader } from '@/modules/development-automation/infrastructure/configResourceStore'

const plan = (typeId: string) => ({
  roundRef: 'round-1',
  executionNonce: 'nonce',
  caseRef: { id: 'case-1' },
  employeeTypeRef: { typeId, revision: 1 },
  workItemRef: 'design-and-clarify',
  inputEnvelopeJson: '{}',
})
const graphPlan = plan(GRAPH_EMPLOYEE_TYPE.typeId)
const developmentPlan = plan('development')

describe('whose round it is', () => {
  test('the workspace is prepared by the kind of employee the plan names', async () => {
    const steps: string[] = []
    const workspaces = (name: string) =>
      ({
        prepare: async () => void steps.push(`${name} prepares`),
        validate: async () => void steps.push(`${name} validates`),
      }) as never
    const frozen: Record<string, object | null> = {
      'graph-round': { planJson: JSON.stringify(graphPlan) },
      'development-round': { planJson: JSON.stringify(developmentPlan) },
      'unknown-round': null,
    }
    const workspace = employeeWorkspaceByPlan({
      rounds: { frozenPlan: async (ref: string) => frozen[ref] } as never,
      graph: workspaces('graph'),
      development: workspaces('development'),
    })
    await workspace.prepare({ planJson: JSON.stringify(graphPlan) } as never)
    await workspace.prepare({ planJson: JSON.stringify(developmentPlan) } as never)
    for (const roundRef of Object.keys(frozen)) await workspace.validate({ roundRef } as never)
    expect(steps).toEqual([
      'graph prepares',
      'development prepares',
      'graph validates',
      'development validates',
      'development validates',
    ])
  })

  test('a platform work item is carried out by the same kind, with the context it was given', async () => {
    const done: unknown[] = []
    const executor = (name: string) =>
      ({
        execute: async (...given: unknown[]) => {
          done.push([name, ...given])
          return name
        },
      }) as never
    const items = platformWorkItemsByPlan({
      graph: executor('graph'),
      development: executor('development'),
    })
    const context = { publicationSubject: { kind: 'system' } }
    expect(await items.execute(graphPlan as never, context as never)).toBe('graph')
    expect(await items.execute(developmentPlan as never, context as never)).toBe('development')
    expect(done).toEqual([
      ['graph', graphPlan, context],
      ['development', developmentPlan, context],
    ])
  })
})

describe('one catalog of platform tools', () => {
  const steps: string[] = []
  const catalog = (name: string, known: readonly string[]) => {
    const answer = (idJson: string) => {
      const { id } = JSON.parse(idJson) as { id: string }
      return known.includes(id) ? `${name} ${id}` : null
    }
    return {
      load: async () => void steps.push(`${name} loads`),
      listJson: () => JSON.stringify(known.map((id) => ({ id, from: name }))),
      getRevisionJson: answer,
      resolveCompatibleRevisionJson: answer,
      isPlatformTool: (id: string) => known.includes(id),
    }
  }
  const joined = joinPlatformToolCatalogs({
    agentTemplates: {} as never,
    generated: catalog('generated', ['a', 'both']),
    graph: catalog('graph', ['both', 'g']),
  })

  test('a listing shows the generated tools before those of the graph', () => {
    expect(JSON.parse(joined.listJson('{}', 'plan'))).toEqual([
      { id: 'a', from: 'generated' },
      { id: 'both', from: 'generated' },
      { id: 'both', from: 'graph' },
      { id: 'g', from: 'graph' },
    ])
  })

  test('a tool asked for by its id is the one of the graph when the graph knows it', () => {
    const ask = (id: string) => [
      joined.getRevisionJson(JSON.stringify({ id })),
      joined.resolveCompatibleRevisionJson(JSON.stringify({ id }), '{}', 'plan'),
      joined.isPlatformTool(id),
    ]
    expect(ask('both')).toEqual(['graph both', 'graph both', true])
    expect(ask('a')).toEqual(['generated a', 'generated a', true])
    expect(ask('g')).toEqual(['graph g', 'graph g', true])
    expect(ask('mine')).toEqual([null, null, false])
  })
})

describe('what a start does for the graph employees', () => {
  const route = { routeRef: 'build', displayName: 'Build', description: '', fallback: true }
  const delivery = (workItemRef: string) => [
    {
      id: `delivery:${workItemRef}`,
      publishedRevision: 1,
      selection: 'selectable',
      content: {
        typeRef: GRAPH_DELIVERY_EMPLOYEE_TYPE,
        workItemRef,
        dispatchRouteDefinitions: [route],
        acceptedDispatchRoutes: [{ classifierWorkItemRef: 'classify-pipeline', routeRefs: ['*'] }],
      },
    },
  ]
  const start = (steps: unknown[], own: (workItemRef: string) => readonly object[]) =>
    createGraphEmployeeStart({
      employeesReady: async () => {
        await Bun.sleep(1)
        steps.push('employees ready')
      },
      recover: async () => {
        await Bun.sleep(1)
        steps.push('recovered')
      },
      graphTools: {
        listJson: (typeRefJson, workItemRef) => {
          expect(JSON.parse(typeRefJson)).toEqual(GRAPH_EMPLOYEE_TYPE)
          return JSON.stringify(own(workItemRef))
        },
      },
      platformTools: { listJson: (_type, workItemRef) => JSON.stringify(delivery(workItemRef)) },
      jobs: {
        ensure: async (job) => void steps.push(['published', job]),
        ensureDraft: async (job) => void steps.push(['draft', job.id]),
      },
    })

  test('employees are ready first, then interrupted planning goes on, then the shipped jobs exist: two published, one a draft', async () => {
    const steps: unknown[] = []
    await start(steps, (workItemRef) => [
      { id: `first:${workItemRef}`, publishedRevision: 4 },
      { id: `second:${workItemRef}`, publishedRevision: 9 },
    ])()
    expect(steps).toMatchObject([
      'employees ready',
      'recovered',
      [
        'published',
        {
          id: 'platform:graph-development:job:v2',
          content: {
            typeRef: GRAPH_EMPLOYEE_TYPE,
            defaultToolBindings: ['design-and-clarify', 'review-design', 'implement-change'].map(
              (workItemRef) => ({
                workItemRef,
                slotRef: 'default',
                registrationRef: { id: `first:${workItemRef}`, revision: 4 },
              }),
            ),
          },
        },
      ],
      ['published', { id: 'platform:graph-development:job:mr-v3' }],
      ['draft', 'platform:graph-development:job:mr-ci-v3'],
    ])
  })

  test('a work item without a tool of its own is named, and no job is written', async () => {
    const steps: unknown[] = []
    const missing = start(steps, (workItemRef) =>
      workItemRef === 'review-design' ? [] : [{ id: 'x', publishedRevision: 1 }],
    )
    expect(await rejectionOf(missing())).toBe('graph-default-tool-missing:review-design')
    expect(steps).toEqual(['employees ready', 'recovered'])
  })
})

describe('the case page of a graph employee', () => {
  const request = (targetBranch: string | null) => ({
    caseId: 'case-1',
    designId: 'design-1',
    repositoryId: 'repo-1',
    request: { body: 'Book a room', kind: 'body', targetBranch, uploads: [] },
    consumedRevision: 0,
    basisId: null,
    basisDigest: null,
    reviewReceiptId: null,
    reviewDecision: null,
    candidateRef: null,
    candidateTreeOid: null,
    evidenceIds: [],
    result: 'designing',
  })
  const read: string[] = []
  const projection = createGraphCaseDetailProjection({
    async getByCaseId(caseId) {
      read.push(caseId)
      return null
    },
  })
  const page = async (state: object | null) => {
    const input: EmployeeCaseDetailProjectionInputV1 = {
      schemaVersion: 1,
      case: {
        id: 'case-1',
        typeRef: GRAPH_EMPLOYEE_TYPE,
        launchOrigin: 'api',
        primaryContextId: 'context-1',
      },
      contexts:
        state === null
          ? []
          : [
              {
                id: 'context-1',
                typeId: GRAPH_CONTEXT_TYPE,
                schemaVersion: 1,
                stateJson: JSON.stringify(state),
                artifactRefs: [],
                updatedAt: 1,
              },
            ],
      rounds: [],
    }
    return JSON.parse(await projection.projectJson(JSON.stringify(input))) as {
      readonly input: object
    }
  }

  test("the request comes from the graph's own context", async () => {
    read.length = 0
    expect(projection.typeId).toBe('graph-development')
    const shown = await page(request('feature'))
    expect(shown).toMatchObject({ workspace: null, changeCandidate: null, delivery: null })
    expect(shown.input).toEqual({
      source: 'api',
      ingressRef: null,
      kind: 'body',
      subjectRef: 'case-1',
      repositoryRef: 'repo-1',
      body: 'Book a room',
      externalId: null,
      uploads: [],
      executionOptions: {},
      advancedOptions: { 'working-branch': 'feature' },
    })
    expect((await page(request(null))).input).toMatchObject({ advancedOptions: {} })
    expect(read).toEqual(['case-1', 'case-1'])
  })

  test('the files that came with the request are on the page', async () => {
    const given = request(null)
    const uploads = [
      {
        artifactRef: 'artifact:plan',
        sha256: 'a'.repeat(64),
        originalName: 'plan.md',
        placement: 'repository',
        targetPath: 'docs/plan.md',
      },
    ]
    const shown = await page({ ...given, request: { ...given.request, uploads } })
    // Without the digest: the data of the page refuse a key they do not know, and the whole page with it.
    expect(shown.input).toHaveProperty('uploads', [
      {
        artifactRef: 'artifact:plan',
        originalName: 'plan.md',
        placement: 'repository',
        targetPath: 'docs/plan.md',
      },
    ])
  })

  test('a case that has not understood its request yet has a page as well', async () => {
    expect((await page(null)).input).toMatchObject({
      kind: 'unknown',
      subjectRef: 'case-1',
      repositoryRef: null,
      body: null,
    })
  })
})

test('a mission page names the missions it started with the deadline of the step that waits, and its approvals', async () => {
  const collaboration = createMissionCollaborationQuery({
    listMissionLinks: async (missionId: string) =>
      ['step-1', 'step-gone'].map((parentStepRunId) => ({
        parentStepRunId,
        childMissionId: `child of ${missionId}`,
        latestStatus: 'running',
        completionSatisfied: false,
        observedAt: 3,
      })),
    getStepRun: async (id: string) => (id === 'step-1' ? { id, deadlineAt: 77 } : null),
    listApprovalSagas: async () => [
      {
        stepRunId: 'step-2',
        externalRequestRef: 'request-9',
        latestStatus: 'pending',
        nextObserveAt: 5,
        deadlineAt: null,
        updatedAt: 4,
        leaseOwner: 'worker-1',
      },
    ],
  } as never)
  expect((await collaboration('mission-1')) as object).toEqual({
    children: [
      {
        stepRunId: 'step-1',
        childMissionId: 'child of mission-1',
        status: 'running',
        completionSatisfied: false,
        observedAt: 3,
        deadlineAt: 77,
      },
      {
        stepRunId: 'step-gone',
        childMissionId: 'child of mission-1',
        status: 'running',
        completionSatisfied: false,
        observedAt: 3,
        deadlineAt: null,
      },
    ],
    approvals: [
      {
        stepRunId: 'step-2',
        externalRequestRef: 'request-9',
        status: 'pending',
        nextObserveAt: 5,
        deadlineAt: null,
        updatedAt: 4,
      },
    ],
  })
})

test('a published revision is read decoded; one that does not exist is null', async () => {
  const revisions = createRevisionContentReader({
    getRevision: async (id: string, revision: number) =>
      id === 'known' ? { contentJson: JSON.stringify({ revision }) } : null,
  } as never)
  expect(await revisions.content('known', 3)).toEqual({ revision: 3 })
  expect(await revisions.content('unknown', 3)).toBeNull()
})

test("the development employee's package answers in JSON", () => {
  const typePackage = developmentEmployeeTypePackage
  expect(JSON.parse(typePackage.descriptorJson)).toMatchObject({
    typeRef: { typeId: 'development' },
  })
  expect(JSON.parse(typePackage.describeProcessMetricsJson!())).toMatchObject({
    reworkWorkItemRefs: expect.any(Array),
  })
  expect(() => typePackage.parseWorkScopeJson('{"unknown":1}')).toThrow()
})

describe('an ended execution', () => {
  const setup = (admitted: boolean) => {
    const launched: unknown[] = []
    const seen: unknown[] = []
    const signal = new AbortController().signal
    let settle = Promise.resolve()
    const observations = createMissionTerminalObservations({
      work: {
        launch: (kind: string, run: (given: AbortSignal) => Promise<void>, options: unknown) => {
          launched.push([kind, options])
          if (!admitted) return { admitted: false }
          settle = run(signal)
          return { admitted: true, settled: settle }
        },
      } as never,
      observer: {
        agent: async (ref, options) => void seen.push(['agent', ref, options?.signal === signal]),
        script: async (ref) => {
          seen.push(['script', ref])
          throw new Error('nobody waits for this')
        },
      },
    })
    return { observations, launched, seen, settled: () => settle.catch(() => undefined) }
  }

  test('it is observed as admitted work that stops with the service, and nobody waits for it', async () => {
    const { observations, launched, seen, settled } = setup(true)
    expect(observations.agent('exec-1')).toBeUndefined()
    await settled()
    expect(observations.script('exec-2')).toBeUndefined()
    await settled()
    expect(seen).toEqual([
      ['agent', 'exec-1', true],
      ['script', 'exec-2'],
    ])
    const work = ['mission-terminal-observation', { abortOnClose: true }]
    expect(launched).toEqual([work, work])
  })

  test('a closing service takes on no observation', () => {
    const { observations, seen } = setup(false)
    observations.agent('exec-1')
    observations.script('exec-2')
    expect(seen).toEqual([])
  })
})

async function rejectionOf(work: Promise<unknown>): Promise<string> {
  try {
    await work
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
  throw new Error('it was not refused')
}
