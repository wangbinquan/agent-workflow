import type {
  ClarifyAnswerQueries,
  ReviewFeedbackSourceQueries,
} from '@/modules/collaboration/public/queries'
import type { TaskNodeOutputReads, TaskNodeRunReads } from '@/modules/task-execution/public/types'
import type { NodeRunPromptReader } from '@/modules/task-execution/public/queries'
import type { SystemAgentRunFamily } from '@/modules/task-execution/public/participants'
import type { PersistenceDb, PersistenceTx } from '@/platform/persistence/persistenceDb'
import type { MemoryActorAccountReadsFactory } from './application/ports/actorAccountReads'
import { createMemoryDistillQueries } from './application/distillQueries'
import { distillRuntimeProfile } from './application/distill/distillRuntimeProfile'
import type { MemoryDistillReadStore } from './application/ports/distillReadStore'
import type { MemoryInjectionReadStore } from './application/ports/injectionReadStore'
import type { MemoryResourceScopeAccessParticipant } from './application/ports/resourceScopeAccess'
import type {
  MemoryDistillReviewedArtifactReader,
  MemoryDistillRuntimeResolver,
  MemoryDistillWorkStore,
  NativeMemoryDistillRuntimeResolver,
  ResolvedMemoryDistillRuntime,
  SelectedMemoryDistillRuntime,
} from './application/ports/distillWorkStore'
import {
  cancelPendingJob,
  distillTick,
  enqueueDistillJob,
  recoverRunning,
  retryFailedJob,
  type MemoryDistillPolicySource,
} from './application/distill/schedule'

// RFC-534: the distill policy is a required input of the composition below (no process-level registration).
export type { MemoryDistillPolicySource } from './application/distill/schedule'
import { DrizzleMemoryDistillReadStore } from './infrastructure/memoryDistillReadStore'
import {
  DrizzleMemoryDistillWorkStore,
  type MemoryDistillTaskKnowledge,
} from './infrastructure/memoryDistillWorkStore'
import {
  DrizzleMemoryInjectionReadStore,
  type MemoryInjectionTaskKnowledge,
  type RepositoryIdentityReads,
} from './infrastructure/memoryInjectionReadStore'
import {
  composeMemoryCatalogOperations,
  type MemoryCatalogTestHooks,
  type MemoryTransaction,
} from './infrastructure/memoryCatalogOperations'
import type { MemoryOperations } from './application/memoryOperationContracts'
import type { MemoryRealtimeTopics } from './infrastructure/realtimeTopics'
import type { MemoryInjectionQueries } from './application/memoryOperationContracts'
import type { MemoryCatalogOperations } from './public/operations'
import type { DirectCommandContextFactory } from '@/modules/identity-access/public/participants'
import type { RepositoryScopeAuthorizationInTx } from '@/modules/source-control/public/participants'
import type { EnqueueMemoryDistillJobInput } from './public/commands'
import type { MemoryDistillWorkerOptions } from './application/memoryOperationContracts'
import {
  injectMemoryForRun,
  loadInjectedSnapshotFromFirstAttempt,
} from './application/injection/injectMemory'

// RFC-359 W4-D4：memory 的目录 / 融合 participant / 蒸馏运行时解析都只有一份实现，两个 provider 共用；
// provider 只在 bootstrap 交来的数据库客户端上体现。旧的 provider 命名入口保留为装配别名。
export { composeSkillMemoryFusionParticipantFactory } from './infrastructure/skillMemoryFusionParticipant'
export { composeMemoryCatalogOperations, type MemoryCatalogTestHooks, type MemoryTransaction }
/** 旧名保留为装配别名，PG 装配收敛后删除。 */

// RFC-353 T6/T7：legacy 技能回滚要的 SQLite 同步解融合核心同样从 composition 出。
// **不从 `public/participants` 出**——那会让 public 面直接点名一个 provider 适配器
// （RFC-349 的 provider-cutover 账本明写「只能缩不能涨」）。跨 context 的 provider 装配
// 一律在 bootstrap / system-operation 根上完成，模块之间只交换 provider 中性的端口。
// RFC-359 W4-D5：融合提交的成员关系写入面只剩中立的 `composeSkillMemoryFusionParticipantFactory`。

