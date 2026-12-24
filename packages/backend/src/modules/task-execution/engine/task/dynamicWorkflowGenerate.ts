// RFC-167 PR-2 — the dynamic-workflow GENERATE engine (design §3.1).
//
// runTask dispatches here for workgroup tasks whose mode is 'dynamic_workflow'
// while dw.phase is anything but 'executing' (deriveWorkgroupDispatch, shared).
// One pass = drive the built-in orchestrator agent to emit a workflow JSON,
// convert + validate it (layer 1 generic validateWorkflowDef, layer 2 v1
// constraints), then park the task behind the human confirm gate:
//
//   generating/rejected ──(orchestrator run + two-layer validation)──▶
//     awaiting_confirm + gate holder run (awaiting_review)
//   validation failure ──▶ bounded retry with the error list injected
//     (DW_MAX_GENERATE_ATTEMPTS total per pass) ──▶ exhausted = failed
//
// The confirm REST (task-execution/inbound/http/workgroupTaskRoutes.ts) swaps the generated DAG into
// task.workflow_snapshot atomically inside the continuation admission and
// flips dw.phase='executing'; the resumed runTask then runs the REAL DAG via
// runScope — this engine never executes the generated graph itself.
//
// Mechanics reuse: all process-level work (frozen runtime, iso worktree,
// runNode, merge-back) rides the SAME workgroup host hooks the round engine
// uses (`ports.host`, bound in composition) — tests drive it with fake hooks.
//
// RFC-410: moved from services/dynamicWorkflowRunner.ts into the task control
// plane; the generation rules are domain/dynamicWorkflowGeneration.ts, the
// orchestrator agent and prompt domain/dynamicWorkflowOrchestrator.ts.

import {
  fenceUntrusted,
  parseTriggerContextJson,
  triggerContextContract,
  DwStateSchema,
  type Agent,
  type DwState,
  type ParsedTriggerContext,
  type WorkgroupRuntimeConfig,
} from '@agent-workflow/shared'
import type {
  DynamicWorkflowGenerateArgs,
  DynamicWorkflowGeneratePorts,
} from '../../application/ports/dynamicWorkflowGenerate'
import type { DynamicWorkflowPersistence } from '../../application/ports/dynamicWorkflowPersistence'
import type { NodeRunLifecyclePersistence } from '../../application/ports/nodeRunLifecyclePersistence'
import {
  DW_GATE_CAUSE,
  DW_GENERATE_CAUSE,
  DW_MAX_GENERATE_ATTEMPTS,
  evaluateGeneratedWorkflow,
} from '../../domain/dynamicWorkflowGeneration'
import {
  buildDwPoolMembers,
  buildOrchestratorAgent,
  buildOrchestratorPrompt,
  DW_ORCHESTRATOR_NODE_ID,
  dwPoolTokenMap,
  ORCHESTRATOR_WORKFLOW_PORT,
} from '../../domain/dynamicWorkflowOrchestrator'
import { nodeRunMintIdentityForSlot } from '../../application/nodeRunMintIdentity'
import { nodeRunAttemptIndex } from '../../domain/nodeRunAttempt'
import type { TaskScopeOutcome } from '../../domain/taskEngine'

interface DwDbState {
  config: WorkgroupRuntimeConfig
  dw: DwState
  triggerSource: ParsedTriggerContext
}

async function loadDwDbState(
  persistence: DynamicWorkflowPersistence,
  taskId: string,
): Promise<DwDbState | null> {
  const row = await persistence.loadTask(taskId)
  if (row === null || row.dwStateJson === null) return null
  const config = row.workgroupConfig?.runtime.config
  if (config == null) return null
  // RFC-217 T2 — the dw checkpoint lives in workgroup_task_state (complete
  // DwState, zod-validated, single writer while the task runs).
  let dw: DwState
  try {
    const parsed = DwStateSchema.safeParse(JSON.parse(row.dwStateJson))
    if (!parsed.success) return null
    dw = parsed.data
  } catch {
    return null
  }
  return { config, dw, triggerSource: parseTriggerContextJson(row.triggerContextJson) }
}

/**
 * Resolve the orchestratable pool: the group's agent members, resolved BY the
 * frozen canonical `agentId` (RFC-223 PR-3b — rename/ABA-safe; NO name lookup),
 * deduped by id. A member with no frozen id (pre-RFC-223 / the R4-1 quarantine
 * sentinel) or a dangling id (agent deleted after launch) resolves to nothing
 * and is skipped — a fully unresolvable pool fails closed upstream. The pool
 * order here defines the deterministic `member#N` token assignment.
 */
async function resolvePool(
  persistence: DynamicWorkflowPersistence,
  config: WorkgroupRuntimeConfig,
): Promise<Agent[]> {
  const seen = new Set<string>()
  const pool: Agent[] = []
  for (const m of config.members) {
    if (m.memberType !== 'agent') continue
    const agentId = typeof m.agentId === 'string' && m.agentId.length > 0 ? m.agentId : null
    if (agentId === null || seen.has(agentId)) continue
    seen.add(agentId)
    const agent = await persistence.loadAgent(agentId)
    if (agent !== null) pool.push(agent)
  }
  return pool
}

