import type { RepositoryRef, WorkspaceExcludeProfileReceipt, WorkspaceRef } from './types'

/** A worktree-bound participant; absolute paths never cross this interface. */
export interface WorkspaceExcludeParticipant {
  ensure(input?: { directChildMounts?: readonly string[] }): Promise<WorkspaceExcludeProfileReceipt>
}

/** The selected owner interprets workspace references and binds a complete profile participant. */
export interface WorkspaceExcludeProfileFactory {
  bind(input: { readonly workspaceRef: WorkspaceRef }): WorkspaceExcludeParticipant
}

// ---------------------------------------------------------------------------
// RFC-352（RFC-294 W4-E2）—— repository / repository-group scope 的授权 participant。
//
// 由来：memory 的 scope Move 需要判定「这条记忆能不能挂到某个仓库 / 仓库组名下」，
// 而在此之前它是**直接 select `cachedRepos` / `repoGroups` 两张 source-control 的表**
// 来做的（`modules/memory/infrastructure/{sqlite,postgresql}*` 各一份）。那是跨 context
// 直读别人的表；RFC-294 `design.md:3441` 因此要求 source-control 提供这个 offered
// participant，`plan.md §8` 把它列为 W4-E2 的前置件。
//
// **行为逐字等于迁移前**：repo / repo_group scope 的管理权今天就是「仅 `resource-acl:bypass`」
// （RFC-248 / RFC-305）。这里不引入仓库属主委派——那是权限档位变更，须单独立项。
//
// 与 RFC-294 `design.md:3441` 的签名偏离（一条，故意）：文档写的是单方法
// `assertManageable(authority, target)`。这里拆成 `exists` + `canManage` 两个纯问题，
// 因为**错误的组装规则是 memory 的**，不是 source-control 的：memory 的 Move 对
// 「当前 scope」与「目标 scope」用不同的失败语义（`current` 侧且持 bypass 时容忍目标行已消失，
// 走清理路径），把 `side: 'current' | 'destination'` 这套词汇塞进 source-control 会让
// SC 学会 memory 的 Move 语义。拆成两问后 SC 只回答自己知道的事实，memory 保留它自己的
// NotFound / Forbidden 组装——两边的既有错误码与文案因此逐字不变。
// ---------------------------------------------------------------------------

// RFC-648: the owner factory and the existence reads left the public; source-control's composition builds the participant
// (`composeRepositoryScopeAuthorization`) and bootstrap hands it to memory's catalog binding.
// RFC-725 (RFC-294 W5 step two, upper half): the two local git functions RFC-593 offered here (the node-run snapshot
// rollback and the worktree change count) left the public with the platform's commit check: the deployment selects one
// `WorkspaceGitOperations` (standalone: the local git; hosted and the maintenance worker: an explicit refusal) and
// bootstrap hands it to task-execution (node rollback, canonical delta) and, through the participant bindings, to
// collaboration's review gate. `WorkspaceLocations` interprets references for the named hosted last-hop adapters.
export type { WorkspaceGitOperations } from '../application/ports/workspaceGitOperations'
export type { WorkspaceLocation, WorkspaceLocations } from '../application/ports/workspaceLocations'
// RFC-733: the last hop itself, moved here from task-execution when development automation's hosted adapters took the
// participant too: a reference that must live in a volume, or the refusal.
export {
  hostedVolumeLocation,
  type HostedVolumeLocation,
} from '../application/hostedVolumeLocation'

/** 一个仓库 scope 或仓库组 scope 的目标。 */
export interface RepositoryScopeTarget {
  readonly kind: 'repo' | 'repo_group'
  readonly id: string
}

/** 授权判定所需的最小主体投影——不接受完整 `Actor`，也不接受权限名字集合。 */
export interface RepositoryScopeSubject {
  readonly hasResourceAclBypass: boolean
}

export type RepositoryScopeMaybePromise<T> = T | Promise<T>

declare const repositoryScopeAuthorizationInTxBrand: unique symbol

/**
 * source-control 提供给 memory 的 repository/group scope 授权面。
 * `Transaction` 由各 provider 绑定，调用方必须在**同一个**事务里问这两件事。
 *
 * 带私有 brand 且只有唯一 owner 工厂（`createRepositoryScopeAuthorizationInTx`）——
 * 结构等价的对象铸不出这个类型，也无法被序列化后重建（RFC-294 capability-forge 守卫）。
 */
export interface RepositoryScopeAuthorizationInTx<Transaction> {
  readonly [repositoryScopeAuthorizationInTxBrand]: 'repository-scope-authorization'
  /** 目标仓库 / 仓库组的行是否还在。 */
  exists(
    transaction: Transaction,
    target: RepositoryScopeTarget,
  ): RepositoryScopeMaybePromise<boolean>
  /** 该主体能否管理这个 scope。今天的判据：仅 `resource-acl:bypass`。 */
  canManage(
    transaction: Transaction,
    subject: RepositoryScopeSubject,
    target: RepositoryScopeTarget,
  ): RepositoryScopeMaybePromise<boolean>
}

