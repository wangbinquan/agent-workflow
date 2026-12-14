// RFC-345 T4a — task-execution consumer adapter for the named Resource
// Catalog participant. Every call binds one exact authority/actor pair to one
// 只读快照事务；callers see frozen data-only snapshots.
//
// RFC-473: moved here from `services/execution/taskExecutionResources.ts` (bodies unchanged). It re-exports nothing:
// the port types live in `application/ports/taskExecutionResourceSnapshots` (public via `public/commands`) and the
// binding factory in `infrastructure/taskExecutionResourceSnapshots`.

import { WorkflowDefinitionSchema } from '@agent-workflow/shared'
import { join } from 'node:path'

import type {
  FrozenTaskExecutionResourceSnapshot,
  TaskExecutionAgentSnapshot,
  TaskExecutionMcpSnapshot,
  TaskExecutionPluginSnapshot,
  TaskExecutionResourceRequest,
} from '@/modules/resource-catalog/public/types'
import type { NativeSkillContent } from '@/modules/resource-catalog/public/types'
import type {
  TaskAgentMaterialReferences,
  TaskAgentResourceMaterial,
} from '@/modules/resource-catalog/public/participants'
import { DomainError } from '@/platform/errors/domainErrors'
import type {
  TaskExecutionResourceAuthority,
  TaskExecutionResourceAuthorityPair,
  TaskExecutionResourceBinding,
} from '../application/ports/taskExecutionResourceSnapshots'

export async function loadTaskExecutionResourceSnapshot<
  K extends TaskExecutionResourceRequest['kind'],
>(
  resourceAuthority: TaskExecutionResourceAuthority,
  request: Extract<TaskExecutionResourceRequest, { readonly kind: K }>,
): Promise<Extract<FrozenTaskExecutionResourceSnapshot, { readonly kind: K }>> {
  const loaded = await resourceAuthority.resources.loadAuthorized(resourceAuthority, [request])
  const snapshot = loaded[0]
  if (loaded.length !== 1 || snapshot === undefined || snapshot.kind !== request.kind) {
    throw new Error(`task-execution-resource-kind-mismatch:${request.kind}`)
  }
  return snapshot as Extract<FrozenTaskExecutionResourceSnapshot, { readonly kind: K }>
}

export interface TaskExecutionResolvedInjectionSpec {
  readonly agent: TaskExecutionAgentSnapshot
  readonly dependents: readonly TaskExecutionAgentSnapshot[]
  readonly skills: readonly NativeSkillContent[]
  readonly mcps: readonly TaskExecutionMcpSnapshot[]
  readonly plugins: readonly TaskExecutionPluginSnapshot[]
}

export type TaskExecutionInjectionResolution =
  | {
      readonly kind: 'ok'
      readonly spec: TaskExecutionResolvedInjectionSpec
      readonly notices: readonly []
    }
  | { readonly kind: 'failed'; readonly summary: string; readonly message: string }

/**
 * Built-in merge/commit agents are code-owned and intentionally have no
 * catalog resources. Keep that invariant explicit instead of routing them
 * back through a DB resolver or silently dropping future references.
 */
export function resolveSyntheticTaskExecutionInjection(
  agent: TaskExecutionAgentSnapshot,
): TaskExecutionInjectionResolution {
  if (
    agent.dependsOn.length > 0 ||
    agent.skills.length > 0 ||
    agent.mcp.length > 0 ||
    agent.plugins.length > 0
  ) {
    return {
      kind: 'failed',
      summary: `internal agent '${agent.name}' declares managed resources`,
      message: 'internal-agent-resources-unsupported',
    }
  }
  return {
    kind: 'ok',
    spec: Object.freeze({
      agent,
      dependents: Object.freeze([]),
      skills: Object.freeze([]),
      mcps: Object.freeze([]),
      plugins: Object.freeze([]),
    }),
    notices: [],
  }
}

/** Preserve the historical node-level typed failure boundary. */
export async function resolveTaskExecutionInjection(
  resourceAuthority: TaskExecutionResourceAuthority,
  agentId: string,
  appHome: string,
): Promise<TaskExecutionInjectionResolution> {
  try {
    const snapshot = await loadTaskExecutionResourceSnapshot(resourceAuthority, {
      kind: 'agent-injection',
      agentId,
    })
    const skills: NativeSkillContent[] = snapshot.skills.map((skill) =>
      skill.kind === 'project'
        ? { name: skill.name, sourceKind: 'project' }
        : {
            name: skill.name,
            sourceKind: 'managed',
            sourcePath: join(appHome, 'skills', skill.skillId, 'files'),
            skillId: skill.skillId,
            contentVersion: skill.contentVersion,
          },
    )
    return {
      kind: 'ok',
      spec: Object.freeze({
        agent: snapshot.root,
        dependents: snapshot.dependents,
        skills: Object.freeze(skills),
        mcps: snapshot.mcps,
        plugins: snapshot.plugins,
      }),
      notices: [],
    }
  } catch (error) {
    if (!(error instanceof DomainError)) throw error
    const details = error.details as { readonly runtimeMessage?: unknown } | undefined
    return {
      kind: 'failed',
      summary: error.message,
      message: typeof details?.runtimeMessage === 'string' ? details.runtimeMessage : error.code,
    }
  }
}

