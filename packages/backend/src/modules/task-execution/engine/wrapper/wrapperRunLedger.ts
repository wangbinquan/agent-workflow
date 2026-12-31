// RFC-413 — the durable wrapper-row lifecycle behind WrapperRuntime (RFC-339): find and re-enter a resumable
// generation in its frame (RFC-354), capture the body's closure, mint the container row, and settle park /
// interrupt / terminal states, yielding to an external terminal state (RFC-230). Moved verbatim from
// composition/wrapperRunLifecycle.ts onto the ledger's persistence ports.
import { WRAPPER_STARTED_ANEW } from '@agent-workflow/shared'
import { nodeRunMintIdentityForSlot } from '../../application/nodeRunMintIdentity'
import type {
  WrapperRunLedgerPort,
  WrapperRunLedgerPorts,
} from '../../application/ports/wrapperRunLedger'
import {
  WrapperSupersededSignal,
  type OpenWrapperGeneration,
  type WrapperExecutionRequest,
  type WrapperNodeKind,
  type WrapperSettlement,
} from '../../domain/wrapperExecution'
import { listedBefore } from '../../domain/gitWrapperList'
import { runsByPlace } from '../../domain/runsByPlace'
import {
  firstRound,
  stoppedRound,
  WRAPPER_GOES_ON,
  wrapperBodyRunId,
  wrapperStructure,
} from '../../domain/wrapperBody'
import { wrapperExternalUpstreamSources } from '../../domain/wrapperGraph'
import {
  wrapperOpening,
  type LeftBehind,
  type OpenableWrapperRun,
} from '../../domain/wrapperOpening'
import { loadFrameChain } from '../../application/frameChain'
import { resolveSourceFrame } from '../../domain/environmentChain'

function isSupersedableTransitionError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code
  return code === 'illegal-node-run-transition' || code === 'concurrent-node-run-transition'
}

async function supersedingWrapperOutcome(ports: WrapperRunLedgerPorts, wrapperRunId: string) {
  const current = await ports.persistence.wrapperRuns.readStatus(wrapperRunId)
  if (current === 'canceled') {
    return {
      kind: 'canceled' as const,
      summary: 'wrapper canceled while finalizing',
      message: 'wrapper-superseded-canceled',
    }
  }
  if (current === 'interrupted') {
    return {
      kind: 'failed' as const,
      summary: 'wrapper interrupted while finalizing',
      message: 'wrapper-superseded-interrupted',
    }
  }
  return null
}

async function clearWrapperReuseDisabled(
  ports: WrapperRunLedgerPorts,
  wrapperRunId: string,
): Promise<void> {
  await ports.persistence.wrapperRuns.clearReuseDisabled({
    nodeRunId: wrapperRunId,
    ...(ports.execution === undefined ? {} : { executionContext: ports.execution }),
  })
}

async function settleTerminal(
  ports: WrapperRunLedgerPorts,
  wrapperRunId: string,
  settlement: Exclude<WrapperSettlement, { rowStatus: 'interrupted' }>,
): Promise<void> {
  try {
    await ports.persistence.nodeRuns.set({
      nodeRunId: wrapperRunId,
      to: settlement.rowStatus as 'done' | 'failed' | 'canceled' | 'exhausted',
      allowedFrom: ['running', 'awaiting_review', 'awaiting_human'],
      reason: 'wrapper-finalize',
      extra: {
        identity: {
          finishedAt: Date.now(),
          ...(settlement.errorMessage === undefined
            ? {}
            : { errorMessage: settlement.errorMessage }),
        },
      },
      ...(ports.execution === undefined ? {} : { executionContext: ports.execution }),
    })
  } catch (error) {
    if (!isSupersedableTransitionError(error)) throw error
    const outcome = await supersedingWrapperOutcome(ports, wrapperRunId)
    if (outcome === null) throw error
    await clearWrapperReuseDisabled(ports, wrapperRunId)
    ports.log.info('wrapper finalize superseded by external terminal state', {
      wrapperRunId,
      attempted: settlement.rowStatus,
      outcome: outcome.message,
    })
    throw new WrapperSupersededSignal(outcome)
  }
  await clearWrapperReuseDisabled(ports, wrapperRunId)
}

