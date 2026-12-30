// RFC-234 §0/§3.3/§7 (T5) — the intent turn engine.
//
// One turn = one ephemeral system-agent run (no opencode resume — multi-turn
// is full context replay):
//   mint turn row (envelope nonce persisted SAME tx — design-gate P2-1)
//   → build dump (fresh manifest, fences captured = commit baseline)
//   → INTENT.md + protocol block → runSystemAgent (natural runtime, Semaphore)
//   → parse envelope (summary + changeset XOR questions + optional requests)
//   → settle under context-epoch CAS: a superseded/cancelled turn archives as
//     error and NEVER installs a draft (design-gate P0-3); a valid changeset
//     mints an IMMUTABLE draft revision (design-gate P1-5).
//
// Budgets (config): generate / question round caps per session. Boot recovery
// + scratch GC live in ./maintenance.ts.

import { z } from 'zod'
import { ulid } from 'ulid'
import {
  privilegedNodeLensFor,
  INTENT_RESOURCE_TYPES,
  type IntentResourceType,
  INTENT_LIMITS,
  IntentMountRequestsSchema,
  IntentQuestionsSchema,
  buildProtocolBlock,
  canonicalIntentJson,
  cleanJsonText,
  cleanTextValues,
  maskDiagnosticsText,
  parseIntentChangeset,
  classifyMissingEnvelope,
  type IntentQuestion,
} from '@agent-workflow/shared'
import type { Actor } from './ports/actor'
import { createLogger, type Logger } from '@/platform/logging/logger'
import { Semaphore } from '@/platform/contracts/semaphore'
import { generateEnvelopeNonce } from '@/platform/contracts/envelopeNonce'
import { extractLastEnvelope, parseEnvelope } from '@agent-workflow/shared'
import type {
  IntentSystemAgentRunFamily as SystemAgentRunFamily,
  IntentSystemAgentRunResult as SystemAgentRunResult,
} from './ports/intentSystemAgent'
import { IntentTurnSessionEventSink } from './turnSession'
import { buildIntentDump } from './dumpBuilder'
import { parseHandleWatermark } from './manifest'
import { buildIntentDoc, privilegesFromLens, type IntentDocTurn } from '../domain/intentDoc'
import { validateDraftChangeset } from './resolveChangeset'
import { validateChangesetWorkflowGraphs } from './graphValidation'
import { draftGraphResolution } from '@/modules/intent/domain/workflowGraphCandidate'
import type { IntentWorkflowGraphValidationPort } from './ports/intentWorkflowGraphValidation'
import { sessionManifest, type ReservedIntentTurn, type IntentTurnRow } from './session'
import { sha256Hex } from '@/platform/contracts/hash'
import { normalizeIntentWorkflowCreateLayouts } from '@/modules/intent/domain/workflowCreateLayout'
import type { IntentResourceCatalogBinding } from './resourceCatalog'
import type {
  IntentDumpAuxiliaryQueries,
  IntentResolvedRuntime,
  IntentTurnResolvedRuntime,
  IntentTurnRuntimeResolver,
} from '@/modules/intent/application/ports/intentAuxiliaryQueries'
import type {
  IntentPersistence,
  IntentReservedTurnSettleCode,
} from '@/modules/intent/application/ports/intentPersistence'
import { applicationWorkAbortCause } from '@/platform/contracts/applicationWork'

export const INTENT_BUILDER_AGENT_NAME = 'aw-intent-builder'

/**
 * RFC-713: the error a turn settles with when the application's work admission stopped it — a provider switch's freeze
 * (the turn is retryable once the database is serving again), or the daemon's shutdown (the code its next boot
 * recovery would record anyway). Null when the admission did not stop it.
 */
export function intentTurnAdmissionStopCode(
  signal: AbortSignal | undefined,
): IntentReservedTurnSettleCode | null {
  switch (applicationWorkAbortCause(signal)) {
    case 'provider-switch':
      return 'intent-run-provider-switch'
    case 'daemon-shutdown':
      return 'intent-run-daemon-restart'
    default:
      return null
  }
}

/** Frozen in source (distiller precedent — memoryDistiller.ts DISTILLER_SYSTEM_PROMPT).
 *  Deliberately English-only and short: INTENT.md carries the full contract. */
export const INTENT_BUILDER_SYSTEM_PROMPT = `You are the agent-workflow intent builder — a resource architect.
Read INTENT.md in your working directory FIRST; it defines the platform model,
the session goal and history, and your exact output contract. Explore
inventory/ and mounted/ as needed. Use the ordinary runtime tools available to
you when they help produce a correct result; return the final result through
the required envelope on stdout.
Never invent identifiers: reference existing resources by their res#…
handles and new ones by $new:… tempRefs. Secret values must be the ‹secret›
sentinel. When the intent is ambiguous, ask structured questions instead of
guessing.`

