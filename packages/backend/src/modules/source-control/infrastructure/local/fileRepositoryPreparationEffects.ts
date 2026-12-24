import {
  GitCommitIdentitySchema,
  PlannedDirectoryNodeSchema,
  PlannedRepoSchema,
} from '@agent-workflow/shared'
import type { GitCommitIdentity } from '@agent-workflow/shared'
import { z } from 'zod'
import type { SecretBox } from '@/platform/contracts/secretBox'
import type { MaterializingSpaces } from '@/platform/workspace/materializingSpaces'
import { DomainError, ConflictError, ValidationError } from '@/platform/errors/domainErrors'
import { httpStatusOf } from '@/platform/http/errorStatus'
import { type WorktreeLifecycleHookEvent } from '@/modules/source-control/infrastructure/local/gitRepository'
import { runGit } from '@/platform/execution/local/gitProcess'
import { redactGitUrl } from '@agent-workflow/shared'
import { listAvailableRefs } from './repositoryMirrorCache'
import type { RepositoryWorkspaceStore } from '../../application/ports/repositoryWorkspaceStore'
import type { RepositoryPreparationEffects } from '../../application/ports/repositoryPreparationEffects'
import {
  materializeSpaceWithProvider,
  resolveRepoSourceSingleWithProvider,
} from '../workspaceMaterializer'
import {
  createJournaledWorktreeMaterializer,
  WorktreePreparationEvidenceSchema,
} from '../journaledWorktreeMaterializer'
import { cleanupRepositoryPreparationWorktrees } from '../repositoryPreparationCleanup'
import type { WorkspaceCleanupHookEvent } from '../workspaceMaterializer'
import type { RepositoryPreparationCleanupEffects } from '../../application/repositoryPreparationCleanup'
import type { RepositoryRef } from '../../domain/workspaceRef'

const resolvedSourceSchema = z
  .object({
    // RFC-727: parsed as the plain string it always was; typed as the module's repository reference.
    repoPath: z.string() as unknown as z.ZodType<RepositoryRef>,
    baseBranch: z.string().optional(),
    resolvedCommit: z.string(),
    repoUrl: z.string().nullable(),
    cachedRepoId: z.string().nullable(),
    pathFetchError: z.string().nullable(),
    ffWarnings: z.array(z.object({ branch: z.string(), warning: z.string() }).strict()),
  })
  .strict()
export const RepositoryMaterializationPlanSchema = z
  .object({
    version: z.literal(1),
    taskId: z.string(),
    appHome: z.string(),
    workingBranch: z.string().optional(),
    gitCommitIdentity: GitCommitIdentitySchema.nullable(),
    sources: z.array(resolvedSourceSchema).min(1),
    layout: z
      .object({ repos: z.array(PlannedRepoSchema), nodes: z.array(PlannedDirectoryNodeSchema) })
      .strict()
      .nullable(),
  })
  .strict()

