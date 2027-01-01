// RFC-413 — the pre-drive merge recovery (RFC-130 / 144 / 210 / 369 / 370), moved verbatim from
// composition/executionMergeRecovery.ts onto the isolation mechanics ports. The composition binds the ports over the
// frame's own execution state (the task's at task entry, a wrapper's when the wrapper drives its body).
import {
  WORKGROUP_TURN_LEADER_NODE_ID,
  WORKGROUP_TURN_MEMBER_NODE_ID,
} from '@agent-workflow/shared'
import type { IsoHandle } from '../../application/ports/isolationHandle'
import { taskCheckpointRefs, type TaskRepositoryCheckpoint } from '../../domain/taskCheckpoint'
import { discardNodeIso } from './isolationCleanup'
// RFC-188: the shared assembly for isolated agent runs — iso lock-window,
// iso-column persistence and the merge-back/settle block (formerly five
// hand-copies in this file).
import {
  heldUpMergeMessage,
  markMergeFailed,
  MergeBrokeOff,
  mergeBackAndSettle,
  unresolvedMergeMessage,
} from './merge'
import { describeEffectError } from '../../domain/effectErrorDescription'
import type { NodeExecutionSnapshot } from '../../application/ports/nodeExecutionPersistence'
// RFC-210 replay: submodule topology read-back + the fail-closed gate around it.
import { parseIsoSubmodules } from '../../domain/isoSubmodules'
import type { Logger, MergeSettleOutcome } from '../../application/ports/executionKernel'
import type {
  InterruptedMergeCompletion,
  IsolationMechanicsPorts,
  IsolationScope,
  MergeRecoveryReport,
  UnmergedRun,
} from '../../application/ports/isolationMechanics'

/**
 * How one open merge ended. It is as open as before when the daemon stops (`open`), and when another merge has broken off
 * right before it (`held-up`): then the folder is locked, and the next drive merges it.
 */
type MergeCompletion =
  | Readonly<{ kind: 'merged' }>
  | Readonly<{ kind: 'open' }>
  | Readonly<{ kind: 'held-up'; reason: string }>
  | Readonly<{ kind: 'unmerged' } & UnmergedRun>

async function replaySubmodulesMissing(
  scope: IsolationScope,
  repos: ReadonlyArray<
    Pick<IsolationMechanicsPorts['repos'][number], 'worktreePath' | 'mountPath'>
  >,
  persisted: Record<string, { subBases: Record<string, string> }>,
): Promise<string | null> {
  for (const repo of repos) {
    if (!(await scope.submodulePresence(repo.worktreePath))) continue
    const entry = persisted[repo.mountPath]
    if (entry === undefined || Object.keys(entry.subBases).length === 0) {
      return repo.mountPath || 'repo'
    }
  }
  return null
}

/**
 * RFC-369 §4.3 —— 把某一 merge 状态下、已被同帧更新一代结构性取代的行收成 abandoned。
 * 收尾失败只记日志：重放本身已经按 `excludeSuperseded` 排除了它们，结果不依赖这一步。
 */
async function abandonSupersededRuns(
  ports: IsolationMechanicsPorts,
  mergeState: 'pending-merge' | 'conflict-human',
  log: Logger,
): Promise<void> {
  const all = await ports.persistence.nodeExecution.list({
    taskId: ports.taskId,
    mergeState,
  })
  if (all.length === 0) return
  const live = new Set(
    (
      await ports.persistence.nodeExecution.list({
        taskId: ports.taskId,
        mergeState,
        excludeSuperseded: true,
      })
    ).map((row) => row.id),
  )
  for (const row of all) {
    if (live.has(row.id)) continue
    const abandoned = await ports.persistence.mergeStates.tryTransition({
      nodeRunId: row.id,
      event: { kind: 'abandon', reason: 'superseded-by-newer-generation' },
      ...(ports.execution === undefined ? {} : { executionContext: ports.execution }),
    })
    log.info('superseded merge row retired on replay', {
      nodeRunId: row.id,
      mergeState,
      abandoned,
    })
  }
}

/** A person resolves the conflict of a node. A group's turn and a fan-out's child have nobody to ask (RFC-187 T8, RFC-287 T14). */
const hasPersonToAsk = (r: NodeExecutionSnapshot): boolean =>
  r.parentNodeRunId === null &&
  r.nodeId !== WORKGROUP_TURN_LEADER_NODE_ID &&
  r.nodeId !== WORKGROUP_TURN_MEMBER_NODE_ID