/** Mint the confirm-gate holder run (task awaiting_review lifecycle invariant). */
async function openDwGate(nodeRuns: NodeRunLifecyclePersistence, taskId: string): Promise<void> {
  const gateRunId = await nodeRuns.mint({
    ...nodeRunMintIdentityForSlot(
      {
        kind: 'synthetic',
        syntheticKind: 'dw-gate',
        owner: { kind: 'task', id: taskId },
        discriminator: DW_ORCHESTRATOR_NODE_ID,
      },
      { kind: 'current' },
    ),
    taskId,
    nodeId: DW_ORCHESTRATOR_NODE_ID,
    status: 'pending',
    cause: DW_GATE_CAUSE,
  })
  await nodeRuns.set({
    nodeRunId: gateRunId,
    to: 'awaiting_review',
    allowedFrom: ['pending'],
    reason: 'dw-gate-open',
  })
}

const AWAITING_CONFIRM_RESULT: TaskScopeOutcome = {
  kind: 'awaiting_review',
  detail: { summary: 'dynamic workflow awaiting confirmation', message: 'dw-gate' },
}

/**
 * One generation pass (design §3.1). Persisted `(dw.phase, dw.generateAttempts,
 * dw.generatedDef)` is the idempotent checkpoint: re-entry after a crash or a
 * bare resume re-reads it and continues (attempts never reset mid-pass).
 */