export interface IntentTurnConfig {
  runtime: IntentResolvedRuntime
  /** Output-language directive text; null → mirror the user's input language. */
  lang: string | null
  timeoutMs: number
  stdoutCapBytes: number
  maxGenerateRounds: number
  maxQuestionRounds: number
  extraInstructions: string | null
  scratchRetentionHours?: number
  /** RFC-348 D5b — the runtime an agent inherits when it omits `runtime` (name + protocol). */
  effectiveDefaultRuntime?: { name: string; protocol: string }
}

export type SelectedIntentTurnConfig = Omit<IntentTurnConfig, 'runtime'> & {
  readonly runtime: IntentTurnResolvedRuntime
}

/**
 * RFC-699 (RFC-294 S20, intent): one application's live turn state — the two runtime slots every turn waits for (FIFO)
 * around its runtime call, and the abort controller of each session's running turn. Bootstrap builds one per application
 * in `composeDaemonIntentModules` and hands the same instance to the HTTP routes and the dispatcher (HTTP launches,
 * follow-ups and the queued-resumption job); a second application builds its own.
 */
export interface IntentTurnActivity {
  /** Wait for one of the two runtime slots; the returned function frees it (call it once). */
  acquireRunSlot(): Promise<() => void>
  /** The session's running turn is now this controller (set right after `beginTurn`). */
  register(sessionId: string, controller: AbortController): void
  /** Abort the session's running turn; false when this application has none. */
  abort(sessionId: string): boolean
  /** Drop the session's controller; with `controller`, only while the entry is still that controller. */
  unregister(sessionId: string, controller?: AbortController): void
}

export function createIntentTurnActivity(): IntentTurnActivity {
  const intentSem = new Semaphore(2)
  const liveTurnAborts = new Map<string, AbortController>()
  return {
    acquireRunSlot: () => intentSem.acquire(),
    register(sessionId, controller) {
      liveTurnAborts.set(sessionId, controller)
    },
    abort(sessionId) {
      const controller = liveTurnAborts.get(sessionId)
      if (controller === undefined) return false
      controller.abort()
      return true
    },
    unregister(sessionId, controller) {
      if (controller !== undefined && liveTurnAborts.get(sessionId) !== controller) return
      liveTurnAborts.delete(sessionId)
    },
  }
}

export interface RunIntentTurnDeps {
  persistence: IntentPersistence
  appHome: string
  config: SelectedIntentTurnConfig
  /** RFC-699: the application's turn activity (runtime slots and abort controllers). */
  readonly turnActivity: IntentTurnActivity
  readonly resourceCatalog: IntentResourceCatalogBinding
  readonly dumpAuxiliary: IntentDumpAuxiliaryQueries
  /** RFC-358 —— 工作流图校验（resource-catalog 的 public 合同，由 bootstrap 装配）。 */
  readonly graphValidation: IntentWorkflowGraphValidationPort
  readonly systemAgents: SystemAgentRunFamily
  /** WS seam (T7 wires the broadcaster); default noop. */
  onSessionEvent?: (event: {
    type: string
    sessionId: string
    turnId?: string
    eventSeq?: number
  }) => void
  log?: Logger
}

export interface IntentTurnOutcome {
  turnId: string
  kind: 'questions' | 'changeset' | 'error'
  errorCode?: string
  draftRevision?: number
  /** RFC-358 —— 本轮的 blocking error 条数（第一层；图校验的 error 不阻断提交，见 RFC-401 §5 第 8 项）。 */
  blockingErrors?: number
  /** RFC-358 —— 本轮自己就是图修复轮。 */
  graphRepairTurn?: boolean
  /** RFC-358 —— settle 事务里顺手铸好的图修复轮预约（无空窗）。 */
  graphRepair?: ReservedIntentTurn
}

/**
 * RFC-348 D4 (RFC-235 D33) — the resource type the user picked when opening the
 * session, read off the first user turn's `hint` and parsed against the roster.
 * Free text (pre-RFC-348 sessions) and absence both mean "no preference".
 */
export function requestedArtifactTypeOf(
  turns: readonly { role: string; kind: string; contentJson: string }[],
): IntentResourceType | null {
  // `kind === 'message'` is only ever a USER turn (agent turns are questions /
  // changeset / error), so the turn role needs no comparison here — and the
  // RFC-305 architecture lock treats `role === 'user'` as an account-role predicate.
  const first = turns.find((t) => t.kind === 'message')
  if (first === undefined) return null
  let hint: unknown
  try {
    hint = (JSON.parse(first.contentJson) as { hint?: unknown }).hint
  } catch {
    return null
  }
  const parsed = z.enum(INTENT_RESOURCE_TYPES).safeParse(hint)
  return parsed.success ? parsed.data : null
}

