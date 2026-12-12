import { readDaemonGraphSource } from './helpers/daemonGraphSource'
import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { readTaskServiceSuccessors } from './helpers/taskServiceSuccessors'

function source(path: string): string {
  return path === 'bootstrap/daemonStart.ts'
    ? readDaemonGraphSource()
    : readFileSync(resolve(import.meta.dir, '..', 'src', path), 'utf8')
}

describe('RFC-341 collaboration owner source locks', () => {
  test('review, clarify and question request surfaces own neither broadcaster nor continuation drive', () => {
    for (const path of [
      // RFC-579: the three routes moved into collaboration's inbound layer.
      'modules/collaboration/inbound/http/reviewRoutes.ts',
      'modules/collaboration/inbound/http/clarifyRoutes.ts',
      'modules/collaboration/inbound/http/taskQuestionRoutes.ts',
      'modules/collaboration/infrastructure/reviewDecisionCommand.ts',
      'modules/collaboration/infrastructure/clarifyDecisionCommand.ts',
      'modules/collaboration/infrastructure/questionDispatchCommand.ts',
    ]) {
      const value = source(path)
      expect(value).not.toContain('@/platform/websocket/broadcaster')
      expect(value).not.toContain('wakeHumanGateContinuation')
      expect(value).not.toContain('composeHumanGateContinuationDriver')
    }
  })

  test('compiled restart barriers stop after commit and before every immediate event wake', () => {
    const cases = [
      {
        // RFC-685: the review decision use case is application's; it publishes through its after-commit port.
        path: 'modules/collaboration/application/review/reviewDecision.ts',
        publish: 'dependencies.publishAfterCommit(committed.eventRefs)',
      },
      {
        // RFC-683: the clarify decision use case is application's; it publishes through its after-commit port.
        path: 'modules/collaboration/application/clarify/autoDispatch.ts',
        publish: 'dependencies.publishAfterCommit(prepared.capture.eventRefs)',
      },
      {
        // RFC-689: the question dispatch use case is application's; it publishes through its after-commit port.
        path: 'modules/collaboration/application/questions/questionDispatch.ts',
        publish: 'dependencies.publishAfterCommit(committedEventRefs)',
      },
    ] as const
    for (const entry of cases) {
      const value = source(entry.path)
      const publishAt = value.indexOf(entry.publish)
      const barrierAt = value.lastIndexOf('waitAtHumanGateDecisionCommitBarrier', publishAt)
      expect(barrierAt, entry.path).toBeGreaterThan(-1)
      expect(publishAt, entry.path).toBeGreaterThan(barrierAt)
    }
    for (const path of [
      'modules/collaboration/infrastructure/reviewDecisionCommand.ts',
      'modules/collaboration/infrastructure/clarifyDecisionCommand.ts',
      'modules/collaboration/infrastructure/questionDispatchCommand.ts',
    ]) {
      expect(source(path)).not.toContain('waitAtHumanGateDecisionCommitBarrier')
    }
  })

  test('clarify commit barrier precedes nested dispatch and replay never enters the seam', () => {
    // RFC-683: the automatic dispatch and the seal's transaction body moved into collaboration's application.
    const autoDispatch = source('modules/collaboration/application/clarify/autoDispatch.ts')
    const seal = source('modules/collaboration/application/clarify/sealRound.ts')
    const wrapperAt = autoDispatch.indexOf(
      'export async function autoDispatchClarifyRoundWithDecision',
    )
    const replayAt = autoDispatch.indexOf('if (replay !== null)', wrapperAt)
    const replayReturnAt = autoDispatch.indexOf('return {', replayAt)
    const barrierBindingAt = autoDispatch.indexOf('afterSealCommit: async () =>', replayReturnAt)
    const barrierWaitAt = autoDispatch.indexOf(
      'waitAtHumanGateDecisionCommitBarrier',
      barrierBindingAt,
    )
    const wrapperFinallyAt = autoDispatch.indexOf('} finally {', barrierWaitAt)
    const roundAt = autoDispatch.indexOf(
      'export async function autoDispatchClarifyRound(',
      wrapperFinallyAt,
    )
    const sealCallAt = autoDispatch.indexOf(
      'const sealResult = await sealRoundQuestions(dependencies.seal, {',
    )
    const forwardedBarrierAt = autoDispatch.indexOf('afterCommit: args.afterSealCommit', sealCallAt)
    const distillAt = autoDispatch.indexOf(
      'await dependencies.memoryDistillEnqueuer',
      forwardedBarrierAt,
    )
    const askerReadAt = autoDispatch.indexOf('const askerRows =', roundAt)
    const nestedDispatchAt = autoDispatch.indexOf('dispatchTaskQuestions(', askerReadAt)
    const txAt = seal.indexOf('const committed = await store.transaction(async (session) => {')
    const postCommitAt = seal.indexOf('await args.afterCommit?.()', txAt)
    // RFC-359：事务体本身是 async（两个引擎一份实现），「提交后第一件事是 afterCommit」的锁改量
    // 事务回调收尾（`    })`）到 afterCommit 之间不得再有 await/yield。
    const txCloseAt = seal.lastIndexOf('\n    })\n', postCommitAt)
    const returnAt = seal.indexOf('return committed', postCommitAt)
    const firstPostCommitAwait = seal.slice(txCloseAt, postCommitAt).match(/\b(?:await|yield)\b/)

    expect(sealCallAt).toBeGreaterThan(-1)
    expect(wrapperAt).toBeGreaterThan(-1)
    expect(replayReturnAt).toBeGreaterThan(replayAt)
    expect(barrierBindingAt).toBeGreaterThan(replayReturnAt)
    expect(barrierWaitAt).toBeGreaterThan(barrierBindingAt)
    expect(wrapperFinallyAt).toBeGreaterThan(barrierWaitAt)
    expect(autoDispatch.slice(wrapperFinallyAt, roundAt)).not.toContain(
      'waitAtHumanGateDecisionCommitBarrier',
    )
    expect(forwardedBarrierAt).toBeGreaterThan(sealCallAt)
    expect(distillAt).toBeGreaterThan(forwardedBarrierAt)
    expect(askerReadAt).toBeGreaterThan(roundAt)
    expect(nestedDispatchAt).toBeGreaterThan(askerReadAt)
    expect(autoDispatch).not.toContain('await args.afterSealCommit?.()')
    expect(postCommitAt).toBeGreaterThan(txAt)
    expect(txCloseAt).toBeGreaterThan(txAt)
    expect(firstPostCommitAwait).toBeNull()
    expect(returnAt).toBeGreaterThan(postCommitAt)
  })

  test('fresh, replay and claimed pre-drive share durable clarify convergence', () => {
    // RFC-683: the use cases are application's; the convergence port builds their dependencies on its handle.
    const autoDispatch = source('modules/collaboration/application/clarify/autoDispatch.ts')
    const preDrive = source(
      'modules/task-execution/application/drive/humanGateContinuationEffects.ts',
    )
    const convergence = source(
      'modules/collaboration/infrastructure/clarifyContinuationConvergence.ts',
    )
    const preDrivePersistence = source(
      'modules/task-execution/infrastructure/gateContinuationPreDrivePersistence.ts',
    )
    const seal = source('modules/collaboration/application/clarify/sealRound.ts')
    const sealStore = source('modules/collaboration/infrastructure/clarify/sealStore.ts')
    const replayAt = autoDispatch.indexOf('if (replay !== null)')
    const freshAt = autoDispatch.indexOf('committedOperationId: prepared.operationId')
    const finishAt = autoDispatch.indexOf(
      'export async function finishCommittedClarifyAutoDispatch',
    )

    expect(finishAt).toBeGreaterThan(-1)
    expect(
      autoDispatch.indexOf('await finishCommittedClarifyAutoDispatch(dependencies, {', replayAt),
    ).toBeGreaterThan(replayAt)
    expect(freshAt).toBeGreaterThan(replayAt)
    expect(
      autoDispatch.indexOf('await finishCommittedClarifyAutoDispatch(dependencies, {', freshAt),
    ).toBeGreaterThan(freshAt)
    expect(autoDispatch).not.toContain('dispatch: EMPTY_DISPATCH,')
    expect(preDrive).toContain('await input.clarifyConvergence.finish({')
    expect(convergence).toContain('await finishCommittedClarifyAutoDispatch(')
    expect(convergence).toContain('createClarifyAutoDispatchDependencies({')
    expect(preDrivePersistence).toContain("state: 'pending'")
    expect(preDrivePersistence).toContain(
      'eq(taskExecutionIntents.claimedEpoch, input.token.epoch)',
    )
    const answers = source('modules/collaboration/domain/clarifyAnswers.ts')
    const writer = source('modules/collaboration/infrastructure/clarifyAnswerWrite.ts')
    expect(answers).toContain('freezeAnswerAttributions({')
    expect(writer).toContain('projectClarifyAnswers(transition.state)')
    // RFC-395 keeps attribution freeze in the same seal transaction, now as
    // independent rows. Answer/draft revisions retain the lost-update guard.
    expect(writer).toContain('tx.insert(clarifyAnswerAttributions)')
    expect(writer).toContain('eq(clarifyAnswers.revision, previous.revision)')
    expect(writer).toContain('eq(clarifyAnswerDrafts.revision, draft.revision)')
    expect(writer).not.toContain('answerAttributionsJson:')
    expect(seal).toContain('await session.writeSeal(round.id, transition)')
    expect(sealStore).toContain(
      'return createClarifyAnswerWritePort(db).seal(tx, roundId, transition)',
    )
    // RFC-482: the stop-directive write builds task-execution's directive persistence from the
    // same transaction handle through the composition-time bindings; still before afterCommit.
    // RFC-683: the write is the seal session's `setDirective` member (built on the seal transaction).
    const directiveWrite = 'await session.setDirective('
    expect(sealStore).toContain('.createTaskClarifyDirectivePersistence(tx)')
    expect(seal.indexOf('await session.writeSeal(')).toBeLessThan(
      seal.indexOf('await args.afterCommit?.()'),
    )
    expect(seal.indexOf(directiveWrite)).toBeGreaterThan(-1)
    expect(seal.indexOf(directiveWrite)).toBeLessThan(seal.indexOf('await args.afterCommit?.()'))
  })

  test('covered collaboration writers have no legacy direct broadcaster', () => {
    for (const path of [
      // RFC-687: the review dispatch moved into application; its store and entry stay here (`review.ts` is deleted).
      'modules/collaboration/application/review/reviewDispatch.ts',
      'modules/collaboration/infrastructure/review/reviewDispatchStore.ts',
      'modules/collaboration/infrastructure/review/reviewDispatchEntry.ts',
      // RFC-684: the round open, the readiness, the short circuit and the workgroup clarify use cases left
      // `clarify/service.ts` / `collaborationWorkgroupClarify.ts` for application.
      'modules/collaboration/application/clarify/openRound.ts',
      'modules/collaboration/application/clarify/designerReadiness.ts',
      'modules/collaboration/application/clarify/crossClarifyShortCircuit.ts',
      'modules/collaboration/application/clarify/workgroupClarify.ts',
      // RFC-683: the seal and the automatic dispatch moved into application, their adapters stay here.
      'modules/collaboration/application/clarify/sealRound.ts',
      'modules/collaboration/infrastructure/clarify/sealStore.ts',
      'modules/collaboration/application/clarify/autoDispatch.ts',
      'modules/collaboration/infrastructure/clarify/autoDispatchStore.ts',
      // RFC-693: the quick decision's replay and preparation left `clarifyDecision.ts` for application; its reads and
      // session stay here.
      'modules/collaboration/application/clarify/clarifyDecision.ts',
      'modules/collaboration/infrastructure/clarify/clarifyDecisionStore.ts',
      // RFC-689: the question dispatch moved into application; its adapters and entries stay here.
      'modules/collaboration/application/questions/questionDispatch.ts',
      'modules/collaboration/infrastructure/questions/questionDispatchStore.ts',
      'modules/collaboration/infrastructure/questions/questionDispatchEntry.ts',
      'modules/collaboration/infrastructure/questions/questionBorrowEntry.ts',
    ]) {
      const value = source(path)
      expect(value).not.toContain("from '@/platform/websocket/broadcaster'")
      expect(value).not.toContain('taskBroadcaster.broadcast')
    }
  })

  test('daemon composes one continuous owner and maintenance no longer schedules boot recovery', () => {
    const start = source('bootstrap/daemonStart.ts')
    const catalog = source('platform/background/maintenanceCatalog.ts')
    const service = source('platform/background/maintenanceService.ts')
    expect(start).toContain('createHumanGateContinuationWorkerDefinition')
    expect(start).toContain('drive: runtime.driveHumanGateContinuation')
    expect(start).not.toContain('wakeHumanGateContinuation')
    expect(start).not.toContain('onHumanGateContinuations')
    expect(catalog).not.toContain("key: 'humanGateRecovery'")
    expect(service).not.toContain('onHumanGateContinuations')
  })

  test('idle committed-event reconciliation stays read-only while nudge and periodic convergence remain wired', () => {
    // RFC-359 W7：出站存储合一后，这段形状住在唯一那份实现里（旧址 `sqliteStore.ts` 只剩
    // append 半区）。判据不变——预检必须在开事务**之前**，否则空队列的每秒对账都要占写者。
    const store = source('platform/events/committed/deliveryPersistence.ts')
    const worker = source('platform/events/committed/workerDefinitions.ts')
    const pump = source('platform/events/committed/afterCommitEventPump.ts')
    const claimAt = store.indexOf('async claimNext(input) {')
    const preflightAt = store.indexOf('if (!(await hasDueDelivery(db, at))) return null', claimAt)
    const transactionAt = store.indexOf('return await session.transaction(async (tx) => {', claimAt)

    expect(claimAt).toBeGreaterThan(-1)
    expect(preflightAt).toBeGreaterThan(claimAt)
    expect(transactionAt).toBeGreaterThan(preflightAt)
    expect(worker).toContain('const reconcileMs = input.reconcileMs ?? 1_000')
    expect(worker).toContain('await latch.wait(reconcileMs, context.signal)')
    expect(worker).toContain('nudge: () => latch.wake()')
    expect(pump).toContain('input.nudgeDispatcher()')
  })

  test('continuation drive composition does not create a task service initialization cycle', () => {
    // RFC-478: services/task.ts is gone; the files that inherited its content stand in for it.
    const taskService = readTaskServiceSuccessors()
    const taskExecutionComposition = source('modules/task-execution/composition/humanGate.ts')
    expect(taskService).not.toContain('export function composeHumanGateContinuationDriver')
    expect(source('bootstrap/daemonModules/taskExecution.ts')).toContain(
      'const gateContinuation = createGateContinuationDriver({',
    )
    expect(taskExecutionComposition).not.toContain("from '@/services/task'")
    expect(taskExecutionComposition).not.toContain('wakeHumanGateContinuation')
  })

  test('task lifecycle legacy outbox publisher and duplicate WS publisher remain extinct', () => {
    expect(
      existsSync(
        resolve(
          import.meta.dir,
          '../src/modules/task-execution/infrastructure/sqliteTaskLifecycleEventPublisher.ts',
        ),
      ),
    ).toBe(false)
    expect(
      existsSync(
        resolve(
          import.meta.dir,
          '../src/modules/task-execution/infrastructure/webSocketTaskStatusPublisher.ts',
        ),
      ),
    ).toBe(false)
    expect(source('bootstrap/daemonStart.ts')).not.toContain('registerTerminalTaskHook')
  })
})