export async function runDynamicWorkflowGenerate(
  ports: DynamicWorkflowGeneratePorts,
  args: DynamicWorkflowGenerateArgs,
): Promise<TaskScopeOutcome> {
  const { persistence, nodeRuns, host } = ports
  const { taskId, log } = args

  const state = await loadDwDbState(persistence, taskId)
  if (state === null) {
    return {
      kind: 'failed',
      detail: {
        summary: 'dynamic workflow config missing or invalid',
        message: 'workgroup_config_json unreadable or dw state missing',
      },
    }
  }
  const { config } = state
  let dw = state.dw

  if (state.triggerSource.kind === 'invalid') {
    return {
      kind: 'failed',
      detail: {
        summary: 'trigger-context-invalid',
        message: 'the frozen task trigger context is invalid',
      },
    }
  }

  // Defensive: the dispatch oracle never routes 'executing' here; if a future
  // caller does, refuse loudly rather than re-running generation over a task
  // whose snapshot is already the real DAG.
  if (dw.phase === 'executing') {
    return {
      kind: 'failed',
      detail: {
        summary: 'dw-phase-invariant',
        message: `generate engine invoked with phase='executing' (task ${taskId})`,
      },
    }
  }

  // Idempotent re-entry while parked: a bare resume (no confirm decision) must
  // re-park, not regenerate. The holder run usually survives; re-mint if a
  // crash lost it (the awaiting_review lifecycle invariant needs one).
  if (dw.phase === 'awaiting_confirm') {
    if (!(await persistence.hasAwaitingConfirmationRun(taskId, DW_GATE_CAUSE))) {
      await openDwGate(nodeRuns, taskId)
    }
    return AWAITING_CONFIRM_RESULT
  }

  const pool = await resolvePool(persistence, config)
  if (pool.length === 0) {
    return {
      kind: 'failed',
      detail: {
        summary: 'dynamic workflow agent pool is empty',
        message: 'no agent member resolves to an existing agent (deleted after launch?)',
      },
    }
  }
  // RFC-223 (PR-3b): assign each pool agent its opaque `member#N` token; the
  // LLM only ever sees / emits tokens. The map is the single point where a
  // returned token is converted back to a canonical agentId.
  const members = buildDwPoolMembers(pool)
  const tokenMap = dwPoolTokenMap(members)
  const validateLayerOne = await ports.validation.load()
  const orchestrator = buildOrchestratorAgent()

  // Codex impl-gate P2 (re-review): a task that failed 'dw-generate-exhausted'
  // persists generateAttempts === MAX. Reaching this point again means a HUMAN
  // resumed the failed task — that is an explicit "try again" and grants a
  // fresh attempt budget; without the reset the loop below would run zero
  // times and instantly re-fail with no new information. This never
  // self-loops: exhaustion fails the task, and only a manual resume (boot
  // auto-resume targets interrupted-only) re-enters with attempts at MAX.
  if (dw.generateAttempts >= DW_MAX_GENERATE_ATTEMPTS) {
    log.info('dynamic workflow resume grants a fresh generation budget', {
      taskId,
      priorAttempts: dw.generateAttempts,
    })
    dw = { ...dw, generateAttempts: 0 }
    await persistence.saveState(taskId, dw)
  }

  let errorNotice: string | null = null
  while (dw.generateAttempts < DW_MAX_GENERATE_ATTEMPTS) {
    if (args.signal?.aborted === true) return { kind: 'canceled' }

    const priorRunCount = await persistence.countNodeRuns(taskId, DW_ORCHESTRATOR_NODE_ID)
    const runId = await nodeRuns.mint({
      ...nodeRunMintIdentityForSlot(
        {
          kind: 'synthetic',
          syntheticKind: 'dw-orchestrator',
          owner: { kind: 'task', id: taskId },
          discriminator: DW_ORCHESTRATOR_NODE_ID,
        },
        { kind: 'current' },
      ),
      taskId,
      nodeId: DW_ORCHESTRATOR_NODE_ID,
      status: 'pending',
      cause: DW_GENERATE_CAUSE,
      retryIndex: nodeRunAttemptIndex({ kind: 'count', count: priorRunCount }),
      overrides: {
        config: {
          agentOverrideName: orchestrator.name,
          agentOverrideId: orchestrator.id,
        },
      },
    })
    const envelopeNonce = await nodeRuns.loadEnvelopeNonce(runId)

    const prompt =
      buildOrchestratorPrompt({
        charter: config.instructions,
        goal: config.goal,
        pool: members,
        ...(dw.rejectionComment !== undefined ? { rejectionComment: dw.rejectionComment } : {}),
        triggerContext: (() => {
          if (state.triggerSource.kind !== 'ok') return null
          const contract = triggerContextContract(state.triggerSource.value)
          return contract === null
            ? null
            : {
                namespace: contract.namespace,
                definitionId: contract.definitionRef.id,
                availableFields: contract.availableFields,
              }
        })(),
        envelopeNonce,
      }) +
      (errorNotice !== null
        ? `\n\n## Validation errors in your previous workflow\n\n${fenceUntrusted(
            'dynamic-workflow-validation-errors',
            errorNotice,
            envelopeNonce,
          )}\n\nRe-emit a CORRECTED workflow-output envelope with the FULL workflow JSON and the exact required nonce.`
        : '')

    const result = await host.runHost({
      nodeRunId: runId,
      nodeId: DW_ORCHESTRATOR_NODE_ID,
      agent: orchestrator,
      promptTemplate: prompt,
      // No workgroupProtocolBlock: the orchestrator uses the STANDARD
      // <workflow-output> protocol for its declared `workflow` port.
      // Generation only produces an envelope — its worktree writes are
      // discarded (never merged back): the graph it proposes has not passed
      // validation or the human confirm gate yet (Codex impl-gate P1).
      discardWrites: true,
    })
    if (result.processUnreaped === true) {
      // The old orchestrator may still be writing this task's worktree. This
      // is a process-admission barrier, not a model validation failure: a new
      // attempt could use another native id and bypass the old id's lease.
      return {
        kind: 'failed',
        detail: {
          summary: 'dw-runtime-child-unreaped',
          message:
            result.errorMessage ??
            'dynamic workflow orchestrator child could not be reaped; refusing replacement',
        },
      }
    }
    if (result.status === 'canceled') return { kind: 'canceled' }

    // 'awaiting' is unreachable by construction (the generation snapshot wires
    // no clarify node, so runHostNode fails a voluntary ask-back with
    // clarify-no-channel before reporting 'awaiting') — fold it into the
    // failure accounting anyway rather than wedging the pass.
    const failure =
      result.status !== 'done'
        ? [(result.errorMessage ?? `orchestrator run ${result.status}`).slice(0, 4000)]
        : null
    let evaluated = failure
      ? null
      : evaluateGeneratedWorkflow(
          result.outputs[ORCHESTRATOR_WORKFLOW_PORT],
          tokenMap,
          validateLayerOne,
        )

    if (evaluated !== null && evaluated.ok) {
      const triggerIssue = ports.rules.triggerPreflightIssue({
        root: evaluated.def,
        closureJson: null,
        source: state.triggerSource,
      })
      if (triggerIssue !== null) {
        const detail =
          triggerIssue.code === 'trigger-context-invalid'
            ? triggerIssue.code
            : `${triggerIssue.code}: ${triggerIssue.dependency.pointer}`
        evaluated = { ok: false, errors: [detail] }
      }
    }

    if (evaluated !== null && evaluated.ok) {
      const { rejectionComment: _consumed, ...rest } = dw
      dw = { ...rest, phase: 'awaiting_confirm', generatedDef: evaluated.def }
      await persistence.saveState(taskId, dw)
      await openDwGate(nodeRuns, taskId)
      log.info('dynamic workflow generated — awaiting confirmation', {
        taskId,
        attempts: dw.generateAttempts,
        nodes: evaluated.def.nodes.length,
      })
      return AWAITING_CONFIRM_RESULT
    }

    const errors = failure ?? (evaluated as { ok: false; errors: string[] }).errors
    errorNotice = errors.map((e) => `- ${e}`).join('\n')
    dw = { ...dw, generateAttempts: dw.generateAttempts + 1 }
    await persistence.saveState(taskId, dw)
    log.warn('dynamic workflow generation attempt failed', {
      taskId,
      attempt: dw.generateAttempts,
      errors: errors.slice(0, 5),
    })
  }

  return {
    kind: 'failed',
    detail: {
      summary: 'dw-generate-exhausted',
      message: `workflow generation failed ${DW_MAX_GENERATE_ATTEMPTS} attempt(s); last errors:\n${errorNotice ?? '(none recorded)'}`,
    },
  }
}