/** A completed merge ends as it does at its live site, the run's workspace included. */
async function settleCompletion(
  ports: IsolationMechanicsPorts,
  r: NodeExecutionSnapshot,
  handle: IsoHandle,
  merge: MergeSettleOutcome,
  log: Logger,
): Promise<MergeCompletion> {
  if (merge.kind === 'interrupted') return { kind: 'open' }
  if (merge.kind === 'held-up') return { kind: 'held-up', reason: heldUpMergeMessage(merge.detail) }
  if (merge.kind === 'merged') {
    // RFC-210 (review round 5, P2): a replayed merge never passes a live
    // site's discard — without this the node-scoped pool refs leak forever
    // and a NEW path's worktree anchor is never handed over. Best-effort:
    // the iso worktree is usually already gone (that is why we replayed).
    await discardNodeIso(ports.cleanup, handle, log, ports.writeSem)
    return { kind: 'merged' }
  }
  if (!hasPersonToAsk(r)) {
    // The change is given up: the room says why its turn failed, and a fan-out asks its child again.
    await ports.persistence.mergeStates.tryTransition({
      nodeRunId: r.id,
      event: { kind: 'abandon', reason: 'recovered-merge-conflict-unresolved' },
      ...(ports.execution === undefined ? {} : { executionContext: ports.execution }),
    })
    await discardNodeIso(ports.cleanup, handle, log, ports.writeSem)
  }
  return { kind: 'unmerged', reason: unresolvedMergeMessage(merge.detail), brokeOff: false }
}

async function scopeBaseHeads(
  ports: IsolationMechanicsPorts,
  scope: IsolationScope,
): Promise<Record<string, string>> {
  const taskBaseHeads: Record<string, string> = {}
  for (const repo of ports.repos) {
    const h = await scope.head(repo.worktreePath)
    taskBaseHeads[repo.mountPath] = h.stdout.trim()
  }
  return taskBaseHeads
}

/**
 * RFC-420 — rebuild an adopted call row's iso from its persisted columns, in the replay idiom's order: the scope,
 * every task repo HEAD, the recovery key, then the restore (whose last argument read is the task's forced port
 * paths). Moved from the call node's binding (`composition/childCallNodeExecution.ts` `restoreIso`); the isolation
 * port's restore converts the persisted submodule topology exactly as the binding did.
 */
export async function restoreNodeIso(
  ports: IsolationMechanicsPorts,
  input: {
    readonly nodeRunId: string
    readonly workspaceRef: NodeExecutionSnapshot['isoWorktreePath']
    readonly baseSnapshots: Record<string, string>
    readonly checkpoints: readonly TaskRepositoryCheckpoint[]
  },
): Promise<IsoHandle> {
  const scope = await ports.workspace.scope()
  const taskBaseHeads = await scopeBaseHeads(ports, scope)
  const submodules = parseIsoSubmodules(input.checkpoints)
  return await ports.workspace.restore({
    key: await scope.recoverKey(input.workspaceRef, input.nodeRunId),
    dbNodeRunId: input.nodeRunId,
    workspaceRef: input.workspaceRef,
    baseSnapshots: input.baseSnapshots,
    taskBaseHeads,
    submodules,
    forcedContainerPaths: [...(await ports.persistence.artifactPaths.forcedPaths(ports.taskId))],
  })
}

/**
 * RFC-130 D15/T3c2: replay one 'pending-merge' row. A daemon crash between
 * agent-success (runner wrote status='done') and merge-back leaves a done row whose
 * delta never reached the canonical worktree — deriveFrontier gates it out of
 * `completed` (D15), so without replay the scope would stall.
 *
 * Replays from the PINNED node_tree (iso_node_tree column), so the iso worktree may
 * be gone and the agent is NEVER re-run. A conflict or missing node_tree throws →
 * the caller fails the task loudly (PR-B upgrades the conflict path to the merge agent).
 */
