// RFC-293 — one dispatcher for HTTP-triggered turns and queued boot recovery.

import type { IntentSystemAgentRunFamily as SystemAgentRunFamily } from './ports/intentSystemAgent'
import type { Actor } from './ports/actor'
import type {
  IntentDumpAuxiliaryQueries,
  IntentTurnRuntimeResolver,
} from '@/modules/intent/application/ports/intentAuxiliaryQueries'
import type { IntentPersistence } from '@/modules/intent/application/ports/intentPersistence'
import type { IntentWorkflowGraphValidationPort } from '@/modules/intent/application/ports/intentWorkflowGraphValidation'
import type { IntentOwnerAdmissionPort } from '@/modules/intent/application/ports/intentOwnerAdmission'
import type { Config } from '@agent-workflow/shared'
import { createLogger } from '@/platform/logging/logger'
import type { ApplicationWork } from '@/platform/contracts/applicationWork'
import type { IntentSessionEventPublisher } from '../ports/intentSessionEvents'
import {
  resolveIntentTurnConfig,
  runIntentTurn,
  settleReservedIntentTurnStartFailure,
  type IntentTurnActivity,
} from './turnEngine'
import type { ReservedIntentTurn } from './session'
import { activateIntentWorkingSetChange } from './workingSet'
import { intentResourceVisibility, type IntentResourceCatalogBinding } from './resourceCatalog'

const log = createLogger('intentDispatcher')

export interface IntentDispatchDeps {
  persistence: IntentPersistence
  /** Boot recovery re-admits each session's owner through this port (RFC-472;
   *  identity-access implements it, bootstrap wires it). */
  ownerAdmission: IntentOwnerAdmissionPort
  appHome: string
  configSnapshot: Config
  runtimeResolver: IntentTurnRuntimeResolver
  dumpAuxiliary: IntentDumpAuxiliaryQueries
  /** RFC-358 —— 工作流图校验端口（resource-catalog public 合同）。 */
  graphValidation: IntentWorkflowGraphValidationPort
  /** Bootstrap-selected Resource Catalog query/context for this exact actor. */
  resourceCatalogFor(actor: Actor): IntentResourceCatalogBinding
  readonly systemAgents: SystemAgentRunFamily
  /** RFC-355 T4b：会话动静的播报面由 bootstrap 注入，intent 不认识传输层。 */
  readonly events: IntentSessionEventPublisher
  /** RFC-699: the application's turn activity, shared by the HTTP and the queued-recovery families. */
  readonly turnActivity: IntentTurnActivity
  /**
   * RFC-713: the application's work admission. Every turn runs as its abortable work (kind `intent-turn`): a provider
   * switch's freeze aborts it and waits for it to settle; a closed admission refuses new turns.
   */
  readonly work: ApplicationWork
  /**
   * RFC-713: a queued working-set change whose successor turn the closed admission refused stays queued; this hands
   * its session to the serving application's queued resumption (absent: it waits for that handle's next start).
   */
  readonly deferQueued?: (sessionId: string) => void
}

/** RFC-713: the admission's kind for one Intent turn (HTTP launches, chained successors, queued resumption). */
export const INTENT_TURN_WORK_KIND = 'intent-turn'

const REFUSED_TURN_DETAIL =
  'the application is not admitting work: a database provider switch (or shutdown) is in progress'

/**
 * RFC-713: launch a reserved turn as the application's abortable work. Resolves once the admission has answered: at
 * once when it admitted the turn (which then runs detached), or — refused — after the reservation was settled in this
 * same call with the admission's code (`intent-run-provider-switch`; `intent-run-daemon-restart` on a shutdown), so a
 * request that reserved the turn answers with nothing left in flight.
 */