/** One per-task cache: the first authorized snapshot is immutable for this run. */
export function createTaskExecutionResourceSession(
  resourceAuthority: TaskExecutionResourceAuthorityPair & {
    readonly resources: TaskExecutionResourceBinding
  },
  appHome: string,
) {
  const injections = new Map<string, Promise<TaskExecutionInjectionResolution>>()
  const injection = (agentId: string): Promise<TaskExecutionInjectionResolution> => {
    let found = injections.get(agentId)
    if (found === undefined) {
      found = resolveTaskExecutionInjection(resourceAuthority, agentId, appHome)
      injections.set(agentId, found)
    }
    return found
  }
  return Object.freeze({ injection })
}

export type TaskExecutionResourceSession = ReturnType<typeof createTaskExecutionResourceSession>

/** Normal Task consumers retain declarations plus owner-bound content references. */
export interface TaskAgentResolvedInjectionSpec {
  readonly agent: TaskExecutionAgentSnapshot
  readonly dependents: readonly TaskExecutionAgentSnapshot[]
  readonly mcps: readonly TaskExecutionMcpSnapshot[]
  readonly material: TaskAgentResourceMaterial
}

export type TaskAgentInjectionResolution =
  | {
      readonly kind: 'ok'
      readonly spec: TaskAgentResolvedInjectionSpec
      readonly notices: readonly []
    }
  | Extract<TaskExecutionInjectionResolution, { readonly kind: 'failed' }>

export async function resolveTaskAgentInjection(
  resourceAuthority: TaskExecutionResourceAuthority,
  agentId: string,
  materialReferences: TaskAgentMaterialReferences,
): Promise<TaskAgentInjectionResolution> {
  try {
    const snapshot = await loadTaskExecutionResourceSnapshot(resourceAuthority, {
      kind: 'agent-injection',
      agentId,
    })
    const material = materialReferences.references(snapshot)
    return {
      kind: 'ok',
      spec: Object.freeze({
        agent: snapshot.root,
        dependents: snapshot.dependents,
        mcps: snapshot.mcps,
        material,
      }),
      notices: [],
    }
  } catch (error) {
    if (!(error instanceof DomainError)) throw error
    const details = error.details as { readonly runtimeMessage?: unknown } | undefined
    return {
      kind: 'failed',
      summary: error.message,
      message: typeof details?.runtimeMessage === 'string' ? details.runtimeMessage : error.code,
    }
  }
}

/** Same first-snapshot cache, with an explicit selected content dialect. */
export function createTaskAgentResourceSession(
  resourceAuthority: TaskExecutionResourceAuthorityPair & {
    readonly resources: TaskExecutionResourceBinding
  },
  materialReferences: TaskAgentMaterialReferences,
  frozenReview?: string,
) {
  if (frozenReview !== undefined)
    return createFrozenReviewAgentSession(frozenReview, materialReferences)
  const injections = new Map<string, Promise<TaskAgentInjectionResolution>>()
  const injection = (agentId: string): Promise<TaskAgentInjectionResolution> => {
    let found = injections.get(agentId)
    if (found === undefined) {
      found = resolveTaskAgentInjection(resourceAuthority, agentId, materialReferences)
      injections.set(agentId, found)
    }
    return found
  }
  return Object.freeze({ injection })
}

/** The purpose comes only from internal admission. A workflow authored with a
 * similarly named extension on an ordinary task still uses the live catalog. */
function createFrozenReviewAgentSession(
  snapshot: string,
  materialReferences: TaskAgentMaterialReferences,
) {
  const definition = WorkflowDefinitionSchema.parse(JSON.parse(snapshot))
  return Object.freeze({
    async injection(agentId: string): Promise<TaskAgentInjectionResolution> {
      const row = definition.nodes.find(
        (node) => node.kind === 'agent-single' && node.agentId === agentId,
      )
      const agent = row?.reviewFrozenAgent as TaskExecutionAgentSnapshot | undefined
      if (
        !agent ||
        agent.id !== agentId ||
        agent.permission['*'] !== 'deny' ||
        Object.values(agent.permission).some((v) => v !== 'deny')
      ) {
        return {
          kind: 'failed',
          message: 'review-agent-snapshot-missing',
          summary: 'Required immutable review agent unavailable',
        }
      }
      return resolveSyntheticTaskAgentInjection(agent, materialReferences)
    },
  })
}

/** Synthetic declarations keep their original zero-resource check and failure. */
export function resolveSyntheticTaskAgentInjection(
  agent: TaskExecutionAgentSnapshot,
  materialReferences: TaskAgentMaterialReferences,
): TaskAgentInjectionResolution {
  const resolved = resolveSyntheticTaskExecutionInjection(agent)
  if (resolved.kind === 'failed') return resolved
  return {
    kind: 'ok',
    spec: Object.freeze({
      agent: resolved.spec.agent,
      dependents: resolved.spec.dependents,
      mcps: resolved.spec.mcps,
      material: materialReferences.references({
        kind: 'agent-injection',
        root: resolved.spec.agent,
        dependents: resolved.spec.dependents,
        mcps: resolved.spec.mcps,
        skills: [],
        plugins: [],
      }),
    }),
    notices: [],
  }
}

export type TaskAgentResourceSession = ReturnType<typeof createTaskAgentResourceSession>