async function replayPendingMerge(
  ports: IsolationMechanicsPorts,
  scope: IsolationScope,
  taskBaseHeads: Record<string, string>,
  r: NodeExecutionSnapshot,
  log: Logger,
): Promise<MergeCompletion> {
  const { taskId } = ports
  const baseSnapshots = taskCheckpointRefs(r.checkpoints, 'isolationBase')
  const nodeTrees = taskCheckpointRefs(r.checkpoints, 'nodeTree')
  if (Object.keys(nodeTrees).length === 0) {
    throw new Error(`pending-merge replay: node_tree missing for run ${r.id}`)
  }
  const submodules = parseIsoSubmodules(r.checkpoints)
  const missingSub = await replaySubmodulesMissing(scope, ports.repos, submodules)
  if (missingSub !== null) {
    throw new Error(
      `pending-merge replay: submodule topology missing for repo '${missingSub}' of run ${r.id}`,
    )
  }
  const handle = await ports.workspace.restore({
    // Round 6 P2: the PHYSICAL iso identity — a process-retry keeps the
    // worktree + ref namespace keyed by the ORIGINAL row id (D17) while
    // pending-merge lands on the retry row; rebuild from the persisted
    // path so discard/refs address what actually exists.
    key: await scope.recoverKey(r.isoWorktreePath, r.id),
    dbNodeRunId: r.id,
    workspaceRef: r.isoWorktreePath,
    baseSnapshots,
    taskBaseHeads,
    submodules,
    // RFC-193 K1: the replay's merge-back re-snapshots canonical (ours) —
    // it must keep force-including the task's gitignored port files.
    forcedContainerPaths: [...(await ports.persistence.artifactPaths.forcedPaths(taskId))],
  })
  // RFC-188: the ONE merge-back assembly — replay passes the PERSISTED node
  // trees (the iso worktree may be gone; the agent is never re-run) so the
  // snapshot phase is skipped. RFC-130 §6.2: a crash-recovered pending-merge
  // that now conflicts goes through the SAME merge agent as a live dispatch;
  // unresolved → conflict-human (resume replay #2 completes the human fix).
  const merge = await mergeBackAndSettle({
    binding: ports.binding,
    writeSem: ports.writeSem,
    handle,
    nodeRunId: r.id,
    nodeTrees,
    via: 'replay',
    conflictResolver: (conflicts, containerPath) =>
      ports.conflicts.resolveMergeConflicts({
        conflicts,
        containerPath,
        conflictNodeRunId: r.id,
        nodeId: r.nodeId,
        iteration: r.iteration,
      }),
    log,
  })
  if (merge.kind === 'merged') log.info('pending-merge replay merged', { nodeRunId: r.id })
  if (merge.kind === 'conflict-human')
    log.warn('pending-merge replay conflict → conflict-human (merge agent could not resolve)', {
      nodeRunId: r.id,
      detail: merge.detail,
    })
  return await settleCompletion(ports, r, handle, merge, log)
}

/**
 * RFC-370 — finish one done run whose merge-back stopped before its node tree
 * was pinned ('isolating'): the daemon stopped, or a hosted instance lost its
 * execution lease, while the final snapshot was being taken. The run itself
 * finished and its outputs are recorded, and every merge-back throw keeps the
 * iso (RFC-210 A1), so the iso still holds the run's final state: snapshot it
 * now and merge, exactly as the live dispatch would have. Without this the done
 * row wedged its scope forever ("scheduler stalled"). A missing iso or a failed
 * snapshot fails the node like a live merge-back throw.
 */
async function completeInterruptedRun(
  ports: IsolationMechanicsPorts,
  scope: IsolationScope,
  taskBaseHeads: Record<string, string>,
  r: NodeExecutionSnapshot,
  log: Logger,
): Promise<MergeCompletion> {
  const { taskId } = ports
  const baseSnapshots = taskCheckpointRefs(r.checkpoints, 'isolationBase')
  try {
    if (Object.keys(baseSnapshots).length === 0) {
      throw new Error(`interrupted merge-back: iso base snapshot missing for run ${r.id}`)
    }
    const handle = await ports.workspace.restore({
      key: await scope.recoverKey(r.isoWorktreePath, r.id),
      dbNodeRunId: r.id,
      workspaceRef: r.isoWorktreePath,
      baseSnapshots,
      taskBaseHeads,
      submodules: parseIsoSubmodules(r.checkpoints),
      forcedContainerPaths: [...(await ports.persistence.artifactPaths.forcedPaths(taskId))],
    })
    // No node trees supplied: the assembly snapshots the kept iso, pins the
    // trees (isolating → pending-merge) and merges under the write lock.
    const merge = await mergeBackAndSettle({
      binding: ports.binding,
      writeSem: ports.writeSem,
      handle,
      nodeRunId: r.id,
      via: 'replay',
      conflictResolver: (conflicts, containerPath) =>
        ports.conflicts.resolveMergeConflicts({
          conflicts,
          containerPath,
          conflictNodeRunId: r.id,
          nodeId: r.nodeId,
          iteration: r.iteration,
        }),
      log,
    })
    if (merge.kind === 'merged') log.info('interrupted merge-back completed', { nodeRunId: r.id })
    if (merge.kind === 'conflict-human')
      log.warn('interrupted merge-back conflict → conflict-human (merge agent could not resolve)', {
        nodeRunId: r.id,
        detail: merge.detail,
      })
    return await settleCompletion(ports, r, handle, merge, log)
  } catch (error) {
    const message = describeEffectError(error)
    log.warn('interrupted merge-back could not be completed; the node fails', {
      nodeRunId: r.id,
      error: message,
    })
    await markMergeFailed(ports.binding, r.id, message, log)
    return {
      kind: 'unmerged',
      reason: `merge-back-failed: ${message}`,
      brokeOff: error instanceof MergeBrokeOff,
    }
  }
}