export async function launchReservedIntentTurn(
  deps: IntentDispatchDeps,
  sessionId: string,
  actor: Actor,
  reservation: ReservedIntentTurn,
): Promise<boolean> {
  const launched = deps.work.launch(
    INTENT_TURN_WORK_KIND,
    (signal) => dispatchIntentTurn(deps, sessionId, actor, reservation, signal),
    { abortOnClose: true },
  )
  if (launched.admitted) {
    // `dispatchIntentTurn` never rejects; the handler only keeps a broken promise from going unhandled.
    void launched.settled.catch(() => undefined)
    return true
  }
  const settled = await settleReservedIntentTurnStartFailure(deps.turnActivity, deps.persistence, {
    sessionId,
    actor,
    reservation,
    detail: REFUSED_TURN_DETAIL,
    code:
      launched.reason === 'daemon-shutdown'
        ? 'intent-run-daemon-restart'
        : 'intent-run-provider-switch',
  })
  log.warn('intent-turn-refused', { sessionId, turnId: reservation.turnId, settled })
  if (settled) {
    deps.events.publish({
      type: 'intent.turn.finished',
      sessionId,
      turnId: reservation.turnId,
      ownerUserId: actor.user.id,
    })
  }
  // The settled reservation held the session's in-flight slot: a working-set change queued behind it (a graph repair's
  // reservation keeps the slot across the turn that minted it) could not activate, and nothing else will hand it on —
  // pass the session to the queued resumption, as a refused successor is (it waits for the admission to reopen).
  deps.deferQueued?.(sessionId)
  return false
}

/**
 * RFC-713: activate the session's next queued working-set change and run it — inside admitted work, so a closed
 * admission leaves the change queued (nothing reserved that nobody runs) and hands the session to `deferQueued`.
 * Resolves once the activation is known: `resumed` (a successor turn now runs detached), `idle` (nothing queued, or
 * the session busy) or `deferred` (refused); an activation failure rejects, as the inline activation did.
 */
export async function launchQueuedIntentWorkingSet(
  deps: IntentDispatchDeps,
  sessionId: string,
  actor: Actor,
  /** False for the queued resumption itself, which retries what it deferred. */
  deferOnRefusal = true,
): Promise<'resumed' | 'idle' | 'deferred'> {
  const activated = Promise.withResolvers<boolean>()
  const launched = deps.work.launch(
    INTENT_TURN_WORK_KIND,
    async (signal) => {
      let next: Awaited<ReturnType<typeof activateIntentWorkingSetChange>>
      try {
        next = await activateIntentWorkingSetChange(
          deps.persistence,
          intentResourceVisibility(deps.resourceCatalogFor(actor)),
          actor,
          sessionId,
          deps.configSnapshot.intentBuilderMaxGenerateRounds ?? 50,
        )
      } catch (error) {
        activated.reject(error)
        return
      }
      activated.resolve(next.reservation !== null)
      if (next.reservation === null) return
      emitSessionUpdated(deps.events, sessionId, actor.user.id)
      await dispatchIntentTurn(deps, sessionId, actor, next.reservation, signal)
    },
    { abortOnClose: true },
  )
  if (!launched.admitted) {
    if (deferOnRefusal) deps.deferQueued?.(sessionId)
    return 'deferred'
  }
  // `dispatchIntentTurn` never rejects; the handler only keeps a broken promise from going unhandled.
  void launched.settled.catch(() => undefined)
  return (await activated.promise) ? 'resumed' : 'idle'
}

function emitSessionUpdated(
  events: IntentSessionEventPublisher,
  sessionId: string,
  ownerUserId: string,
): void {
  events.publish({ type: 'intent.session.updated', sessionId, ownerUserId })
}

/** Launch a previously persisted reservation. Completion always checks for a
 * queued working-context successor, so response loss and browser closure do
 * not affect handoff. */