function turnDisplayText(turn: IntentTurnRow): string {
  const content = JSON.parse(turn.contentJson) as Record<string, unknown>
  switch (turn.kind) {
    case 'message':
      return String(content.message ?? '')
    case 'answers':
    case 'mount-approval':
      return JSON.stringify(content)
    case 'questions':
      return `asked: ${JSON.stringify(content.questions ?? [])}`
    case 'changeset':
      return String(content.summary ?? '(changeset)')
    case 'error':
      return `error: ${String(content.code ?? 'unknown')}`
    default:
      return ''
  }
}

/** Cancel either a live runtime or the durable reservation before fireTurn has
 * installed its AbortController. Reservation-first generation deliberately
 * creates that short window; leaving the old map-only cancel here would show
 * an enabled Cancel action that returns false while the row remains running.
 * The live abort is owner-gated at the route layer (RFC-699: in this application's turn activity). */
export async function cancelIntentTurn(
  turnActivity: IntentTurnActivity,
  persistence: IntentPersistence,
  actor: Actor,
  sessionId: string,
): Promise<boolean> {
  if (turnActivity.abort(sessionId)) return true
  return await persistence.cancelReservedTurn({
    ownerUserId: actor.user.id,
    sessionId,
    now: Date.now(),
  })
}

/** Settle a reservation that could not even resolve its runtime configuration.
 * The user-visible running row already exists, so leaving it live would create
 * an unrecoverable phantom turn. Exact slot + nonce checks make a concurrent
 * cancel/supersede a no-op instead of overwriting its newer state. */
export async function settleReservedIntentTurnStartFailure(
  turnActivity: IntentTurnActivity,
  persistence: IntentPersistence,
  input: {
    sessionId: string
    actor: Actor
    reservation: ReservedIntentTurn
    detail: string
    /** RFC-713: the error code (default `intent-runtime-config-unavailable`). */
    code?: IntentReservedTurnSettleCode
  },
): Promise<boolean> {
  const detail = maskDiagnosticsText(input.detail).slice(0, 2048)
  const settled = await persistence.settleReservedTurnStartFailure({
    ownerUserId: input.actor.user.id,
    sessionId: input.sessionId,
    turnId: input.reservation.turnId,
    envelopeNonce: input.reservation.envelopeNonce,
    detail,
    ...(input.code === undefined ? {} : { code: input.code }),
    now: Date.now(),
  })
  if (settled) turnActivity.unregister(input.sessionId)
  return settled
}