/**
 * RFC-130 §6.3 resume — complete a conflict-human run whose human has resolved
 * its conflict in the preserved resolve-iso worktree(s). A repo that now merges
 * cleanly → materialized + the row flips to 'merged' (the frontier releases its
 * downstream, and lets a wrapper end); a repo still unresolved keeps the row at
 * 'conflict-human' → the frontier re-parks the task at awaiting_human.
 */
async function completeResolvedConflict(
  ports: IsolationMechanicsPorts,
  scope: IsolationScope,
  taskBaseHeads: Record<string, string>,
  r: NodeExecutionSnapshot,
  log: Logger,
): Promise<boolean> {
  const baseSnapshots = taskCheckpointRefs(r.checkpoints, 'isolationBase')
  const nodeTrees = taskCheckpointRefs(r.checkpoints, 'nodeTree')
  const handle = await ports.workspace.restore({
    // Round 6 P2 (same as replayPendingMerge): rebuild the PHYSICAL iso
    // identity from the persisted path — this is also what makes the
    // resolve-iso lookup inside completeHumanResolvedConflict hit the
    // container a process-retry actually used.
    key: await scope.recoverKey(r.isoWorktreePath, r.id),
    dbNodeRunId: r.id,
    workspaceRef: r.isoWorktreePath,
    baseSnapshots,
    taskBaseHeads,
    forcedContainerPaths: [...(await ports.persistence.artifactPaths.forcedPaths(ports.taskId))],
    // RFC-210: the human-resolve completion re-merges, so it needs the same
    // per-submodule bases the original merge-back had.
    submodules: parseIsoSubmodules(r.checkpoints),
  })
  const outcome = await ports.writeSem.run(() =>
    ports.completeHumanConflict(handle, nodeTrees, log),
  )
  if (!outcome.allResolved) {
    log.info('conflict-human resume: still unresolved — staying parked', {
      nodeRunId: r.id,
      repos: outcome.unresolvedRepos,
    })
    return false
  }
  await ports.persistence.mergeStates.transition({
    nodeRunId: r.id,
    event: { kind: 'complete-human-resolution' },
    ...(ports.execution === undefined ? {} : { executionContext: ports.execution }),
  })
  log.info('conflict-human resume: human resolution merged back', { nodeRunId: r.id })
  // RFC-210 (review round 5, P2): the park kept the iso for the human;
  // now that the resolution landed, close its lifecycle — anchor handoff
  // for NEW paths + node pool ref cleanup happen inside the discard.
  await discardNodeIso(ports.cleanup, handle, log, ports.writeSem)
  return true
}

/**
 * The runs of a frame whose merge-back stopped before their node tree was pinned. A run that has asked looks the same, but
 * its merge has never begun: its agent goes on once it is told the answer, and until then its half-finished work stays in
 * its folder (RFC-130 D19).
 */
async function interruptedRuns(
  ports: IsolationMechanicsPorts,
  frame: Parameters<IsolationMechanicsPorts['persistence']['nodeExecution']['list']>[0],
): Promise<readonly NodeExecutionSnapshot[]> {
  const ended = await ports.persistence.nodeExecution.list({
    ...frame,
    mergeState: 'isolating',
    status: 'done',
  })
  if (ended.length === 0) return ended
  const waiting = await ports.runsWaitingForAnswers()
  return ended.filter((run) => !waiting.has(run.id))
}

