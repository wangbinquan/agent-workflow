// RFC-737 (design §3): what a review comparison may run and how it starts one, moved out of the assembly file into
// `application/reviewRunLaunch.ts`. A method is limited when one of its agents cannot work without tools or its runtime
// cannot be read; a comparison starts as an internal task in the name of its owner.
import { describe, expect, test } from 'bun:test'
import { reviewWorkflowTemplate, type ReviewSample } from '@agent-workflow/shared'
import {
  createReviewLaunch,
  type ReviewLaunchInput,
} from '@/modules/task-execution/application/reviewRunLaunch'
import { author, budget } from './helpers/reviewExperiment'

const AGENT = {
  id: 'agent-1',
  name: 'inspector',
  updatedAt: 7,
  bodyMd: 'You inspect.',
  runtime: 'reviews',
  outputs: ['reviewResult'],
  permission: { '*': 'deny' },
  dependsOn: [],
  mcp: [],
  skills: [],
  plugins: [],
}
const WORKFLOW = {
  id: 'workflow-1',
  version: 4,
  name: 'inspection',
  definition: reviewWorkflowTemplate(AGENT),
}

/** The runtime `reviews` as the registry describes it: a pinned model and a registration with its revision. */
const RUNTIME = {
  protocol: 'claude-code',
  model: 'claude-opus-5-6-20261101',
  variant: null,
  temperature: null,
  steps: null,
  maxSteps: null,
  isSandbox: false,
  configDir: null,
  observationIdentity: { registrationId: 'registration-1', configurationRevision: 0 },
}

function launchWith(change: {
  readonly runtime?: ReviewLaunchInput['runtime']
  readonly toolFree?: readonly string[]
  readonly workflows?: readonly unknown[]
  readonly delegated?: ReviewLaunchInput['delegatedRequests']['forTaskExecution']
}) {
  const launched: unknown[] = []
  const asked: string[] = []
  const workflows = [...(change.workflows ?? [WORKFLOW, WORKFLOW])]
  const pair = {
    actor: author,
    resources: {
      loadAuthorized: async (_pair: unknown, requests: readonly { readonly kind: string }[]) =>
        requests.map((request) => {
          if (request.kind === 'agent-injection') return { ...request, root: AGENT }
          const workflow = workflows.shift()
          return workflow === undefined ? { kind: 'absent' } : { ...request, workflow }
        }),
    },
  }
  const launch = createReviewLaunch({
    kernel: { launch: async (request: unknown) => void launched.push(request) },
    runtimes: {
      capabilitiesOf: (kind: string) => {
        asked.push(kind)
        return { toolFreeReview: (change.toolFree ?? ['claude-code']).includes(kind) }
      },
    },
    authority: () => pair,
    delegatedRequests: { forTaskExecution: change.delegated ?? (async () => ({ actor: author })) },
    resources: pair.resources,
    runtime: change.runtime ?? (async () => RUNTIME),
  } as unknown as ReviewLaunchInput)
  return { launch, launched, asked, pair }
}

describe('what a review comparison may run', () => {
  test('an agent whose runtime works without tools does not limit the method', async () => {
    const { launch, asked } = launchWith({})
    const { method } = await launch.method(author, WORKFLOW.id)
    expect(method.limitations.filter((each) => each.startsWith('unsupported-runtime'))).toEqual([])
    expect(method.limitations.filter((each) => each.startsWith('runtime-unavailable'))).toEqual([])
    expect(method.agents.map((agent) => agent.runtimeId)).toEqual(['registration-1'])
    expect(asked).toEqual(['claude-code'])
  })

  test('a runtime that needs its tools limits it, and so does a protocol nobody here knows', async () => {
    const needsTools = launchWith({ toolFree: [] })
    expect((await needsTools.launch.method(author, WORKFLOW.id)).method.limitations).toContain(
      'unsupported-runtime:inspect',
    )

    // The capabilities of an unknown protocol are not asked for: that question throws.
    const unknown = launchWith({
      runtime: async () => ({ ...RUNTIME, protocol: 'of-another-age' }),
    })
    expect((await unknown.launch.method(author, WORKFLOW.id)).method.limitations).toContain(
      'unsupported-runtime:inspect',
    )
    expect(unknown.asked).toEqual([])
  })

  test('a runtime that is not registered, or cannot be read, limits it', async () => {
    const { observationIdentity: _identity, ...unregistered } = RUNTIME
    const withoutIdentity = launchWith({ runtime: async () => unregistered })
    expect((await withoutIdentity.launch.method(author, WORKFLOW.id)).method.limitations).toContain(
      'unsupported-runtime:inspect',
    )

    const gone = launchWith({ runtime: () => Promise.reject(new Error('no such runtime')) })
    expect((await gone.launch.method(author, WORKFLOW.id)).method.limitations).toEqual(
      expect.arrayContaining(['runtime-unavailable:agent-1', 'missing-agent:inspect']),
    )
  })

  test('a workflow the person cannot see, or one saved between the two reads, is refused', async () => {
    const hidden = launchWith({ workflows: [] })
    await expect(hidden.launch.method(author, WORKFLOW.id)).rejects.toMatchObject({
      code: 'review-workflow-unavailable',
    })
    const changed = launchWith({ workflows: [WORKFLOW, { ...WORKFLOW, version: 5 }] })
    await expect(changed.launch.method(author, WORKFLOW.id)).rejects.toMatchObject({
      code: 'review-method-changed',
    })
  })
})

describe('starting one run of a comparison', () => {
  const plan = {
    taskId: 'task-1',
    purpose: 'evaluation',
    budget,
  } as unknown as Parameters<ReturnType<typeof createReviewLaunch>['launch']>[1]
  const sample = { schemaVersion: 1, sampleId: 'sample-1' } as unknown as ReviewSample

  test('it is an internal task of its owner, without a repository, under the planned id and budget', async () => {
    const owners: unknown[] = []
    const { launch, launched, pair } = launchWith({
      delegated: async (asked) => {
        owners.push(asked)
        return { actor: author } as never
      },
    })
    await launch.launch('author', plan, WORKFLOW, sample)
    expect(owners).toEqual([{ ownerUserId: 'author', taskId: 'task-1' }])
    expect(launched).toMatchObject([
      {
        actor: author,
        resourceAuthority: pair,
        invoker: { type: 'user', launchKind: 'direct-json' },
        task: {
          name: 'evaluation task-1',
          scratch: true,
          inputs: { reviewSample: '{"sampleId":"sample-1","schemaVersion":1}' },
          ...budget,
        },
        subject: {
          subject: { kind: 'workflow', sourceId: 'workflow-1' },
          workflowName: 'inspection',
          workflowVersion: 4,
          workflowSnapshot: WORKFLOW.definition,
          builtin: false,
        },
        internal: {
          catalogVisibility: 'internal',
          preallocatedTaskId: 'task-1',
          executionPurpose: 'evaluation',
        },
      },
    ])
  })

  test('an owner who may not run it any more starts nothing', async () => {
    const { launch, launched } = launchWith({ delegated: async () => null })
    await expect(launch.launch('author', plan, WORKFLOW, sample)).rejects.toMatchObject({
      code: 'review-owner-unavailable',
    })
    expect(launched).toEqual([])
  })
})