/** Same Git mechanism as existing launches, with durable plan/checkpoint operands. */
export function createFileRepositoryPreparationEffects(input: {
  readonly taskId: string
  readonly appHome: string
  /** RFC-710: the host's materialization leases (a repository materialization takes none; the materializer needs it). */
  readonly materializingSpaces: MaterializingSpaces
  readonly repositoryWorkspace: RepositoryWorkspaceStore
  readonly secretBox?: SecretBox
  readonly cloneTimeoutMs?: number
  readonly workingBranch?: string
  readonly gitCommitIdentity: GitCommitIdentity | null
  readonly signal?: AbortSignal
  readonly worktreeLifecycleHook?: (event: WorktreeLifecycleHookEvent) => void | Promise<void>
  readonly workspaceCleanupHook?: (event: WorkspaceCleanupHookEvent) => void | Promise<void>
  readonly assertCurrent: () => Promise<void>
}): RepositoryPreparationEffects & RepositoryPreparationCleanupEffects {
  const dependencies = {
    appHome: input.appHome,
    materializingSpaces: input.materializingSpaces,
    repositoryWorkspace: input.repositoryWorkspace,
    ...(input.secretBox === undefined ? {} : { secretBox: input.secretBox }),
    ...(input.cloneTimeoutMs === undefined ? {} : { cloneTimeoutMs: input.cloneTimeoutMs }),
    ...(input.signal === undefined ? {} : { sourceTerminationLaunchSignal: input.signal }),
    ...(input.worktreeLifecycleHook === undefined
      ? {}
      : { worktreeLifecycleHook: input.worktreeLifecycleHook }),
    loadFrozenSpaceLayout: async (): Promise<never> => {
      throw new Error('repository-preparation-unfrozen-layout')
    },
  }
  const stopped = (detail: unknown) => ({
    kind: 'stopped' as const,
    receiptJson: JSON.stringify({ version: 1, detail }),
  })
  const failure = (error: DomainError) => ({
    kind: 'failed' as const,
    safeCode: error.code.startsWith('cached-repo-')
      ? ('repository-unavailable' as const)
      : ('preparation-failed' as const),
    diagnosticsJson: JSON.stringify({
      version: 1,
      error: {
        code: error.code,
        message: error.message,
        status: httpStatusOf(error),
        details: error.details,
      },
    }),
  })
  async function cleanup(planJson: string | null, evidenceJson: string | null) {
    const plan =
      planJson === null ? null : RepositoryMaterializationPlanSchema.parse(JSON.parse(planJson))
    if (plan !== null && plan.taskId !== input.taskId)
      throw new ConflictError(
        'repository-preparation-replay-mismatch',
        'preparation belongs to another task',
      )
    return cleanupRepositoryPreparationWorktrees({
      taskId: input.taskId,
      appHome: plan?.appHome ?? input.appHome,
      group: plan?.layout !== null && plan?.layout !== undefined,
      evidenceJson,
      assertCurrent: input.assertCurrent,
      ...(input.workspaceCleanupHook === undefined ? {} : { hook: input.workspaceCleanupHook }),
    })
  }
  async function stop(planJson: string, evidenceJson: string | null, detail: unknown) {
    return stopped({ detail, evidenceJson, cleanup: await cleanup(planJson, evidenceJson) })
  }
  return {
    assertCurrent: input.assertCurrent,
    async cleanup(request) {
      const diagnostic =
        request.diagnosticsJson === null ? null : JSON.parse(request.diagnosticsJson)
      // Prepared rows retain the physical journal directly; failed/stopped rows
      // wrap that same immutable evidence alongside their diagnostic payload.
      const evidenceJson =
        diagnostic === null
          ? null
          : WorktreePreparationEvidenceSchema.safeParse(diagnostic).success
            ? request.diagnosticsJson
            : ((diagnostic.evidenceJson ?? diagnostic.detail?.evidenceJson ?? null) as
                | string
                | null)
      const report = await cleanup(request.planJson, evidenceJson)
      return { complete: report.complete, receiptJson: JSON.stringify({ version: 1, report }) }
    },
    async resolveCommits(facts) {
      await input.assertCurrent()
      if (input.signal?.aborted) return stopped({ stage: 'before-resolution' })
      try {
        const sources = []
        for (const planned of facts.layout.repos) {
          const configuration = facts.repositories.find((row) => row.id === planned.cachedRepoId)
          if (configuration === undefined) throw new Error('repository-preparation-config-missing')
          const ref = planned.ref || configuration.defaultBranch || undefined
          const source = await resolveRepoSourceSingleWithProvider(
            { cachedRepoId: planned.cachedRepoId, ...(ref === undefined ? {} : { ref }) },
            {},
            dependencies,
          )
          const base = source.baseBranch ?? 'HEAD'
          const resolved = await runGit(
            source.repoPath,
            ['rev-parse', '--verify', `${base}^{commit}`, '--'],
            { signal: input.signal },
          )
          if (resolved.exitCode !== 0) {
            // RFC-363 把单仓 / 组的物化收进这条准备路径时，这里只抛了裸的
            // `worktree-base-invalid`——用户于是只看到一句 git 原话，启动向导丢掉了
            // 「可用分支/引用」那三层信息（e2e TASK-06 锁的正是：本地化标题 +
            // 服务端原话里的 ref + 可选的 availableRefs）。与
            // `workspaceMaterializer` 的单仓 / 组两条同形：引用解析失败就报
            // `repo-ref-not-found` / `repo-group-ref-not-found`，详情带 redacted URL、
            // 请求的 ref 与 availableRefs；路径源（无 URL 可 redact）保持原错误。
            if (source.repoUrl !== null) {
              const isGroupLayout = facts.kind === 'repository-group'
              const available = await listAvailableRefs(source.repoPath, 10)
              throw new ValidationError(
                isGroupLayout ? 'repo-group-ref-not-found' : 'repo-ref-not-found',
                `ref '${base}' not found in ${redactGitUrl(source.repoUrl)}`,
                {
                  url: redactGitUrl(source.repoUrl),
                  ref: base === 'HEAD' ? null : base,
                  availableRefs: available,
                  ...(isGroupLayout ? { mountPath: planned.mountPath } : {}),
                },
              )
            }
            throw new DomainError(
              'worktree-base-invalid',
              `cannot resolve base ref '${base}'`,
              'validation',
              { stderr: resolved.stderr.trim() },
            )
          }
          sources.push({ ...source, resolvedCommit: resolved.stdout.trim() })
          await input.assertCurrent()
        }
        if (input.signal?.aborted) return stopped({ stage: 'after-resolution' })
        const plan = RepositoryMaterializationPlanSchema.parse({
          version: 1,
          taskId: input.taskId,
          appHome: input.appHome,
          ...(input.workingBranch === undefined ? {} : { workingBranch: input.workingBranch }),
          gitCommitIdentity: input.gitCommitIdentity,
          sources,
          layout: facts.kind === 'repository-group' ? facts.layout : null,
        })
        return { kind: 'resolved', planJson: JSON.stringify(plan) }
      } catch (error) {
        if (input.signal?.aborted)
          return stopped({
            stage: 'resolution',
            message: error instanceof Error ? error.message : String(error),
          })
        if (error instanceof DomainError) return failure(error)
        throw error
      }
    },
    async materialize(request) {
      const plan = RepositoryMaterializationPlanSchema.parse(JSON.parse(request.planJson))
      if (plan.taskId !== input.taskId)
        throw new ConflictError(
          'repository-preparation-replay-mismatch',
          'preparation belongs to another task',
        )
      await input.assertCurrent()
      // The caller retains the current Task/pre-admission ownership while this
      // adapter compensates physical effects, including a previous process's work.
      if (input.signal?.aborted)
        return stop(request.planJson, request.evidenceJson, { stage: 'before-materialization' })
      let latestEvidenceJson = request.evidenceJson
      let checkpointError: unknown
      const worktreeMaterializer = createJournaledWorktreeMaterializer({
        evidenceJson: request.evidenceJson,
        assertCurrent: input.assertCurrent,
        async checkpoint(json) {
          try {
            await request.checkpoint(json)
            latestEvidenceJson = json
          } catch (error) {
            checkpointError = error
            throw error
          }
        },
      })
      try {
        const space = await materializeSpaceWithProvider(
          {
            cachedRepoId: plan.sources[0]!.cachedRepoId ?? '',
            ...(plan.workingBranch === undefined ? {} : { workingBranch: plan.workingBranch }),
          },
          {
            ...dependencies,
            appHome: plan.appHome,
            gitCommitIdentity: plan.gitCommitIdentity,
            preResolvedSources: plan.sources.map((source) => ({
              ...source,
              baseBranch: source.baseBranch,
            })),
            frozenLayout: plan.layout,
            worktreeMaterializer,
          },
          plan.taskId,
        )
        await input.assertCurrent()
        if (input.signal?.aborted)
          return stop(request.planJson, latestEvidenceJson, { stage: 'after-materialization' })
        if (space.earlyError !== null)
          return {
            kind: 'failed',
            safeCode: 'preparation-failed',
            diagnosticsJson: JSON.stringify({
              version: 1,
              space,
              evidenceJson: latestEvidenceJson,
            }),
          }
        return {
          kind: 'prepared',
          receiptJson: JSON.stringify({ version: 1, space, evidenceJson: latestEvidenceJson }),
        }
      } catch (error) {
        if (error === checkpointError) throw error
        if (input.signal?.aborted)
          return stop(request.planJson, latestEvidenceJson, {
            stage: 'materialization',
            message: error instanceof Error ? error.message : String(error),
          })
        if (error instanceof DomainError) {
          const failed = failure(error)
          return {
            ...failed,
            diagnosticsJson: JSON.stringify({
              ...JSON.parse(failed.diagnosticsJson),
              evidenceJson: latestEvidenceJson,
            }),
          }
        }
        throw error
      }
    },
  }
}