export async function dispatchIntentTurn(
  deps: IntentDispatchDeps,
  sessionId: string,
  actor: Actor,
  reservation: ReservedIntentTurn,
  /** RFC-713: the admission's signal of the work this turn runs as (see `launchReservedIntentTurn`). */
  signal?: AbortSignal,
): Promise<void> {
  // RFC-359 —— 这个函数的**全部** 13 个调用点都是 fire-and-forget（应答先回、回合在后台跑），
  // 所以它必须自己保证**永不 reject**。
  //
  // 下面那层 try/catch/finally 是原有的，但**它的 catch 与 finally 里也在写库**
  // （`settleReservedIntentTurnStartFailure` / `activateIntentWorkingSetChange`）：连接池一关，
  // 处理块自己就抛，异常于是**越过**它逃出来，`void` 掉之后就是一条进程级 unhandled rejection。
  //
  // PostgreSQL 上这条路径真实可达——回合在后台跑、进程（或测试作用域）收尾时把池关掉，
  // 在飞的查询拿到 `ERR_POSTGRES_CONNECTION_CLOSED`（2026-09-12 CI 实撞 ubuntu shard 6/8）。
  // 那种红**看起来像绿的**：bun 印 `# Unhandled error between tests`，计数行照样
  // `N pass / 0 fail`，只把退出码变成 1。SQLite 是同步单写者，没有「池关了但活还在跑」这个窗口。
  //
  // 兜住并记一条 warn 就够：该回合要么已被下面的 catch 结算过，要么本进程正在收尾、
  // 下次启动由恢复路径重新认领。
  try {
    const EXECUTION_BROADCAST_THROTTLE_MS = 500
    let lastExecutionBroadcastAt = 0
    let pendingExecution: { sessionId: string; turnId: string; eventSeq: number } | undefined
    let executionTimer: ReturnType<typeof setTimeout> | undefined
    const flushExecution = (): void => {
      if (pendingExecution === undefined) return
      const event = pendingExecution
      pendingExecution = undefined
      lastExecutionBroadcastAt = Date.now()
      deps.events.publish({
        type: 'intent.turn.execution.updated',
        sessionId: event.sessionId,
        turnId: event.turnId,
        eventSeq: event.eventSeq,
        ownerUserId: actor.user.id,
      })
    }
    const queueExecution = (event: {
      sessionId: string
      turnId: string
      eventSeq: number
    }): void => {
      if (pendingExecution === undefined || event.eventSeq >= pendingExecution.eventSeq) {
        pendingExecution = event
      }
      const remaining = EXECUTION_BROADCAST_THROTTLE_MS - (Date.now() - lastExecutionBroadcastAt)
      if (remaining <= 0) {
        if (executionTimer !== undefined) clearTimeout(executionTimer)
        executionTimer = undefined
        flushExecution()
        return
      }
      if (executionTimer !== undefined) return
      executionTimer = setTimeout(() => {
        executionTimer = undefined
        flushExecution()
      }, remaining)
      executionTimer.unref?.()
    }

    let outcome: Awaited<ReturnType<typeof runIntentTurn>> | undefined
    try {
      const config = await resolveIntentTurnConfig(deps.runtimeResolver, deps.configSnapshot)
      outcome = await runIntentTurn(
        {
          persistence: deps.persistence,
          appHome: deps.appHome,
          config,
          turnActivity: deps.turnActivity,
          resourceCatalog: deps.resourceCatalogFor(actor),
          dumpAuxiliary: deps.dumpAuxiliary,
          graphValidation: deps.graphValidation,
          onSessionEvent: (event) => {
            if (
              event.type === 'intent.turn.execution.updated' &&
              event.turnId !== undefined &&
              event.eventSeq !== undefined
            ) {
              queueExecution({
                sessionId: event.sessionId,
                turnId: event.turnId,
                eventSeq: event.eventSeq,
              })
              return
            }
            if (event.type === 'intent.turn.started' || event.type === 'intent.turn.finished') {
              if (event.type === 'intent.turn.finished') flushExecution()
              deps.events.publish({
                type: event.type,
                sessionId: event.sessionId,
                turnId: event.turnId ?? '',
                ownerUserId: actor.user.id,
              })
            }
          },
          systemAgents: deps.systemAgents,
        },
        { sessionId, actor, reservation, ...(signal === undefined ? {} : { signal }) },
      )
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      const settled = await settleReservedIntentTurnStartFailure(
        deps.turnActivity,
        deps.persistence,
        {
          sessionId,
          actor,
          reservation,
          detail,
        },
      )
      log.warn('intent-turn-fire-failed', { sessionId, err: detail, settled })
      if (settled) {
        deps.events.publish({
          type: 'intent.turn.finished',
          sessionId,
          turnId: reservation.turnId,
          ownerUserId: actor.user.id,
        })
      }
    } finally {
      if (executionTimer !== undefined) clearTimeout(executionTimer)
      flushExecution()
      if (outcome?.graphRepair !== undefined) {
        // RFC-358 T6（决策 D2）—— 图校验红了，自动再开一轮让模型自己修。
        //
        // 预约已经在 settle 的**同一个事务**里铸好（没有 in-flight 空窗），这里只负责
        // 把它跑起来。「只修一轮」的判据也在那个事务里：修复轮自己的 turn 行带标记，
        // 它再红一次就不会有第三轮。预约占着 in-flight，排队的 working-set 变更此刻也激活不了
        // （激活要求 in-flight 为空），它在修复轮结束时照常接上。
        //
        // RFC-713：修复轮是一份新的准入工作；准入关着（切换冻结中）就在这里以同一个码结算预约。
        log.info('intent-graph-repair-turn', {
          sessionId,
          afterTurnId: outcome.turnId,
          blockingErrors: outcome.blockingErrors ?? 0,
        })
        emitSessionUpdated(deps.events, sessionId, actor.user.id)
        await launchReservedIntentTurn(deps, sessionId, actor, outcome.graphRepair)
      } else {
        // 用户提交的 working-set 变更——那是人的新输入。RFC-713：在准入的工作里激活并运行；准入关着时变更
        // 留在 queued，交给提供服务的应用的排队续跑。
        await launchQueuedIntentWorkingSet(deps, sessionId, actor)
      }
    }
  } catch (escaped) {
    log.warn('intent-turn-dispatch-escaped', {
      sessionId,
      turnId: reservation.turnId,
      err: escaped instanceof Error ? escaped.message : String(escaped),
    })
  }
}