/**
 * RFC-354 — capture the closure: every external source the body reads is
 * bound to the settled row visible in the frame the environment chain
 * resolves it to, from the frame the wrapper node itself lives in. A
 * source the chain cannot see is left out (the body read fails loudly).
 */
async function captureReads(
  ports: WrapperRunLedgerPorts,
  request: WrapperExecutionRequest,
): Promise<Readonly<Record<string, string>>> {
  const frame = { containerRunId: request.containerRunId, iteration: request.iteration }
  const chain = await loadFrameChain(
    { read: (id: string) => ports.persistence.nodeExecution.read(id) },
    frame,
  )
  const sources: Array<{ nodeId: string; nodeKind?: string; frame: typeof frame }> = []
  for (const sourceNodeId of [
    ...wrapperExternalUpstreamSources(request.node.id, ports.definition),
  ].sort()) {
    const resolved = resolveSourceFrame({
      sourceNodeId,
      targetNodeId: request.node.id,
      parents: ports.containerOf,
      frame,
      containerRows: chain.rows,
    })
    if (resolved.ok)
      sources.push({
        nodeId: sourceNodeId,
        nodeKind: ports.definition.nodes.find((node) => node.id === sourceNodeId)?.kind,
        frame: resolved.frame,
      })
  }
  return ports.persistence.wrapperRuns.resolveConsumed({ taskId: ports.taskId, sources })
}

/**
 * Ends what is left open in the bodies that the wrapper has given up: nobody runs, answers or merges it any more. Before
 * anything else is written, so that the next opening finds what is left when this one is stopped in between.
 */
async function endLeftBehind(
  ports: WrapperRunLedgerPorts,
  { notEnded, notMerged }: LeftBehind<OpenableWrapperRun>,
): Promise<void> {
  const execution = ports.execution === undefined ? {} : { executionContext: ports.execution }
  const reason = 'superseded-by-newer-generation'
  const hasAsked = ({ status }: OpenableWrapperRun) => status !== 'pending'
  // What people were asked goes first: once the run of a gate has ended, nobody looks here for what it has asked.
  const gateRunIds = notEnded.filter(hasAsked).map(({ id }) => id)
  if (gateRunIds.length > 0)
    await ports.collaboration.callOffGates({
      taskId: ports.taskId,
      gateRunIds,
      reason: WRAPPER_STARTED_ANEW,
      ...execution,
    })
  for (const run of notEnded) {
    try {
      await ports.persistence.nodeRuns.transition({
        nodeRunId: run.id,
        event: { kind: 'cancel-by-supersede', reason },
        extra: {
          identity: {
            finishedAt: Date.now(),
            ...(hasAsked(run) ? { errorMessage: WRAPPER_STARTED_ANEW } : {}),
          },
        },
        ...execution,
      })
    } catch (error) {
      // Somebody has decided or answered it in this moment.
      if (!isSupersedableTransitionError(error)) throw error
    }
  }
  for (const { id } of notMerged)
    await ports.persistence.mergeStates.tryTransition({
      nodeRunId: id,
      event: { kind: 'abandon', reason },
      ...execution,
    })
}