export function composeMemoryDistillQueries(
  db: PersistenceDb,
  clarifyAnswers: ClarifyAnswerQueries,
  reviewFeedbackSources: ReviewFeedbackSourceQueries,
) {
  return createMemoryDistillQueries(
    new DrizzleMemoryDistillReadStore(db, clarifyAnswers, reviewFeedbackSources),
  )
}
export {
  composeMemoryDistillQueries as composePostgresqlMemoryDistillQueries,
  composeMemoryDistillQueries as composeSqliteMemoryDistillQueries,
}

function composeMemoryOperations(input: {
  readonly readStore: MemoryDistillReadStore
  readonly workStore: MemoryDistillWorkStore
  readonly runtimeResolver: MemoryDistillRuntimeResolver
  readonly systemAgents: SystemAgentRunFamily
  readonly reviewedArtifacts: MemoryDistillReviewedArtifactReader
  readonly nodeRunPrompts: NodeRunPromptReader
  readonly injectionQueries: MemoryInjectionQueries
  readonly catalog?: MemoryCatalogOperations
  readonly distillPolicy: MemoryDistillPolicySource
}): MemoryOperations {
  const distillQueries = createMemoryDistillQueries(input.readStore)
  return Object.freeze({
    distillQueries,
    injectionQueries: input.injectionQueries,
    ...(input.catalog === undefined ? {} : { catalog: input.catalog }),
    distillCommands: Object.freeze({
      enqueue: async (command: EnqueueMemoryDistillJobInput) =>
        await enqueueDistillJob(input.workStore, input.distillPolicy, command),
      retryFailed: async (jobId: string) => await retryFailedJob(input.workStore, jobId),
      cancelPending: async (jobId: string) => await cancelPendingJob(input.workStore, jobId),
    }),
    distillWorker: Object.freeze({
      tick: async (options: Omit<MemoryDistillWorkerOptions, 'enabled' | 'intervalMs'> = {}) =>
        await distillTick({
          ...options,
          store: input.workStore,
          reviewedArtifacts: input.reviewedArtifacts,
          nodeRunPrompts: input.nodeRunPrompts,
          runtimeResolver: input.runtimeResolver,
          systemAgents: input.systemAgents,
        }),
      recoverRunning: async () => await recoverRunning(input.workStore),
      listJobs: async (filter = {}) => await distillQueries.listJobs(filter),
    }),
  })
}

function composeMemoryInjectionQueries(store: MemoryInjectionReadStore): MemoryInjectionQueries {
  return Object.freeze({
    injectForRun: async (command: Parameters<MemoryInjectionQueries['injectForRun']>[0]) =>
      await injectMemoryForRun({ ...command, store }),
    loadFirstAttemptSnapshot: async (
      command: Parameters<MemoryInjectionQueries['loadFirstAttemptSnapshot']>[0],
    ) => await loadInjectedSnapshotFromFirstAttempt(store, command),
  })
}

/**
 * RFC-565: besides the node-run reads (RFC-485), bootstrap hands over Task Execution's knowledge read and Source Control's
 * repository identity read, each built on the same root db.
 */
export function composeMemoryInjectionQueriesFor(
  db: PersistenceDb,
  taskNodeRuns: TaskNodeRunReads,
  taskKnowledge: MemoryInjectionTaskKnowledge,
  repositories: RepositoryIdentityReads,
): MemoryInjectionQueries {
  return composeMemoryInjectionQueries(
    new DrizzleMemoryInjectionReadStore(db, taskNodeRuns, taskKnowledge, repositories),
  )
}
export {}

/**
 * 目录绑定：identity-access 的命令上下文工厂 + resource-catalog 的 scope 访问 participant + source-control 的仓库 / 仓库组 scope
 * 授权 participant（RFC-648 起由 source-control 的 composition 构造、bootstrap 交入；两个 provider 同一份）。
 */
export interface MemoryCatalogBinding {
  readonly contexts: DirectCommandContextFactory
  readonly authorization: MemoryResourceScopeAccessParticipant<PersistenceTx>
  readonly repositoryScopes: RepositoryScopeAuthorizationInTx<PersistenceTx>
  /** RFC-659: identity-access's account reads for the move's actor re-read (bootstrap binds the factory). */
  readonly accounts: MemoryActorAccountReadsFactory
  readonly testHooks?: MemoryCatalogTestHooks
}

