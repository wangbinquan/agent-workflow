import {
  cleanTextValues,
  MemoryCreateRequestSchema,
  ReviewCheckDraftFieldsSchema,
} from '@agent-workflow/shared'
import { sha256Hex } from '@/platform/contracts/hash'
import { ForbiddenError, ValidationError } from '@/platform/errors/domainErrors'
import type { ArchivedReviewQueries } from '@/modules/collaboration/public/queries'
import type { MemoryCatalogOperations } from '../public/operations'
import type { MemoryScopeAuthority } from '../public/queries'
import type { Actor } from './ports/actor'
import type { CheckDependencies, CheckReviewRuns } from './ports/reviewChecks'
import type { SystemAgentRunFamily } from '@/modules/task-execution/public/participants'
import type {
  NativeMemoryDistillRuntimeResolver,
  ResolvedMemoryDistillRuntime,
  SelectedMemoryDistillRuntime,
} from './ports/distillWorkStore'
import { distillRuntimeProfile } from './distill/distillRuntimeProfile'

export interface CheckSourcesInput {
  runs: Pick<CheckReviewRuns, 'visible' | 'target' | 'commentOrigin'>
  archives: ArchivedReviewQueries
  readBody(path: string): Promise<string>
  authority(actor: Actor): MemoryScopeAuthority
  catalog: MemoryCatalogOperations
  system: {
    readonly family: SystemAgentRunFamily
    bindRuntime(runtime: ResolvedMemoryDistillRuntime): SelectedMemoryDistillRuntime
  }
  runtime: NativeMemoryDistillRuntimeResolver
}

export function createCheckSources(
  input: CheckSourcesInput,
): Pick<CheckDependencies, 'source' | 'suggest' | 'handoff' | 'memoryStatus'> {
  return {
    async source(actor, { taskId, repoId, docVersionId, commentId }) {
      if (!(await input.runs.visible(actor, taskId))) return null
      const row = await input.archives.committedComment({ taskId, docVersionId, commentId })
      if (!row) return null
      const body = await input.readBody(row.bodyPath).catch(() => null)
      if (!body) return null
      const { selectedText, contextBefore, contextAfter } = row.comment.anchor
      const target = await input.runs.target(actor, { repoId, taskId, paths: [] }).then(
        (current) => current.target,
        () => null,
      )
      const origin = !target ? await input.runs.commentOrigin(actor, taskId, repoId) : undefined
      const caseId = origin?.sourceCaseId
      if (!target && (!caseId || !origin?.repos.some((r) => r.id === repoId))) return null
      const bodyDigest = sha256Hex(body)
      const sourceRef = caseId ? sha256Hex(JSON.stringify(caseId)) : null
      return {
        taskId,
        repoId,
        docVersionId,
        commentId,
        decision: row.decision,
        versionIndex: row.versionIndex,
        nodeId: row.nodeId,
        comment: row.comment,
        excerpt: (contextBefore + selectedText + contextAfter).slice(0, 5000),
        ...(row.nodeRunId ? { nodeRunId: row.nodeRunId } : {}),
        ...(caseId ? { sourceCaseId: caseId } : {}),
        bodyDigest,
        target: target ?? {
          taskId,
          repoId,
          name: origin!.name,
          paths: [],
          baseline: '',
          candidate: '',
          digest: sha256Hex(JSON.stringify([taskId, repoId, docVersionId, bodyDigest])),
          inputDigest: bodyDigest,
          sourceRef,
          family: sha256Hex(JSON.stringify([repoId, sourceRef])),
          ancestry: [taskId],
          files: [],
          limitations: ['source-only'],
        },
      }
    },
    async suggest(source, revision, requestId) {
      const profile = input.system.bindRuntime(
        distillRuntimeProfile(await input.runtime.resolve({})),
      )
      const family = input.system.family
      const result = await family.run({
        feature: 'review-check-draft',
        agentName: 'review-check-draft',
        observationDemand: {
          kind: 'review-check-draft',
          originalId: source.commentId,
          originalAttempt: requestId,
          name: 'Review check draft',
          parentTaskId: source.taskId,
          purpose: 'memory',
        },
        protocol: profile.protocol,
        runtimeBinding: profile.runtimeBinding,
        model: profile.model,
        isSandbox: profile.isSandbox,
        ...(profile.observationIdentity
          ? { runtimeObservationIdentity: profile.observationIdentity }
          : {}),
        systemPrompt:
          'Convert the archived comment to a reusable review check. Return only one JSON object. Optional string fields are name, constraint, counterexample, expected, expectationSource, observed, repair, applies, exceptions. Use the language of the comment. Omit unknowns. Never infer a test result, a repair or a source.',
        prompt: JSON.stringify({
          revision,
          comment: source.comment.commentText,
          excerpt: source.excerpt,
          decision: source.decision,
        }),
        workspaceScope: family.workspaces.capture({ namespace: 'shared' }),
        timeoutMs: 120000,
        maxEventTextBytes: 160000,
      })
      try {
        if (result.status !== 'ok' || result.outputEvidence.eventTextCapHit)
          throw new Error('review-suggestion-failed')
        const raw = result.eventText
        const fields = ReviewCheckDraftFieldsSchema.parse(
          cleanTextValues(
            JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1)) as unknown,
          ),
        )
        if (!Object.keys(fields).length) throw new Error('review-empty-draft')
        return fields
      } finally {
        family.retainedContents.forget({ retainedRef: result.retainedRef })
      }
    },
    async handoff(actor, { repoId, title, body, candidateId }) {
      const catalog = input.catalog
      const scope = { scopeType: 'repo' as const, scopeId: repoId }
      if (
        !actor.permissions.has('memory:create') ||
        !(await catalog.queries.canManage(input.authority(actor), scope))
      )
        throw new ForbiddenError()
      const command = MemoryCreateRequestSchema.safeParse({
        ...scope,
        title: title.trim().slice(0, 120),
        bodyMd: body,
        tags: ['review-check'],
      })
      if (!command.success)
        throw new ValidationError('review-memory-invalid', 'Check the title and memory body')
      const existing = await catalog.queries.getById(candidateId)
      if (existing) return existing.memory.id
      const created = await catalog.commands
        .createManual(command.data, candidateId)
        .catch(async (error) => {
          const prior = await catalog.queries.getById(candidateId)
          if (!prior) throw error
          return prior.memory
        })
      return created.id
    },
    async memoryStatus(id) {
      return (await input.catalog.queries.getById(id))?.memory.status ?? null
    },
  }
}