export async function runIntentTurn(
  deps: RunIntentTurnDeps,
  input: {
    sessionId: string
    actor: Actor
    reservation?: ReservedIntentTurn
    /**
     * RFC-713: the application work admission's signal. Aborted when a provider switch (or the daemon's shutdown)
     * closes the admission: the turn stops its run and settles before the freeze can complete.
     */
    signal?: AbortSignal
  },
): Promise<IntentTurnOutcome> {
  const log = deps.log ?? createLogger('intentTurn')
  const systemAgents = deps.systemAgents
  const now = Date.now()
  const turnId = input.reservation?.turnId ?? ulid()
  const envelopeNonce = input.reservation?.envelopeNonce ?? generateEnvelopeNonce()

  // ── mint the running turn + take the in-flight slot (one tx; nonce persists
  // with the row — design-gate P2-1) ──
  const minted = await deps.persistence.beginTurn({
    ownerUserId: input.actor.user.id,
    sessionId: input.sessionId,
    turnId,
    envelopeNonce,
    now,
    maxGenerateRounds: deps.config.maxGenerateRounds,
    ...(input.reservation === undefined
      ? {}
      : {
          reservation: {
            turnId: input.reservation.turnId,
            envelopeNonce: input.reservation.envelopeNonce,
            budget: input.reservation.budget,
          },
        }),
  })
  deps.onSessionEvent?.({ type: 'intent.turn.started', sessionId: input.sessionId, turnId })

  const launchRevision = minted.session.contextRevision
  const controller = new AbortController()
  deps.turnActivity.register(input.sessionId, controller)
  // RFC-713: the admission's abort stops this turn's run like a user cancel, and is told apart by its reason.
  const admissionSignal = input.signal
  const abortOnAdmission = (): void => controller.abort(admissionSignal?.reason)
  if (admissionSignal?.aborted === true) abortOnAdmission()
  else admissionSignal?.addEventListener('abort', abortOnAdmission, { once: true })
  const sessionEventSink = new IntentTurnSessionEventSink(deps.persistence, turnId, (eventSeq) => {
    deps.onSessionEvent?.({
      type: 'intent.turn.execution.updated',
      sessionId: input.sessionId,
      turnId,
      eventSeq,
    })
  })
  const markSessionCapture = async (
    state: 'complete' | 'incomplete',
    reason?: 'post-exit-flush-timeout',
  ): Promise<void> => {
    try {
      await sessionEventSink.markTerminal(state, reason)
    } catch (error) {
      // Session capture is auxiliary evidence. Never replace a valid Intent
      // questions/changeset/error outcome with an observation write failure.
      log.warn('intent-turn-session-terminal-write-failed', {
        sessionId: input.sessionId,
        turnId,
        err: maskDiagnosticsText(error instanceof Error ? error.message : String(error)),
      })
    }
  }

  const settle = async (
    kind: 'questions' | 'changeset' | 'error',
    content: Record<string, unknown>,
    opts: {
      runMeta?: Record<string, unknown>
      scratchRetained?: boolean
      draft?: { changesetJson: string; canonicalJson: string; validationJson: string }
      budgetDelta?: { generateRounds?: number; questionRounds?: number }
    } = {},
  ): Promise<IntentTurnOutcome> => {
    const settled = await deps.persistence.settleTurn({
      sessionId: input.sessionId,
      turnId,
      launchRevision,
      kind,
      content,
      ...(opts.runMeta === undefined ? {} : { runMetaJson: JSON.stringify(opts.runMeta) }),
      scratchRetained: opts.scratchRetained === true,
      ...(opts.budgetDelta === undefined ? {} : { budgetDelta: opts.budgetDelta }),
      ...(opts.draft === undefined
        ? {}
        : {
            draft: {
              changesetJson: opts.draft.changesetJson,
              validationJson: opts.draft.validationJson,
              draftHash: `sha256:${sha256Hex(opts.draft.canonicalJson)}`,
            },
          }),
      // RFC-358 T6（决策 D2）—— 只递材料，铸不铸由 settle 事务判定：本轮不是修复轮、
      // 以 changeset 收场、确实有图校验 error、预算还够，四条全中才铸。放在同一个
      // 事务里是为了让 in-flight 从旧轮直接过渡到新轮，中间不留可被误操作的空窗。
      ...(kind === 'changeset'
        ? {
            graphRepair: {
              turnId: ulid(),
              envelopeNonce: generateEnvelopeNonce(),
              maxGenerateRounds: deps.config.maxGenerateRounds,
            },
          }
        : {}),
      now: Date.now(),
    })
    deps.turnActivity.unregister(input.sessionId)
    deps.onSessionEvent?.({ type: 'intent.turn.finished', sessionId: input.sessionId, turnId })
    return settled
  }

  let forgetRetainedContents: (() => void) | undefined
  try {
    // ── context assembly ──
    const manifestBefore = sessionManifest(minted.session)
    const roots = manifestBefore
      .filter((e) => e.root)
      .map((e) => ({ resourceType: e.resourceType, resourceId: e.resourceId }))
    const dump = await buildIntentDump({
      actor: input.actor,
      resourceCatalog: deps.resourceCatalog,
      appHome: deps.appHome,
      mounts: roots,
      priorManifest: manifestBefore,
      // RFC-291 面 F — the rebuilt manifest drops evicted/deleted entries, so
      // its ordinals alone can go backwards; the persisted watermark is what
      // keeps a handle from being re-minted for a different resource.
      handleWatermark: parseHandleWatermark(minted.session.handleWatermarkJson),
      envelopeNonce,
      runtimeInventory: deps.dumpAuxiliary.runtimeInventory,
      loadAgentPorts: deps.dumpAuxiliary.loadAgentPorts,
      platformInventory: deps.dumpAuxiliary.platformInventory,
      ...(deps.config.effectiveDefaultRuntime === undefined
        ? {}
        : { effectiveDefaultRuntime: deps.config.effectiveDefaultRuntime }),
    })
    // Persist the fresh manifest (fences captured now = the commit baseline
    // for whatever draft this turn produces).
    await deps.persistence.refreshTurnManifest({
      sessionId: input.sessionId,
      turnId,
      launchRevision,
      manifest: dump.manifest,
      handleWatermarkJson: JSON.stringify(dump.handleWatermark),
      updatedAt: Date.now(),
    })

    const allTurns = (await deps.persistence.listTurns(input.sessionId)).filter(
      (candidate) => candidate.id !== turnId,
    )
    const docTurns: IntentDocTurn[] = allTurns.map((t) => ({
      seq: t.seq,
      role: t.role,
      kind: t.kind === 'running' ? 'error' : t.kind,
      text: turnDisplayText(t),
    }))
    const lastAgentTurn = [...allTurns].reverse().find((t) => t.role === 'agent')
    const pendingQuestions: IntentQuestion[] =
      lastAgentTurn?.kind === 'questions'
        ? ((JSON.parse(lastAgentTurn.contentJson) as { questions?: IntentQuestion[] }).questions ??
          [])
        : []
    const currentDraft =
      minted.session.currentDraftId === null
        ? undefined
        : ((await deps.persistence.findDraft(minted.session.currentDraftId)) ?? undefined)
    const currentValidation =
      currentDraft === undefined
        ? {}
        : (JSON.parse(currentDraft.validationJson) as { errors?: string[]; graphErrors?: string[] })
    const validationErrors = currentValidation.errors ?? []

    const intentDoc = buildIntentDoc({
      sessionTitle: minted.session.title,
      turns: docTurns,
      currentDraftJson: currentDraft?.changesetJson ?? null,
      validationErrors,
      graphErrors: currentValidation.graphErrors ?? [],
      pendingQuestions,
      hiddenDependencyNote:
        dump.hiddenDependencies.length === 0
          ? null
          : `Some mounted resources depend on resources you cannot see (${dump.hiddenDependencies
              .map((h) => `${h.parentHandle}: ${h.count}`)
              .join(', ')}). Propose copies or ask the user instead of guessing their contents.`,
      // RFC-291 面 C — id-only, never the name: these resources are ones the
      // actor can no longer see, so echoing their names would leak them.
      unavailableMountNote:
        dump.unavailableMounts.length === 0
          ? null
          : `Mounted resources unavailable this epoch (deleted, or no longer visible to you): ${dump.unavailableMounts
              .map((m) => `${m.handle} (${m.resourceType})`)
              .join(
                ', ',
              )}. They are absent from mounted/; do not guess their contents, and do not target them with an update.`,
      envelopeNonce,
      langDirective:
        deps.config.lang === null
          ? 'Write generated artifact prose (descriptions, prompts) in the language the user used in their intent.'
          : `Write generated artifact prose (descriptions, prompts) in: ${deps.config.lang}.`,
      // RFC-253 / RFC-269 — derive from the SAME lens the read redaction and the
      // two author gates read, inverted once here. Recomputing the two
      // `permissions.has(...)` checks locally would be a second source of truth
      // for "may this session author privileged nodes".
      privileges: privilegesFromLens(privilegedNodeLensFor(input.actor)),
      requestedArtifactType: requestedArtifactTypeOf(allTurns),
    })

    // Protocol tail: the SHARED block renders "list ALL these ports" with a
    // combined example — feeding it all four ports made models emit changeset
    // AND questions together (live deepseek run, 2026-07-28 → every turn died
    // on intent-ports-exclusive). Render the mainline shape (summary +
    // changeset) and state the exclusive/optional forms explicitly beside it.
    const prompt = `Read INTENT.md, inventory/ and mounted/ in your working directory, then produce this turn's result.${buildProtocolBlock(
      ['summary', 'changeset'],
      undefined,
      envelopeNonce,
    )}
EXCLUSIVITY RULE — emit EXACTLY ONE of \`changeset\` or \`questions\`, never both and never neither:
- Default (you can produce the build/modify result now): emit \`summary\` + \`changeset\` exactly as shown above.
- Only when you are blocked on user decisions: OMIT the \`changeset\` port entirely and emit \`summary\` plus <port name="questions">[{"id":"q1","question":"…","options":["…"],"multiSelect":false}]</port>.
- In either mode you MAY add <port name="requests">[{"resourceType":"agent","name":"…","reason":"…"}]</port> to SUGGEST mounting existing resources you could not find in mounted/; suggestions are approval-gated and never auto-applied.`
    const systemPrompt =
      deps.config.extraInstructions === null
        ? INTENT_BUILDER_SYSTEM_PROMPT
        : `${INTENT_BUILDER_SYSTEM_PROMPT}\n\n## Administrator instructions\n\n${deps.config.extraInstructions}`

    // RFC-713: stopped by the admission while the turn was being assembled: settle now instead of spawning a runtime only
    // to kill it (a turn stopped while it waits for a runtime slot runs with the aborted signal and settles the same way).
    const stoppedBeforeRun = intentTurnAdmissionStopCode(admissionSignal)
    if (stoppedBeforeRun !== null) {
      await markSessionCapture('complete')
      return settle('error', { code: stoppedBeforeRun })
    }

    // ── run ──
    const releaseSlot = await deps.turnActivity.acquireRunSlot()
    let result: SystemAgentRunResult
    try {
      const retainedContents = systemAgents.retainedContents
      const forget = retainedContents.forget
      result = await systemAgents.run({
        feature: 'intent-builder',
        observationDemand: {
          kind: 'intent-turn',
          originalId: input.sessionId,
          originalAttempt: turnId,
          name: '意图分析',
          ownerUserId: input.actor.user.id,
          purpose: 'system',
        },
        ...(deps.config.runtime.observationIdentity
          ? { runtimeObservationIdentity: deps.config.runtime.observationIdentity }
          : {}),
        agentName: INTENT_BUILDER_AGENT_NAME,
        systemPrompt,
        prompt,
        protocol: deps.config.runtime.protocol,
        runtimeBinding: deps.config.runtime.runtimeBinding,
        // RFC-237 (P1-2): RFC-154 config-dir profile of the selected runtime
        // row (folded over the protocol default by resolveInternalAgentRuntime)
        // — a custom claude fork that changed its discovery surface still lands
        // in the private per-run dir. opencode ignores both fields.
        configDirEnv: deps.config.runtime.configDir.env,
        configDirName: deps.config.runtime.configDir.name,
        model: deps.config.runtime.model,
        isSandbox: deps.config.runtime.isSandbox,
        seedFiles: [{ path: 'INTENT.md', content: intentDoc }, ...dump.seedFiles],
        workspaceScope: systemAgents.workspaces.capture({ namespace: 'intent', name: turnId }),
        timeoutMs: deps.config.timeoutMs,
        maxEventTextBytes: deps.config.stdoutCapBytes,
        abortSignal: controller.signal,
        eventSink: sessionEventSink,
        // Intent owns the second phase: protocol failures keep the successful
        // runtime scratch for bounded forensics; valid results release it.
        retainScratchOnSuccess: true,
        log,
      })
      const retainedRef = result.retainedRef
      forgetRetainedContents = () => forget.call(retainedContents, { retainedRef })
    } finally {
      releaseSlot()
    }
    await markSessionCapture(
      result.status === 'unreaped' ? 'incomplete' : 'complete',
      result.status === 'unreaped' ? 'post-exit-flush-timeout' : undefined,
    )

    let scratchReleaseFailed = false
    const buildRunMeta = (): Record<string, unknown> => ({
      runtime: deps.config.runtime.name,
      model: deps.config.runtime.model ?? null,
      durationMs: result.durationMs,
      exitCode: result.exitCode,
      status: result.status,
      outputEvidence: result.outputEvidence,
      ...(result.stderrTail === '' ? {} : { stderrTail: result.stderrTail }),
      // RFC-237 impl-gate P2 — the terminal claude is_error text (masked in
      // runSystemAgent) persists with the turn so "Not logged in"-class causes
      // are actionable, not just `intent-run-result-error`.
      ...(result.resultError === undefined ? {} : { resultError: result.resultError }),
      ...(result.scratchRetained
        ? { scratchRetentionHours: deps.config.scratchRetentionHours ?? 24 }
        : {}),
      ...(scratchReleaseFailed ? { scratchReleaseFailed: true } : {}),
    })
    let runMeta = buildRunMeta()
    const releaseScratch = async (): Promise<void> => {
      if (!result.scratchRetained) return
      const released = await systemAgents.retainedContents.release({
        retainedRef: result.retainedRef,
        scope: systemAgents.workspaces.capture({ namespace: 'intent', name: turnId }),
      })
      if (released.removed) result = { ...result, scratchRetained: false }
      else {
        scratchReleaseFailed = true
        log.warn('intent-scratch-release-failed', { turnId, reason: released.reason })
      }
      runMeta = buildRunMeta()
    }
    if (result.status !== 'ok') {
      // RFC-713: a run the admission aborted settles with the admission's code (`intent-run-provider-switch` during a
      // switch), not as a user cancel (`intent-run-aborted`).
      const stoppedByAdmission =
        result.status === 'aborted' ? intentTurnAdmissionStopCode(admissionSignal) : null
      return settle(
        'error',
        {
          code: stoppedByAdmission ?? `intent-run-${result.status}`,
        },
        { runMeta, scratchRetained: result.scratchRetained },
      )
    }

    // ── envelope ──
    const envelope = extractLastEnvelope(result.eventText, envelopeNonce)
    if (envelope === null) {
      return settle(
        'error',
        {
          code: 'intent-envelope-missing',
          reason: classifyMissingEnvelope(result.outputEvidence),
        },
        { runMeta, scratchRetained: result.scratchRetained },
      )
    }
    const parsed = parseEnvelope(
      envelope,
      ['summary', 'changeset', 'questions', 'requests'],
      envelopeNonce,
    )
    if (parsed.malformedPorts.length > 0) {
      return settle(
        'error',
        { code: 'intent-envelope-malformed', ports: parsed.malformedPorts },
        { runMeta, scratchRetained: result.scratchRetained },
      )
    }
    const summary = (parsed.ports.get('summary') ?? '').trim().slice(0, 2048)
    const changesetText = (parsed.ports.get('changeset') ?? '').trim()
    const questionsText = (parsed.ports.get('questions') ?? '').trim()
    const requestsText = (parsed.ports.get('requests') ?? '').trim()
    if ((changesetText === '') === (questionsText === '')) {
      return settle(
        'error',
        {
          code: 'intent-ports-exclusive',
          detail: `exactly one of changeset|questions required (changeset present=${
            changesetText !== ''
          }, questions present=${questionsText !== ''})`,
        },
        { runMeta, scratchRetained: result.scratchRetained },
      )
    }

    let mountRequests: unknown[] = []
    if (requestsText !== '') {
      try {
        const parsedRequests = IntentMountRequestsSchema.safeParse(
          cleanTextValues(JSON.parse(requestsText) as unknown),
        )
        if (parsedRequests.success) mountRequests = parsedRequests.data
      } catch {
        /* invalid requests are dropped — they are suggestions only */
      }
    }

    if (questionsText !== '') {
      let questions: unknown
      try {
        // RFC-746 D: the answer names the question and quotes the option, so both are kept as they can be stored.
        questions = cleanTextValues(JSON.parse(questionsText) as unknown)
      } catch (err) {
        return settle(
          'error',
          { code: 'intent-questions-invalid', detail: (err as Error).message },
          { runMeta, scratchRetained: result.scratchRetained },
        )
      }
      const q = IntentQuestionsSchema.safeParse(questions)
      if (!q.success) {
        return settle(
          'error',
          {
            code: 'intent-questions-invalid',
            detail: q.error.issues.map((i) => i.message).join('; '),
          },
          { runMeta, scratchRetained: result.scratchRetained },
        )
      }
      await releaseScratch()
      const budget = minted.budget
      if (budget.questionRounds >= deps.config.maxQuestionRounds) {
        return settle(
          'error',
          { code: 'intent-question-budget-exhausted' },
          { runMeta, scratchRetained: result.scratchRetained },
        )
      }
      return settle(
        'questions',
        { summary, questions: q.data, mountRequests },
        { runMeta, scratchRetained: result.scratchRetained, budgetDelta: { questionRounds: 1 } },
      )
    }

    // RFC-746 D: what is applied comes back from the page with every save, and a page may not send the character.
    const cs = parseIntentChangeset(cleanJsonText(changesetText))
    if (!cs.ok) {
      return settle(
        'error',
        {
          code: 'intent-changeset-invalid',
          // JSON syntax failures are not synonymous with truncation. The GLM
          // live probe emitted a short, normally-stopped response with one
          // delimiter missing, so keep the hint factual and conditional.
          errors:
            cs.errors[0]?.startsWith('changeset-json-invalid') === true
              ? [
                  ...cs.errors.slice(0, 32),
                  'hint: verify every JSON object/array delimiter; if the response was truncated, emit fewer or smaller ops this turn',
                ]
              : cs.errors.slice(0, 32),
        },
        { runMeta, scratchRetained: result.scratchRetained },
      )
    }
    const normalized = normalizeIntentWorkflowCreateLayouts(cs.changeset)
    const canonicalJson = canonicalIntentJson(normalized.changeset)
    const canonicalBytes = Buffer.byteLength(canonicalJson, 'utf8')
    if (canonicalBytes > INTENT_LIMITS.maxChangesetBytes) {
      return settle(
        'error',
        {
          code: 'intent-changeset-invalid',
          errors: [
            `changeset-too-large: ${canonicalBytes} bytes > ${INTENT_LIMITS.maxChangesetBytes} after workflow auto-layout (split into multiple submissions)`,
          ],
        },
        { runMeta, scratchRetained: result.scratchRetained },
      )
    }
    await releaseScratch()
    if (cs.jsonRepair !== undefined) {
      log.warn('intent-changeset-json-repaired', {
        sessionId: input.sessionId,
        turnId,
        repairKind: cs.jsonRepair.kind,
        repairOffset: cs.jsonRepair.offset,
      })
    }
    const report = validateDraftChangeset(dump.manifest, normalized.changeset, {
      agentBranchPorts: dump.agentBranchPorts,
    })
    report.errors.unshift(...normalized.errors)
    // RFC-358 §4 —— 第二层：工作流图校验。第一层（上面那句）只查引用与形状，端口有没有连、
    // wrapper 边界对不对、模板变量有没有来源全在这一层。此前它在意图链路上一次都不跑，于是
    // 意图侧全绿落库、坏在编辑器 / 启动，而模型从头到尾没见过这些错误、无法自愈。
    const graph = await validateChangesetWorkflowGraphs(
      { graphValidation: deps.graphValidation },
      {
        actor: input.actor,
        changeset: normalized.changeset,
        resolution: draftGraphResolution(dump.manifest, normalized.changeset),
        mode: 'draft',
      },
    )
    if (graph.unavailable) {
      // D7：拿不到判据就标记出来，模型这一轮已经 canonical 化的产出照常落草稿。
      report.graphValidationUnavailable = true
    } else {
      // RFC-401 §5 第 8 项：图校验的 error 不进 blocking 列表——保存 workflow 不做完整图校验，草稿可提交；它们照旧
      // 给模型（INTENT.md）与人（确认页），并触发一轮图修复。
      if (graph.errors.length > 0) report.graphErrors = [...graph.errors]
      if (graph.warnings.length > 0) report.graphWarnings = [...graph.warnings]
    }
    // RFC-358 §12（决策 D6）—— 改 agent 的输出端口会让引用它的**既有**工作流不再
    // 可启动，而平台只在删 agent 时有下游守卫、改没有。本 RFC 不拦（「先改 agent、
    // 再改工作流」是合法节奏），但把影响面摆到确认页上。
    try {
      const updatedAgents = normalized.changeset.ops.filter(
        (op) => op.resourceType === 'agent' && op.action === 'update',
      )
      if (updatedAgents.length > 0) {
        const byHandle = new Map(dump.manifest.map((entry) => [entry.handle, entry.resourceId]))
        const idToName = new Map<string, string>()
        for (const op of updatedAgents) {
          const id = op.action === 'update' ? byHandle.get(op.target) : undefined
          if (id !== undefined) idToName.set(id, op.payload.name)
        }
        const downstream = await deps.graphValidation.workflowsUsingAgents({
          actor: input.actor,
          agentIds: [...idToName.keys()],
        })
        const rows = [...downstream.entries()]
          .filter(([, workflows]) => workflows.length > 0)
          .map(([agentId, workflows]) => ({
            agentName: idToName.get(agentId) ?? agentId,
            workflows: workflows.map((each) => ({ id: each.id, name: each.name })),
          }))
        if (rows.length > 0) report.agentDownstreamWorkflows = rows
      }
    } catch (err) {
      // 纯知情信息，取不到就不显示——绝不因此把一轮判成失败。
      log.warn('intent-agent-downstream-scan-failed', {
        sessionId: input.sessionId,
        err: err instanceof Error ? err.message : String(err),
      })
    }
    return settle(
      'changeset',
      {
        summary,
        opCount: normalized.changeset.ops.length,
        blockingErrors: report.errors.length,
        // RFC-358 T6 —— 图修复轮的触发判据**只看图校验自己产出的条数**，不看
        // blockingErrors 总数。第一层的错误（未挂载的 update 目标、未知句柄、
        // tempRef 环……）要用户去做动作，模型再跑一轮也修不掉；拿总数当判据会
        // 白烧一轮，还会把 draft revision 序列整体后移、打乱依赖版本号的流程。
        graphErrors: graph.unavailable ? 0 : graph.errors.length,
        credentialFindings: report.credentialFindings.length,
        graphWarnings: report.graphWarnings?.length ?? 0,
        ...(report.graphValidationUnavailable === true ? { graphValidationUnavailable: true } : {}),
        mountRequests,
        ...(cs.jsonRepair === undefined ? {} : { jsonRepair: cs.jsonRepair }),
      },
      {
        runMeta,
        scratchRetained: result.scratchRetained,
        budgetDelta: { generateRounds: 1 },
        draft: {
          changesetJson: canonicalJson,
          canonicalJson,
          validationJson: JSON.stringify(report),
        },
      },
    )
  } catch (err) {
    await markSessionCapture('complete')
    log.error('intent-turn-crashed', {
      sessionId: input.sessionId,
      turnId,
      err: err instanceof Error ? err.message : String(err),
    })
    return settle('error', {
      code: 'intent-turn-crashed',
      detail: err instanceof Error ? err.message : String(err),
    })
  } finally {
    deps.turnActivity.unregister(input.sessionId, controller)
    admissionSignal?.removeEventListener('abort', abortOnAdmission)
    try {
      forgetRetainedContents?.()
    } catch (error) {
      try {
        log.warn('intent-retained-reference-forget-failed', {
          turnId,
          err: error instanceof Error ? error.message : String(error),
        })
      } catch {
        // Reference retirement diagnostics must not replace the turn outcome.
      }
    }
  }
}