export interface ComposeMemoryOperationsOptions {
  readonly clarifyAnswers: ClarifyAnswerQueries
  /** RFC-657: Collaboration's review and feedback source reads (bootstrap builds them on the root db). */
  readonly reviewFeedbackSources: ReviewFeedbackSourceQueries
  /** RFC-485: Task Execution's node-run and node-output reads (bootstrap builds them on the root db). */
  readonly taskNodeRuns: TaskNodeRunReads
  readonly taskNodeOutputs: TaskNodeOutputReads
  /** RFC-565: Task Execution's knowledge read for the distillation (bootstrap builds it on the root db). */
  readonly taskKnowledge: MemoryDistillTaskKnowledge
  readonly db: PersistenceDb
  readonly reviewedArtifacts: MemoryDistillReviewedArtifactReader
  readonly nodeRunPrompts: NodeRunPromptReader
  readonly systemAgentBinding: {
    readonly family: SystemAgentRunFamily
    bindRuntime(runtime: ResolvedMemoryDistillRuntime): SelectedMemoryDistillRuntime
  }
  /**
   * RFC-487: the distiller's runtime profile resolution. Bootstrap binds runtime-management's
   * `resolveInternalAgentRuntime` (the one internal-agent resolution, RFC-117); memory neither reads the `runtimes` table
   * nor the runtime driver registry.
   */
  readonly runtimeProfiles: NativeMemoryDistillRuntimeResolver
  /** RFC-523: the caller states the injection queries. */
  readonly injectionQueries: MemoryInjectionQueries
  /** RFC-534: the session's distill admission policy (the daemon's re-reads the configuration on every call). */
  readonly distillPolicy: MemoryDistillPolicySource
  /** RFC-668: the application's two memory topics (the catalog and the distill work publish on them). */
  readonly realtime: MemoryRealtimeTopics
  readonly catalogBinding?: MemoryCatalogBinding
}

export interface MemoryOperationsWithCatalog extends MemoryOperations {
  readonly catalog: MemoryCatalogOperations
}

/** A supplied catalog binding constructs the catalog in this call, for either provider. */
export function composeMemoryOperationsFor(
  input: ComposeMemoryOperationsOptions & { readonly catalogBinding: MemoryCatalogBinding },
): MemoryOperationsWithCatalog
export function composeMemoryOperationsFor(input: ComposeMemoryOperationsOptions): MemoryOperations
export function composeMemoryOperationsFor(
  input: ComposeMemoryOperationsOptions,
): MemoryOperations {
  const nativeRuntimeResolver = input.runtimeProfiles
  return composeMemoryOperations({
    readStore: new DrizzleMemoryDistillReadStore(
      input.db,
      input.clarifyAnswers,
      input.reviewFeedbackSources,
    ),
    workStore: new DrizzleMemoryDistillWorkStore(
      input.db,
      input.clarifyAnswers,
      input.reviewFeedbackSources,
      input.taskNodeRuns,
      input.taskNodeOutputs,
      input.taskKnowledge,
      input.realtime,
    ),
    runtimeResolver: {
      async resolve(request) {
        return input.systemAgentBinding.bindRuntime(
          distillRuntimeProfile(await nativeRuntimeResolver.resolve(request)),
        )
      },
    },
    systemAgents: input.systemAgentBinding.family,
    reviewedArtifacts: input.reviewedArtifacts,
    nodeRunPrompts: input.nodeRunPrompts,
    injectionQueries: input.injectionQueries,
    distillPolicy: input.distillPolicy,
    ...(input.catalogBinding === undefined
      ? {}
      : {
          catalog: composeMemoryCatalogOperations({
            db: input.db,
            ...input.catalogBinding,
            realtime: input.realtime.memories,
          }),
        }),
  })
}
export {
  composeMemoryOperationsFor as composePostgresqlMemoryOperations,
  composeMemoryOperationsFor as composeSqliteMemoryOperations,
}

export { schemaContribution } from './composition/schema'

// RFC-668: the two realtime topics this context publishes on; bootstrap builds each once per daemon application.
export {
  createMemoriesRealtimeTopic,
  createMemoryDistillJobsRealtimeTopic,
  type MemoriesRealtimeTopic,
  type MemoryDistillJobsRealtimeTopic,
  type MemoryRealtimeTopics,
} from './infrastructure/realtimeTopics'

export { createDistillEventRetentionPhase } from './infrastructure/retentionPhase'

export { composeTaskMemorySnapshotPort } from './application/adapters/task-execution-adapter'

// RFC-578: the two HTTP bindings live in this module's inbound layer; server.ts mounts them through here.
export { mountMemoryRoutes } from './inbound/http/memoryRoutes'
export { mountMemoryDistillJobRoutes } from './inbound/http/memoryDistillJobRoutes'