/** Claim queued rows left by a dead process or a lost completion wake-up. */
export async function listQueuedIntentWorkingSetSessionIds(
  persistence: IntentPersistence,
): Promise<readonly string[]> {
  return await persistence.listQueuedWorkingSetSessionIds()
}

export async function resumeQueuedIntentWorkingSets(
  deps: IntentDispatchDeps,
  sessionIds?: readonly string[],
): Promise<IntentQueuedResumptionResult> {
  const queuedIds = sessionIds ?? (await listQueuedIntentWorkingSetSessionIds(deps.persistence))
  const queued = queuedIds.map((sessionId) => ({ sessionId }))
  let resumed = 0
  const deferred: string[] = []
  // RFC-713: resumption hands each session to admitted work (`launchQueuedIntentWorkingSet`); the ones the closed
  // admission refused come back as `deferred`, for the resumption to retry (not to `deferQueued`; the turns it starts
  // keep the hook for their own successors).
  for (const { sessionId } of queued) {
    const session = await deps.persistence.findSession(sessionId)
    if (session === null) continue
    // The owner has to be re-admitted, not hand-projected: `resourceCatalogFor`
    // resolves the actor back to its registered authority (RFC-345), and a
    // projection the registry never minted throws `foreign-legacy-actor-projection`
    // — which is exactly how every queued successor silently died after a crash.
    const actor = await deps.ownerAdmission.admitOwner(session.ownerUserId)
    if (actor === null) continue
    const outcome = await launchQueuedIntentWorkingSet(deps, sessionId, actor, false)
    if (outcome === 'resumed') resumed += 1
    else if (outcome === 'deferred') deferred.push(sessionId)
  }
  return { resumed, deferred }
}

/** RFC-713: sessions handed to admitted work, and the ones a closed admission deferred. */
export interface IntentQueuedResumptionResult {
  readonly resumed: number
  readonly deferred: readonly string[]
}
