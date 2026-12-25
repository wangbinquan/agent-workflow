import { TaskStartOptionsSchema } from '@agent-workflow/shared'
import type { DelegatedRequestAuthorityFactory } from '@/modules/identity-access/public/participants'
import {
  isKnownRuntimeKind,
  type RuntimeCapabilityFacts,
} from '@/modules/runtime-management/public/queries'
import { ValidationError } from '@/platform/errors/domainErrors'
import type { Actor } from './ports/actor'
import type { RootTaskLaunchKernel } from './launch/rootTaskLaunch'
import type {
  TaskExecutionResourceAuthority,
  TaskExecutionResourceBinding,
} from './ports/taskExecutionResourceSnapshots'
import type { ReviewRunDependencies } from './ports/reviewRuns'
import { canonicalJson } from '../domain/executionIntent'
import {
  freezeReviewMethod,
  reviewRuntimeFacts,
  type ReviewAgentResolution,
  type ReviewRuntimeProfile,
} from '../domain/reviewExperiment'

export type ReviewLaunchInput = Pick<
  ReviewRunDependencies,
  'visible' | 'read' | 'diff' | 'available' | 'usage' | 'cancel'
> & {
  kernel: RootTaskLaunchKernel
  readonly runtimes: RuntimeCapabilityFacts
  authority(actor: Actor): TaskExecutionResourceAuthority
  /** Who a run acts as after the request that started it is gone: its owner, with the catalog's resources. */
  delegatedRequests: Pick<DelegatedRequestAuthorityFactory, 'forTaskExecution'>
  resources: TaskExecutionResourceBinding
  runtime(
    name: string | undefined,
  ): Promise<
    ReviewRuntimeProfile & { protocol: string; configDir: unknown; observationIdentity?: unknown }
  >
}

export function createReviewLaunch(
  input: ReviewLaunchInput,
): Pick<ReviewRunDependencies, 'method' | 'launch'> {
  /** A review compares what the agents say, so their runtime has to be able to work without tools. */
  const supportsToolFreeReview = (protocol: string) =>
    isKnownRuntimeKind(protocol) && input.runtimes.capabilitiesOf(protocol).toolFreeReview === true
  return {
    async method(actor, id) {
      const pair = input.authority(actor)
      const request = { kind: 'workflow-launch' as const, workflowId: id }
      const [found] = await pair.resources.loadAuthorized(pair, [request])
      if (found?.kind !== 'workflow-launch')
        throw new ValidationError('review-workflow-unavailable', 'Workflow unavailable')
      const ids = [
        ...new Set(
          found.workflow.definition.nodes.flatMap((n) =>
            n.kind === 'agent-single' && n.agentId ? [n.agentId] : [],
          ),
        ),
      ]
      const [current, ...injections] = await pair.resources.loadAuthorized(pair, [
        request,
        ...ids.map((agentId) => ({ kind: 'agent-injection' as const, agentId })),
      ])
      if (
        current?.kind !== 'workflow-launch' ||
        current.workflow.version !== found.workflow.version
      )
        throw new ValidationError('review-method-changed', 'Preview the current workflow revision')
      const agents = new Map<string, ReviewAgentResolution>()
      const unavailable: string[] = []
      for (const injection of injections) {
        if (injection.kind !== 'agent-injection') continue
        const { root } = injection
        const runtime = await input.runtime(root.runtime).catch(() => null)
        if (!runtime) {
          unavailable.push('runtime-unavailable:' + root.id)
          continue
        }
        agents.set(root.id, {
          agent: root,
          runtime: reviewRuntimeFacts(
            runtime.protocol,
            runtime,
            runtime.configDir,
            runtime.observationIdentity,
          ),
          registered: !!runtime.observationIdentity,
          toolFreeReview: supportsToolFreeReview(runtime.protocol),
        })
      }
      return freezeReviewMethod(current.workflow, agents, unavailable)
    },
    async launch(owner, plan, workflow, sample) {
      const delegated = await input.delegatedRequests.forTaskExecution({
        ownerUserId: owner,
        taskId: plan.taskId,
      })
      if (!delegated)
        throw new ValidationError('review-owner-unavailable', 'Task owner unavailable')
      await input.kernel.launch({
        actor: delegated.actor,
        resourceAuthority: { ...delegated, resources: input.resources },
        invoker: { type: 'user', launchKind: 'direct-json' },
        task: TaskStartOptionsSchema.parse({
          name: plan.purpose + ' ' + plan.taskId,
          scratch: true,
          inputs: { reviewSample: canonicalJson(sample) },
          ...plan.budget,
        }),
        subject: {
          subject: { kind: 'workflow', sourceId: workflow.id },
          workflowName: workflow.name,
          workflowVersion: workflow.version,
          workflowSnapshot: workflow.definition,
          builtin: false,
        },
        internal: {
          catalogVisibility: 'internal',
          preallocatedTaskId: plan.taskId,
          executionPurpose: plan.purpose,
        },
      })
    },
  }
}