/** Resolve the per-turn runtime + knobs from config.json (design §5). */
export async function resolveIntentTurnConfig(
  runtimeResolver: IntentTurnRuntimeResolver,
  cfg: {
    intentBuilderRuntime?: string
    intentBuilderLang?: string
    intentBuilderTurnTimeoutMs?: number
    intentBuilderStdoutCapBytes?: number
    intentBuilderMaxGenerateRounds?: number
    intentBuilderMaxQuestionRounds?: number
    intentBuilderExtraInstructions?: string
    intentBuilderScratchRetentionHours?: number
    defaultRuntime?: string
  },
): Promise<SelectedIntentTurnConfig> {
  const resolved = await runtimeResolver.resolve({
    runtimeName: cfg.intentBuilderRuntime ?? null,
    defaultRuntime: cfg.defaultRuntime ?? null,
  })
  return {
    runtime: resolved.runtime,
    effectiveDefaultRuntime: resolved.effectiveDefaultRuntime,
    lang: cfg.intentBuilderLang ?? null,
    timeoutMs: cfg.intentBuilderTurnTimeoutMs ?? 600_000,
    stdoutCapBytes: cfg.intentBuilderStdoutCapBytes ?? 8 * 1024 * 1024,
    maxGenerateRounds: cfg.intentBuilderMaxGenerateRounds ?? 50,
    maxQuestionRounds: cfg.intentBuilderMaxQuestionRounds ?? 5,
    extraInstructions: cfg.intentBuilderExtraInstructions ?? null,
    scratchRetentionHours: cfg.intentBuilderScratchRetentionHours ?? 24,
  }
}
