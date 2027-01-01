import { isDaemonInterruptionAbortReason, type WorkflowNode } from '@agent-workflow/shared'
import type { EarlierCommits } from '../../application/ports/commitPush'
import type { DagNodeOutcome, DagScopeArgs, DagScopePorts } from '../../application/ports/dagScope'
import { storedCommitPush } from '../../domain/commitPushOutcome'
import { runsByPlace } from '../../domain/runsByPlace'
import { hasLeftUnendedWork } from '../../domain/steppingAside'
import { TaskScopeHandoffSignal, type TaskScopeOutcome } from '../../domain/taskEngine'
import { deriveFrontier, type Frontier, nodesThatAreThrough } from './dagFrontier'
import { buildScopeUpstreams, findScopeCycle } from './dagGraph'
import {
  decideScopeOutcome,
  failedInRecovery,
  leavesHalfAChange,
  WRAPPER_KINDS,
  type ScopeFailure,
} from './frontierRules'
import { handOverScope } from './handOver'

// RFC-409 — the DAG scope interpreter (design §5.2): the completion-driven scope loop that every root
// drive and every wrapper's recursive scope runs. Moved verbatim from composition/taskDagScope.ts; node
// execution, auto commit&push, persistence and the collaboration projection arrive through its ports.

export async function runScope(
  ports: DagScopePorts,
  args: DagScopeArgs,
): Promise<TaskScopeOutcome> {
  if (args.handOver === true) return handOverScope(ports, args)
  const { taskId, definition } = ports.task
  const { scopeId, scopeIds, containerRunId, iteration, log } = args

  // RFC-076 PR-B — completion-driven dispatch frontier (replaces the
  // snapshot-batch + Promise.all-barrier + rescan/recompute reconcile model).
  //
  // Each tick re-reads node_runs and re-derives the dispatchable frontier from
  // scratch (`deriveFrontier`); there is no mutable completed/remaining snapshot
  // to keep in sync, so the old `rescanScopeForNewPendingRows` (mid-execution
  // clarify answers) and `recomputeFreshnessAndDemote` (RFC-074 multi-hop
  // demotion) are subsumed — both effects fall out of re-deriving from the DB.
  //
  // Newly-ready nodes start IMMEDIATELY and we await the FIRST in-flight
  // completion (`Promise.race`), so a finished node's downstream dispatches the
  // instant its last upstream settles — no waiting on the slowest sibling in a
  // batch. RFC-130: every node runs in its OWN isolated worktree, so ALL nodes
  // run truly in parallel under the node pool (the `readonly` flag was removed —
  // there is no read/write distinction); `writeSem` only serializes the brief
  // per-node snapshot-at-dispatch (§段①) + merge-back (§段③), not the agent run.
  //
  // `scopeNodes` includes output sinks: each gets a virtual node_run mirroring
  // its upstream port content, so invariant T3 (task.done ⟹ every output node
  // has a done node_run) holds and the detail page reads outputs uniformly.
  const scopeNodes = definition.nodes.filter((n) => scopeIds.has(n.id))
  const upstreamsOf = buildScopeUpstreams(definition, scopeIds, scopeId, ports.task.containerOf)
  const scopeNodeById = new Map(scopeNodes.map((n) => [n.id, n]))

  // Defensive cycle check for the dispatch graph. runTask topologically validates
  // the TOP scope at launch, but inner wrapper scopes (loop / git / fanout) were
  // never checked: a same-iteration data cycle between two inner nodes makes
  // areTransitiveUpstreamsCompleted false for both forever, so the scope goes
  // quiescent and fails with an opaque "scheduler stalled". Surface a clear cycle
  // error instead (channel/back edges are already dropped by buildScopeUpstreams,
  // so a cycle here is a genuine same-iteration data cycle). See
  // scheduler-boundary-intra-loop-cycle-stall.test.ts.
  const cycleNode = findScopeCycle(scopeNodes, upstreamsOf)
  if (cycleNode !== null) {
    return {
      kind: 'failed',
      detail: {
        summary: `cycle detected inside scope at node '${cycleNode}'`,
        message: 'scope-cycle',
        nodeId: cycleNode,
      },
    }
  }

  // In-flight node promises keyed by nodeId; `dispatchedThisInvocation` recovers
  // the per-invocation dedup the old `remaining.delete(n.id)` provided (N3): a
  // pure status read can't distinguish "failed row already (re-)dispatched this
  // call" from "failed row awaiting a fresh resume", so we remember what we
  // started. `parkedDetail` captures awaiting/failed summaries as they happen so
  // the terminal block can bubble the right message (a node parked in a PRIOR
  // invocation has no entry → falls back to '' / the generic detail, matching
  // the old `?? ''` wrapper bubbling).
  const inFlight = new Map<
    string,
    Promise<{ nodeId: string; result: DagNodeOutcome | Readonly<{ kind: 'handoff' }> }>
  >()
  const dispatchedThisInvocation = new Set<string>()
  // One top-level node can complete more than once in the same scope iteration:
  // a fresh pending clarify/review rerun is deliberately redispatched below.
  // Commit synthetics therefore need a trigger generation in addition to
  // nodeId+iteration; otherwise Map.set overwrites the older live Promise and
  // cancel/normal drain can return while that worktree writer still runs.
  let nextCommitPushSequence = 0
  // Synthetic publication stays non-blocking for the DAG, but two publication
  // attempts for the same canonical task worktree must never mutate its Git
  // index concurrently. The tail only orders commit synthetics created by this
  // scope invocation; ordinary node promises continue racing in `inFlight`.
  let commitPushTail: Promise<void> = Promise.resolve()
  // RFC-092 (audit S-1): pending anchor rows already released this invocation.
  // A node in `dispatchedThisInvocation` re-dispatches when an out-of-band
  // rerun mints a FRESH pending row (mid-run clarify answer / review
  // decision); this set bounds that bypass to one release per row id.
  const dispatchedPendingRowIds = new Set<string>()
  // Wrappers that bring back what they have now, for a node in front of them (node id → run id), and those that could not:
  // a person has to act first, or it failed.
  const steppingAside = new Map<string, string>()
  const stayedInTheWay = new Set<string>()
  const parkedDetail = new Map<string, { summary: string; message: string }>()
  let handoffObserved = false
  let firstFailureDetail: ScopeFailure | undefined
  // The first node that has not failed itself (`NodeStepOutcome.brokeOff`). The scope is still open, unless one has.
  let brokeOffDetail: ScopeFailure | undefined

  // RFC-098 B1: in-flight auto commit&push promises are keyed
  // 'commitpush:<nodeId>:<iter>:<sequence>' — a unique NON-node key, so
  // repeated same-node reruns cannot overwrite a still-live commit Promise;
  // deriveFrontier's in-flight node set never matches a scope node, so dispatch is
  // not frozen while a commit session runs (the synchronous await here used
  // to freeze the whole dispatch loop, audit S-17 second half). Canceled
  // exits MUST drain them (their inner runNode holds the shared signal and
  // returns quickly) — abandoning a commit session past runTask's finally
  // would orphan a worktree-writing process AND let the write-lock registry
  // gc race it (adversarial-review revision #2).
  const drainCommitPush = async (): Promise<void> => {
    const pending = [...inFlight.entries()].filter(([k]) => k.startsWith('commitpush:'))
    for (const [k, p] of pending) {
      try {
        await p
      } catch {
        /* commit failures never break task execution */
      }
      inFlight.delete(k)
    }
  }
  // ok — RFC-075 auto commit&push after a top-level node completes (opt-in;
  // a commit failure must NEVER break task execution). RFC-098 B1: runs as
  // a SYNTHETIC in-flight entry instead of a synchronous await — the
  // dispatch loop keeps racing node completions and dispatching ready
  // nodes while the commit session runs. The synthetic resolves kind 'ok'
  // unconditionally (failures are logged inside).
  const startCommitPush = (node: (typeof scopeNodes)[number], earlier?: EarlierCommits): void => {
    const nodeId = node.id
    const syntheticKey = `commitpush:${nodeId}:${iteration}:${nextCommitPushSequence++}`
    const commitWork = commitPushTail.then(() => ports.commitPush(node, iteration, log, earlier))
    commitPushTail = commitWork.then(
      () => undefined,
      () => undefined,
    )
    inFlight.set(
      syntheticKey,
      commitWork
        .catch((err) => {
          log.warn('auto commit&push trigger failed (ignored)', {
            nodeId,
            syntheticKey,
            error: err instanceof Error ? err.message : String(err),
          })
          return {} as { processUnreaped?: true }
        })
        .then((commitResult) => ({
          nodeId: syntheticKey,
          result: (commitResult.processUnreaped === true
            ? {
                kind: 'failed',
                summary: 'commit agent child could not be reaped',
                message: 'commit-agent-child-unreaped',
                processUnreaped: true,
              }
            : {
                kind: 'ok',
                summary: 'commit&push settled',
                message: '',
              }) as DagNodeOutcome,
        })),
    )
  }

  // An open wrapper that has stepped aside has left half of its work in the task's folder. Nothing is committed until it
  // ends: then its own commit, or that of the next node, takes in everything.
  const holdsUnendedWork = (
    rows: Awaited<ReturnType<DagScopePorts['persistence']['nodeExecution']['list']>>,
  ): boolean => {
    if (steppingAside.size > 0) return true
    const runs = runsByPlace(rows)
    return scopeNodes.some(
      (node) =>
        WRAPPER_KINDS.has(node.kind) &&
        hasLeftUnendedWork({ nodeId: node.id, containerRunId, iteration }, runs),
    )
  }
  const stepAside = async (node: WorkflowNode): Promise<DagNodeOutcome> => {
    // The commits that are on their way must not take in what comes back now.
    await commitPushTail
    return ports.signal?.aborted === true
      ? { kind: 'canceled', summary: 'task canceled', message: 'signal aborted' }
      : ports.executeNode({ node, containerRunId, iteration, log, handOver: true })
  }
  const track = (nodeId: string, work: Promise<DagNodeOutcome>): void => {
    ports.task.atWork.add(nodeId)
    inFlight.set(
      nodeId,
      work.then(
        (result) => {
          ports.task.atWork.delete(nodeId)
          return { nodeId, result }
        },
        (error: unknown) => {
          ports.task.atWork.delete(nodeId)
          if (error instanceof TaskScopeHandoffSignal) {
            return { nodeId, result: { kind: 'handoff' as const } }
          }
          throw error
        },
      ),
    )
  }

  // RFC-370 — the drive before this one may have left changes unpublished: a
  // daemon restart or a lost execution lease cut their auto commit&push short
  // (within a repository, or before its next one), or their merge was only
  // finished when this drive took the task up (the daemon stopped during it, or
  // it waited for a person). Their node is already complete, so nothing in this
  // invocation triggers their commit. The first frontier read does so once,
  // diff-driven like every commit synthetic: the first of these runs publishes
  // all there is in the worktree, and the others then find it clean. Only a
  // commit that was cut short is asked for in any case: it may have been made
  // and not sent, and then the worktree is clean as well.
  let commitPushResumePending = scopeId === null && ports.task.autoCommitPush
  const resumeInterruptedCommitPush = async (
    rows: Awaited<ReturnType<DagScopePorts['persistence']['nodeExecution']['list']>>,
  ): Promise<void> => {
    commitPushResumePending = false
    for (const row of rows)
      if (row.containerRunId === null && (await leavesHalfAChange(row, rows))) return
    if (holdsUnendedWork(rows)) return
    // RFC-395 II-a: HEAD selects by the persisted cause across the task, without role labels.
    const commits = await ports.persistence.selection.familyHistory(
      ports.task.rowId,
      {},
      { rerunCause: 'commit-push' },
    )
    // One that has not ended, well or not, was cut short: with its service, or because a person canceled the task.
    const hasEnded = ({ status }: { readonly status: string }) =>
      status === 'done' || status === 'failed'
    const last = commits.at(-1)
    const cutShort = last === undefined || hasEnded(last) ? undefined : last
    const lastRun = rows.find((row) => row.id === last?.parentNodeRunId)
    const commitsOf = (runId: string | undefined) =>
      commits.filter((commit) => commit.parentNodeRunId === runId)
    // A run that ended while the last committed one was at work may have been merged after that commit. A commit that
    // failed has left its files behind: only a run that ended later still has a claim to be tried.
    const since =
      (commitsOf(lastRun?.id).some((commit) => commit.status === 'failed')
        ? lastRun?.finishedAt
        : lastRun?.startedAt) ??
      last?.startedAt ??
      0
    const merged = rows
      .filter(
        (row) =>
          row.parentNodeRunId === null &&
          row.containerRunId === null &&
          row.status === 'done' &&
          row.mergeState === 'merged',
      )
      .sort((left, right) => (left.finishedAt ?? 0) - (right.finishedAt ?? 0))
    const triggers = new Set([
      cutShort === undefined ? undefined : lastRun,
      merged.filter((row) => args.recovered?.landed.has(row.id) === true).at(-1),
      lastRun,
      merged
        .filter((row) => commitsOf(row.id).length === 0 && (row.finishedAt ?? 0) >= since)
        .at(-1),
    ])
    // A message session the interruption left adoptable belongs to the
    // superseded attempt: nothing re-dispatches it, so it is retired here and
    // the hosted settler stops its remote execution.
    for (const session of rows) {
      if (cutShort === undefined || session.parentNodeRunId !== cutShort.id) continue
      if (session.status !== 'pending' && session.status !== 'running') continue
      try {
        await ports.persistence.nodeRuns.transition({
          nodeRunId: session.id,
          event: { kind: 'cancel-by-supersede', reason: 'commit-push-rerun' },
          extra: {
            identity: {
              finishedAt: Date.now(),
            },
          },
          ...(ports.execution === undefined ? {} : { executionContext: ports.execution }),
        })
      } catch (error) {
        const code = (error as { code?: unknown } | null)?.code
        if (code !== 'concurrent-node-run-transition' && code !== 'illegal-node-run-transition')
          throw error
      }
    }
    const named = rows.flatMap(
      ({ commitPushJson }) => storedCommitPush(commitPushJson)?.commitSha ?? [],
    )
    for (const run of triggers) {
      const node = run === undefined ? undefined : scopeNodeById.get(run.nodeId)
      if (run === undefined || node === undefined || !ports.task.topLevelIds.has(node.id)) continue
      log.info('looking for changes the previous drive left unpublished', {
        nodeId: node.id,
        interruptedRunId: run === lastRun ? (cutShort?.id ?? null) : null,
      })
      const commitsThat = (haveEnded: boolean) =>
        new Set(
          commitsOf(run.id)
            .filter((commit) => hasEnded(commit) === haveEnded)
            .map((commit) => commit.nodeId),
        )
      startCommitPush(node, { ended: commitsThat(true), cutShort: commitsThat(false), named })
    }
  }

  // RFC-712 (I-13): a daemon-level interruption (shutdown, provider-session pause or close) waits for every in-flight
  // node to settle before the scope returns. Each node's abort path writes its terminal row and process-effect
  // settlement after its child exits (bounded by the TERM → KILL escalation); returning first let the driver settle —
  // and a provider switch's pause complete — while those writes were still to come. A user cancel keeps the hard
  // short-circuit.
  const daemonInterrupted = (): boolean =>
    ports.signal?.aborted === true && isDaemonInterruptionAbortReason(ports.signal.reason)
  const settleInFlightOnInterruption = async (): Promise<void> => {
    if (!daemonInterrupted()) return
    await Promise.allSettled(inFlight.values())
    inFlight.clear()
  }

  while (true) {
    if (ports.signal?.aborted === true) {
      // Cancel is a hard short-circuit: the abort already fired, so every live
      // child receives SIGTERM through the shared signal. Return immediately
      // without draining in-flight NODE promises — but commit&push synthetics
      // must be drained (see drainCommitPush above).
      await drainCommitPush()
      await settleInFlightOnInterruption()
      return { kind: 'canceled', detail: { summary: 'task canceled', message: 'signal aborted' } }
    }

    const handoffRequested =
      handoffObserved ||
      (ports.execution !== undefined &&
        (await ports.persistence.intents.hasPendingGateSuccessor(taskId)))

    let f: Frontier | undefined
    if (!handoffRequested) {
      // RFC-140 W2 — auto-redispatch the DEFERRED task questions (marker set where a dispatch held
      // them back + still undispatched + still staged) BEFORE deriving the frontier. The tick re-
      // enters after EVERY node-run completion, so the home whose in-flight rerun just finished
      // redispatches its deferred questions on this very tick (the in-flight gate inside
      // dispatchTaskQuestions releases on done, incl. done-no-output — RFC-133/139). Retryable
      // conflicts keep the marker for the next tick; non-recoverable ones clear it (WARN, back to
      // the manual board). Runs OUTSIDE lock B (dispatch acquires it internally). A successful
      // redispatch mints pending rows that the deriveFrontier below picks up in the same tick.
      // A node's row says `done` before its change is in the task's folder, and the scope that waits for that need not be
      // this one: so the dispatch is told who is at work in the whole drive.
      await ports.collaboration.autoDispatchDeferredQuestions(taskId, ports.task.atWork)
      // RFC-311 (audit L2-4): the frontier consumes six scalar columns; the old
      // select() decoded every run's prompt_text + iso/inventory JSON on EVERY
      // scheduler tick (the tick re-enters after each node-run completion), so
      // long tasks made the scheduler itself the event-loop hog.
      const rows = await ports.persistence.nodeExecution.list({ taskId })
      if (commitPushResumePending) await resumeInterruptedCommitPush(rows)
      const openClarify = await ports.collaboration.loadOpenClarifyEvidence(taskId)
      // RFC-132 PR-B (universal deferred model): the park gate applies to ALL tasks now — a
      // sealed-undispatched entry (a designer waiting for its siblings — "park 等齐" — or a
      // self/questioner entry whose auto-dispatch was deferred by a recoverable conflict) parks its
      // home so the frontier never falsely completes the asking node on a clarify-only output
      // (RFC-076 T0). loadQuestionTargets returns no `parked` one for a task with no sealed-undispatched
      // entries (every steady-state task the instant its answers dispatch), so this stays byte-for-byte
      // the old frontier for that case; the `deferredQuestionDispatch` flag is no longer read.
      // RFC-128 P5-BC (clean-path ③) + P5-D (Codex round-3 fix): the park set classifies designer +
      // self/questioner entries TOGETHER (loadQuestionTargets), NOT as the per-role UNION. The
      // union deadlocks a SAME-HOME node that holds an undispatched entry of one role AND an in-flight
      // rerun of another (the per-role designer source is blind to an in-flight questioner → parks the
      // node → stalls its pending rerun forever). The all-role partition is in-flight-aware across every
      // role, so such a node RUNS its in-flight rerun + re-parks next tick.
      const {
        parked: deferredHandlerNodeIds,
        queued,
        untold,
      } = await ports.collaboration.loadQuestionTargets(taskId)
      f = await deriveFrontier(
        ports.persistence.selection,
        ports.task.taskId,
        rows,
        definition,
        scopeNodes,
        scopeIds,
        { containerRunId, iteration },
        upstreamsOf,
        new Set(inFlight.keys()),
        dispatchedThisInvocation,
        openClarify.clarifyNodeIds,
        openClarify.askingRunIds,
        dispatchedPendingRowIds,
        deferredHandlerNodeIds,
        stayedInTheWay,
        queued,
      )

      // Of the nodes that a person sends something to, only those in front get a run. The others hear theirs when they run
      // behind them. A sync may have taken the one in front away since, or the way from it, and then nothing brings a node to
      // run any more. It gets a run of its own, before whoever reads from it starts.
      if (untold.size > 0) {
        const leftBehind = [...nodesThatAreThrough(f, definition, upstreamsOf)].filter((nodeId) =>
          untold.has(nodeId),
        )
        if (
          leftBehind.length > 0 &&
          (await ports.collaboration.dispatchQuestionsLeftBehind(taskId, new Set(leftBehind)))
        )
          continue
      }

      for (const [nodeId, runId] of f.stepsAside) {
        const node = scopeNodeById.get(nodeId)
        if (node === undefined) continue
        steppingAside.set(nodeId, runId)
        track(nodeId, stepAside(node))
      }
      for (const nodeId of f.ready) {
        const node = scopeNodeById.get(nodeId)
        if (node === undefined) continue
        dispatchedThisInvocation.add(nodeId)
        const anchor = f.pendingAnchors.get(nodeId)
        if (anchor !== undefined) dispatchedPendingRowIds.add(anchor)
        track(nodeId, ports.executeNode({ node, containerRunId, iteration, log }))
      }
    }

    if (inFlight.size === 0) {
      if (handoffRequested) return { kind: 'handoff' }
      if (f === undefined) throw new Error('task DAG frontier was not derived')
      // Quiescent — nothing running and nothing newly ready. The priority
      // decision (awaiting_human > awaiting_review > firstFailure > exhausted
      // > done > stalled) lives in the pure decideScopeOutcome (RFC-095,
      // dispatchFrontier.ts) so it is table-testable; the stalled branch now
      // names the blocked nodes (audit S-12) instead of a bare message.
      const outcome = decideScopeOutcome(
        f,
        failedInRecovery(f.unmerged, args.recovered?.unmerged) ??
          firstFailureDetail ??
          brokeOffDetail,
        containerRunId === null ? 'task' : 'wrapper',
      )
      if (outcome.kind === 'awaiting_human' || outcome.kind === 'awaiting_review') {
        // The task stops, and only questions that go by themselves are left. No tick comes any more that could send them.
        if (
          containerRunId === null &&
          outcome.kind === 'awaiting_human' &&
          f.awaitingHuman.length === 0
        )
          await ports.collaboration.handBackDeferredQuestions(taskId)
        return { kind: outcome.kind, detail: detailFor(outcome.nodeId, parkedDetail) }
      }
      const nothingElseFailed =
        firstFailureDetail === undefined && f.failed.length === 0 && f.exhausted.length === 0
      return outcome.kind === 'failed' && brokeOffDetail !== undefined && nothingElseFailed
        ? { ...outcome, brokeOff: true }
        : outcome
    }

    const { nodeId, result } = await Promise.race(inFlight.values()).catch(
      async (error: unknown) => {
        // Once control has been handed off, every admitted operation must ACK
        // before this invocation leaves, including when a sibling rejects.
        // RFC-712: so must the siblings of a daemon-level interruption.
        if (handoffRequested || daemonInterrupted()) await Promise.allSettled(inFlight.values())
        throw error
      },
    )
    inFlight.delete(nodeId)

    if (result.kind === 'handoff') {
      handoffObserved = true
      continue
    }

    if (result.processUnreaped === true) {
      // Do not derive another frontier while an old framework child can still
      // write the canonical worktree. Existing siblings were already admitted;
      // let them settle, but mint no replacement work in this invocation.
      await Promise.allSettled(inFlight.values())
      inFlight.clear()
      return {
        kind: 'failed',
        processUnreaped: true,
        detail: {
          summary: result.summary,
          message: result.message,
          nodeId,
        },
      }
    }

    if (result.kind === 'canceled') {
      // Hard short-circuit (user-tripped signal): no point draining the rest
      // of the NODE promises; commit&push synthetics are drained (revision #2).
      // RFC-712: a daemon-level interruption drains them all.
      await drainCommitPush()
      await settleInFlightOnInterruption()
      return {
        kind: 'canceled',
        detail: { summary: result.summary, message: result.message, nodeId },
      }
    }
    const steppedAside = steppingAside.get(nodeId)
    if (steppedAside !== undefined) {
      steppingAside.delete(nodeId)
      if (result.kind === 'ok') {
        // It goes on when what is before it is complete, like one that has not been started in this invocation.
        dispatchedThisInvocation.delete(nodeId)
        dispatchedPendingRowIds.delete(steppedAside)
        continue
      }
      stayedInTheWay.add(nodeId)
    }
    if (result.kind === 'awaiting_review' || result.kind === 'awaiting_human') {
      // Park: record the detail and re-derive next tick. Other branches may
      // still be in flight; only when the scope goes quiescent does the
      // terminal block bubble this up (priority canceled > awaiting_human >
      // awaiting_review > failed). An un-answered clarify cannot be silently
      // lost just because a sibling failed.
      parkedDetail.set(nodeId, { summary: result.summary, message: result.message })
      continue
    }
    if (result.kind === 'failed') {
      // Record the first failure but do NOT short-circuit — sibling branches
      // may still surface awaiting_human / awaiting_review. The failed row is
      // in `dispatchedThisInvocation`, so deriveFrontier will NOT re-dispatch
      // it this call (it lands in the `failed` bucket); a fresh invocation
      // (resume/retry) re-mints it via isDispatchable (N1).
      const detail = { summary: result.summary, message: result.message, nodeId }
      if (result.brokeOff === true) brokeOffDetail ??= detail
      else firstFailureDetail ??= detail
      continue
    }
    // ok — auto commit&push after a top-level node completes (startCommitPush).
    if (
      !handoffRequested &&
      ports.task.autoCommitPush &&
      ports.task.topLevelIds.has(nodeId) &&
      !nodeId.startsWith('commitpush:')
    ) {
      const node = scopeNodeById.get(nodeId)
      const rows = await ports.persistence.nodeExecution.list({
        taskId,
        containerRunId,
        parentNodeRunId: null,
      })
      if (node !== undefined && !holdsUnendedWork(rows)) startCommitPush(node)
    }
  }
}

/**
 * RFC-076 PR-B — terminal detail for a parked / failed node when the scope goes
 * quiescent. A node parked THIS invocation has its summary/message captured in
 * `parked`; a node parked in a PRIOR invocation (e.g. a resume that never had to
 * re-run it) has no entry and falls back to '' — matching the old wrapper
 * bubbling (`subRes.detail?.summary ?? ''`) and the fact that the top-level
 * runTask ignores awaiting detail entirely (it only sets the task status chip).
 */
function detailFor(
  nodeId: string,
  parked: Map<string, { summary: string; message: string }>,
): { summary: string; message: string; nodeId: string } {
  const d = parked.get(nodeId)
  return { summary: d?.summary ?? '', message: d?.message ?? '', nodeId }
}