export function createWrapperRunLedger(ports: WrapperRunLedgerPorts): WrapperRunLedgerPort {
  return {
    async openGeneration<K extends WrapperNodeKind>(
      kind: K,
      request: WrapperExecutionRequest<K>,
    ): Promise<OpenWrapperGeneration<K>> {
      const execution = ports.execution === undefined ? {} : { executionContext: ports.execution }
      // RFC-354: a generation is keyed by the FRAME the wrapper node lives in
      // (`request.containerRunId`, null at the top) plus the round inside it —
      // a nested loop re-entered on the outer loop's 2nd round finds no
      // resumable row and mints a fresh generation instead of reusing round 1.
      const place = {
        nodeId: request.node.id,
        containerRunId: request.containerRunId,
        iteration: request.iteration,
      }
      const reads = kind === 'wrapper-fanout' ? null : await captureReads(ports, request)
      const recorded = reads === null ? undefined : { inputs: ports.consumedInputs(reads) }
      const runs = runsByPlace(await ports.persistence.nodeExecution.list({ taskId: ports.taskId }))
      const structure = wrapperStructure(ports.definition, request.node.id)
      const lists = () => (kind === 'wrapper-git' ? listedBefore(place, runs) : [])

      const opening = wrapperOpening(place, runs, ports.definition, reads)
      await endLeftBehind(ports, opening.leftBehind)
      if (opening.kind === 'take-up') {
        const existing = await ports.persistence.wrapperRuns.findResumable({
          taskId: ports.taskId,
          nodeId: request.node.id,
          containerRunId: request.containerRunId,
          iteration: request.iteration,
        })
        if (existing === null) throw new Error(`wrapper-run-not-resumable:${opening.run.id}`)
        const enteredRunning = existing.status !== 'running'
        if (enteredRunning) {
          await ports.persistence.nodeRuns.set({
            nodeRunId: existing.id,
            to: 'running',
            allowedFrom: [
              'pending',
              'awaiting_review',
              'awaiting_human',
              'interrupted',
              'canceled',
              'failed',
            ],
            allowTerminal: true,
            reason: kind === 'wrapper-fanout' ? 'wrapper-fanout-resume' : 'wrapper-resume',
            extra: {
              // At work again: how it ended the last time does not hold any more.
              identity: { finishedAt: null, errorMessage: null },
              // In the write that starts it, and not when it has brought back what it had: stopped in between, it would say
              // that it has read what it has not seen yet.
              ...(opening.readsAnew && request.handOver !== true ? recorded : {}),
            },
            ...execution,
          })
        }
        return {
          kind,
          runId: existing.id,
          resumed: true,
          enteredRunning,
          previous: existing.previous,
          body: {
            runId: wrapperBodyRunId(opening.run, runs),
            firstRound: firstRound(opening.run, runs, kind),
            structure,
            listedBefore: existing.previous.wrapperProgressJson === null ? lists() : [],
          },
        }
      }
      if (request.handOver === true)
        throw new Error(`wrapper-hand-over-without-run:${request.node.id}`)
      const runId = await ports.persistence.nodeRuns.mint({
        ...nodeRunMintIdentityForSlot(
          {
            kind: 'container',
            nodeId: request.node.id,
            frame: { containerRunId: request.containerRunId, iteration: request.iteration },
          },
          { kind: 'current' },
        ),
        taskId: ports.taskId,
        nodeId: request.node.id,
        status: 'pending',
        cause: opening.kind === 'go-on' ? WRAPPER_GOES_ON : 'wrapper-init',
        containerRunId: request.containerRunId,
        iteration: request.iteration,
        ...(recorded === undefined ? {} : { overrides: recorded }),
        ...execution,
      })
      await ports.persistence.nodeRuns.transition({
        nodeRunId: runId,
        event: { kind: 'mark-running' },
        ...execution,
      })
      return {
        kind,
        runId,
        resumed: false,
        enteredRunning: true,
        previous: null,
        body: {
          ...(opening.kind === 'go-on'
            ? {
                runId: wrapperBodyRunId(opening.from, runs),
                firstRound: stoppedRound(opening.from, runs, kind),
              }
            : { runId, firstRound: kind === 'wrapper-loop' ? 0 : request.iteration }),
          structure,
          listedBefore: lists(),
        },
      }
    },

    async settle<K extends WrapperNodeKind>(
      generation: OpenWrapperGeneration<K>,
      settlement: WrapperSettlement,
    ): Promise<void> {
      const leaveOpen = (event: 'mark-interrupted' | 'step-aside' | 'park-human' | 'park-review') =>
        ports.persistence.nodeRuns.transition({
          nodeRunId: generation.runId,
          event: { kind: event },
          ...(settlement.errorMessage === undefined
            ? {}
            : { extra: { identity: { errorMessage: settlement.errorMessage } } }),
          ...(ports.execution === undefined ? {} : { executionContext: ports.execution }),
        })
      switch (settlement.rowStatus) {
        case 'interrupted':
          await leaveOpen('mark-interrupted')
          return
        case 'pending':
          await leaveOpen('step-aside')
          return
        case 'awaiting_human':
          await leaveOpen('park-human')
          return
        case 'awaiting_review':
          await leaveOpen('park-review')
          return
        default:
          await settleTerminal(ports, generation.runId, settlement)
      }
    },
  }
}