// RFC-362: type declarations only; tests wrap the existing owners. No production binding yet.
export type {
  RepositoryLaunchSnapshotInTx,
  RepositoryPreparationEffectCapability,
  PublicRepositorySourceSealPort,
  RepositoryPreparationParticipant,
  WorkspaceContentParticipant,
} from '../application/ports/repositoryLaunch'

/**
 * RFC-724 (RFC-294 W5 step one): the physical half of a task workspace reclamation. Task Execution owns the candidates, the
 * task row's lease, the terminal-maintenance claim and the final stamp; the local and hosted adapters list iso containers,
 * answer existence and merge questions and remove directories, reporting whether they existed.
 */
export type { TaskWorkspaceReclamationParticipant } from '../application/ports/workspaceMaintenance'

/** Complete repository cleanup acknowledgement after AW finalizes a task deletion. */
export interface TaskDeletionRepositoryParticipant {
  removeWorktree(input: {
    readonly repoPath: RepositoryRef
    readonly worktreePath: WorkspaceRef
    readonly force: true
  }): void | Promise<void>
  deleteSnapshotRefs(repoPath: RepositoryRef, taskId: string): void | Promise<void>
}

// RFC-725: the selection checks and binders below resolve to application code (moved from `composition/*`).
export {
  requireIsolationWorkspaceScope,
  requireWorkspaceUploadContent,
} from '../application/workspacePorts'
export {
  selectWorkspaceUploadContentFactory,
  // RFC-475: `bindRepositoryGitSubworkspace` left public with its only outside consumer (the submodule stage
  // of the former commit&push runner); the workspace change publication binds sub-workspaces inside the module.
  selectRepositoryGitWorkspaceFactory,
  bindRepositoryGitWorkspace,
  selectIsolationWorkspaceFactory,
  // RFC-527: the exclude-profile selection left with its only caller (a task-execution entry only tests used).
  bindWorkspaceExcludeProfile,
} from '../application/workspaceSelections'
export { bindWorkspaceChangePublication } from '../application/workspaceChangePublicationBinding'

export type {
  AgentWorkspaceGitControlSnapshot,
  AgentWorkspaceGitControlObservation,
} from '../application/ports/agentWorkspaceGitControl'
// RFC-565: `readHostedWorkspaceOwnerForBusinessTask` left the public (it takes a database handle); bootstrap hands Task
// Execution's hosted recovery selection the bound read from source-control's composition.
// RFC-725: `hostedWorkspaceOwnerFromReference` left the public — the hosted `WorkspaceLocations` answers a reference's
// volume owner (a native reference resolves to a host location).
/**
 * RFC-370 §9.2 V3 — volume-use facts Source Control's hosted parent lifecycle
 * needs but does not own. Implemented by task-execution and injected by the
 * hosted bootstrap: the physical volume owners (hosted workspace task ids,
 * i.e. the owner encoded in `cs-workspace:<owner>/…` references) that an AW
 * task in `pending`/`running` or an unsettled execution binding still uses.
 * A parent whose owner is in this set is never paused.
 */
export interface HostedVolumeActivity {
  activeVolumeOwners(): Promise<ReadonlySet<string>>
}

/** RFC-370 §9.2 V2 — every non-node task-image helper command on a hosted
 * volume runs through Source Control's journaled command client. RFC-725: the contract is declared in
 * `application/ports` (the journaled client in `infrastructure/crewstation/workspaceCommands.ts` implements it). */
export type { HostedWorkspaceCommands } from '../application/ports/hostedWorkspaceCommands'

/** RFC-370 §10 V16 — the revision and worktree content the task "Changes"
 * views read. Roots select the standalone or hosted factory; services bind it
 * to a task's workspace reference. */
export type {
  RepositoryClassIndex,
  RepositoryPresence,
  RepositoryRevisionContent,
  RepositoryRevisionContentFactory,
  RevisionChangeEntry,
  RevisionChanges,
  RevisionFileRead,
  RevisionLineStat,
  WorktreeFileRead,
} from '../application/ports/repositoryRevisionContent'
// RFC-725: the local revision content and its contained file read left the public — workspace-insight reads only the
// content factory its assembly hands in (standalone: `composeLocalRepositoryRevisionContent`, from composition).

/** RFC-370 §10 V20 — the fusion engine task's workspace (a skill tree as a Git
 * baseline), prepared, collected and released for task-execution. */
export type {
  FusionWorkspaceEffects,
  FusionWorkspaceFile,
  FusionWorkspaceManifest,
  FusionWorkspacePreparation,
  FusionWorkspaceResult,
} from '../application/ports/fusionWorkspaceEffects'

/**
 * RFC-475 — the automatic commit&push's git half (RFC-075 / RFC-210 / RFC-321):
 * bound to one selected workspace scope and the publication transport,
 * `publish` stages, commits and pushes and returns the attempt's
 * `CommitPushMeta`. task-execution keeps the commit node run and its effect.
 */
export type { WorkspaceChangePublicationParticipant } from '../application/ports/workspaceChangePublication'

// RFC-586: the merge-resolver template Task Execution's merge-conflict port binds (agent, node id and prompt share the
// agent's output port, so they stay with the conflict parsing in Source Control's domain).
export {
  buildMergeAgent,
  buildMergeResolvePrompt,
  mergeResolveNodeId,
} from '../domain/mergeConflictResolution'