/**
 * RFC-370 — complete the merge-backs a crash or a lost execution lease
 * interrupted in ONE frame, and those whose conflict a person has resolved,
 * before that frame's frontier is derived, so the frontier only ever sees
 * settled rows. The frame's own scheduler state is the merge target: the top
 * frame (`containerRunId: null`, every round) merges into the task worktrees at
 * task entry, a wrapper body (its generation row plus round) into the wrapper's
 * isolated worktree when the wrapper drives it. Every frame used to be replayed
 * at task entry into the task worktrees, which merged a wrapper body's run past
 * its wrapper — the wrapper's `git_diff` then missed it. Fan-out children
 * complete through {@link completeInterruptedMerge} when their dispatch weighs
 * reusing them.
 */
export async function completeFrameMerges(
  ports: IsolationMechanicsPorts,
  frame: { readonly containerRunId: string | null; readonly iteration: number },
  log: Logger,
): Promise<MergeRecoveryReport> {
  const landed = new Set<string>()
  const unmerged = new Map<string, UnmergedRun>()
  const inFrame = {
    taskId: ports.taskId,
    containerRunId: frame.containerRunId,
    ...(frame.containerRunId === null ? {} : { iteration: frame.iteration }),
    // RFC-369 —— 被同帧更新一代取代的旧代不重放（它过期的 delta 不得进 canonical，RFC-144）。
    excludeSuperseded: true,
  } as const
  const pinned = await ports.persistence.nodeExecution.list({
    ...inFrame,
    mergeState: 'pending-merge',
  })
  const interrupted = await interruptedRuns(ports, inFrame)
  const parked = await ports.persistence.nodeExecution.list({
    ...inFrame,
    mergeState: 'conflict-human',
  })
  if (pinned.length + interrupted.length + parked.length === 0) return { landed, unmerged }
  const scope = await ports.workspace.scope()
  const taskBaseHeads = await scopeBaseHeads(ports, scope)
  const open = [
    ...pinned.map((r) => ({ r, complete: replayPendingMerge })),
    ...interrupted.map((r) => ({ r, complete: completeInterruptedRun })),
  ]
  for (const { r, complete } of open) {
    const completion = await complete(ports, scope, taskBaseHeads, r, log)
    // Interrupted once more: the daemon stops, and what is still open waits for the next start.
    if (completion.kind === 'open') return { landed, unmerged }
    if (completion.kind === 'merged') landed.add(r.id)
    else
      unmerged.set(r.id, {
        reason: completion.reason,
        brokeOff: completion.kind === 'held-up' || completion.brokeOff,
      })
  }
  for (const r of parked) {
    if (await completeResolvedConflict(ports, scope, taskBaseHeads, r, log)) landed.add(r.id)
  }
  return { landed, unmerged }
}

/** RFC-370 — complete one done fan-out child's interrupted merge-back in the
 * dispatching scope (its merge target) before its reuse is decided. */
export async function completeInterruptedMerge(
  ports: IsolationMechanicsPorts,
  r: NodeExecutionSnapshot,
  log: Logger,
): Promise<InterruptedMergeCompletion> {
  const scope = await ports.workspace.scope()
  const taskBaseHeads = await scopeBaseHeads(ports, scope)
  const completion =
    r.mergeState === 'pending-merge'
      ? await replayPendingMerge(ports, scope, taskBaseHeads, r, log)
      : await completeInterruptedRun(ports, scope, taskBaseHeads, r, log)
  if (completion.kind === 'open') return { kind: 'interrupted' }
  return completion.kind === 'held-up' ? completion : { kind: 'settled' }
}

/** The task-entry recovery: every frame's superseded generations, then the merges of the top frame. */
export async function recoverMergesBeforeScope(
  ports: IsolationMechanicsPorts,
  log: Logger,
): Promise<MergeRecoveryReport> {
  // RFC-369 —— 被同帧更新一代取代的旧代（任一帧）先收成 abandoned；旧代作废原先在铸造事务里同事务
  // 落库，现在由读侧推导。
  await abandonSupersededRuns(ports, 'pending-merge', log)
  await abandonSupersededRuns(ports, 'conflict-human', log)
  return await completeFrameMerges(ports, { containerRunId: null, iteration: 0 }, log)
}
