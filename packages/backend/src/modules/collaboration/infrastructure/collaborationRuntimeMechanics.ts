import type { TaskExecutionParticipantBindings } from './taskExecutionParticipantBindings'
import type { CollaborationTaskRolePolicy } from '../application/ports/collaborationTaskRolePolicy'
import type { HistoryRestrictionPort } from '@/platform/contracts/historyRestriction'
import type { ContentStore } from '@/platform/content/contentStore'
import type { HumanGateTaskLockPort, ReviewUpstreamAgentPort } from '../composition/required-ports'
import type { ReviewArtifactSelection } from '../application/ports/reviewArtifactSelection'
import type { PortArtifactReader } from '@/modules/task-execution/public/queries'
// RFC-359 W7 —— collaboration 的运行期机制（`CollaborationRuntimeMechanics`）：
// **一份实现，两个 provider 共用**。
//
// 合一前这一对是本文件（81 行纯转发，逐方法打到 `legacySqlite*` 的实现上）与
// `postgresqlCollaborationRuntimeMechanics.ts`（1747 行把同一批语义用原生 drizzle 重写了一遍）。
// 9 个方法一一对应、**没有能力缺口**；正典是被转发的那批实现——它们的写事务已经跑在
// `databaseSessionFor` / `withTaskExecutionWrite` 上（RFC-359 W1-T2a/b/c 合一决定 / 派发 /
// 快速澄清三条命令链路时就是这么做的），本刀补上剩下的三处 bun:sqlite 独有面：
//   · `collaborationWorkgroupClarify.ts` 的 `dbTxSync` + 同步 `setNodeRunStatusTx`；
//   · `clarify/service.ts` 的两处同步 `.get()` 与短路 stop 的同步 `withOwnedTaskTx`；
//   （RFC-684：这两个文件的用例已进 `application/clarify/`，语句在 `clarify/roundStore.ts`。）
//   · `review.ts` 里那一处 defensive park 的同步 `transitionNodeRunStatus`（RFC-687：派发进
//     `application/review/reviewDispatch.ts`，语句在 `review/reviewDispatchStore.ts`，`review.ts` 删除）。
//
// 合一顺带抹平的实测差异（2026-09-07 双引擎对拍）：PG 那份把 cross-clarify 短路的诊断标签写成
// `'cross-clarify-stop'`，SQLite 侧是 `'cross-clarify-persistent-stop'`；统一取后者。
//
// 保留惰性 import：评审（RFC-686 起重跑提示上下文经 `review/reviewPromptContextEntry.ts`，RFC-687 起派发经
// `review/reviewDispatchEntry.ts`，`review.ts` 删除）与澄清队列（`clarify/queue.ts`）仍在原运行期调用点才载入。
// RFC-684 订正：澄清开轮与交叉澄清短路这两处在 HEAD 取的 `clarify/service.ts`、问题派发那一处取的
// `taskQuestionDispatch.ts` 并不靠它推迟载入——它们经 `composition.ts` → `clarifyContinuationConvergence.ts` →
// `clarify/autoDispatchStore.ts` → `taskQuestionDispatch.ts`（RFC-689 起链尾是 `application/questions/questionDispatch.ts`，
// 旧文件删除）早在启动的静态闭包里；RFC-294 S15 各批只沿用每个调用点
// 的 import 方式。RFC-684 起这两处各延迟一个 import（application 的用例，之后只经这里载入）；端口工厂取下面对
// `clarify/roundStore.ts` 的静态 import（工作组两个用例本来就静态取用它）。RFC-689：借壳的用例在 application
// （`application/questions/questionDispatch.ts`），这一处仍只延迟一个 import——静态绑定用例与读端口工厂的入口
// `questions/questionBorrowEntry.ts`（用例与工厂早在启动的静态闭包里，只有入口在第一次借壳解析时载入）。

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { RealtimeTopicFamily } from '@/platform/websocket/broadcaster'
import type { TaskWsMessage } from '@agent-workflow/shared'
import type { CollaborationRuntimeMechanics } from '@/modules/task-execution/public/types'
import { callOffGates } from '../application/callOffGates'
import {
  dismissOpenClarifyParksForAutonomous,
  isTaskClarifySuppressed,
} from '../application/clarify/workgroupClarify'
import {
  createClarifyRoundOpenDependencies,
  createClarifyRoundReads,
  createCrossClarifyShortCircuitDependencies,
  createWorkgroupClarifyDependencies,
} from './clarify/roundStore'
import { createGateCallOffDependencies } from './gateCallOff'

export function createCollaborationRuntimeMechanics(
  db: PersistenceDb,
  dependencies: Readonly<{
    taskExecutionParticipants: TaskExecutionParticipantBindings
    historyRestrictions: HistoryRestrictionPort
    content: ContentStore
    taskRolePolicy: CollaborationTaskRolePolicy
    taskLock: HumanGateTaskLockPort
    upstreamAgents: ReviewUpstreamAgentPort
    /** RFC-526: the deployment's port artifact reader per app home (required; the daemon always gives it). */
    portArtifactReaderFor: (appHome: string) => PortArtifactReader
    reviewArtifacts?: ReviewArtifactSelection
    /** RFC-669: the application's task topic — the autonomous dismissal publishes its frames on it. */
    realtime: RealtimeTopicFamily<TaskWsMessage>
  }>,
): CollaborationRuntimeMechanics {
  return Object.freeze({
    async dispatchReviewNode(input) {
      // RFC-687: the dispatch is application's use case; the one entry loaded here binds it to the store's dependency
      // factory statically (one deferred import, as HEAD's `import('./review')`; RFC-685 implementation gate N1).
      const { dispatchReviewNodeCommand } = await import('./review/reviewDispatchEntry')
      return dispatchReviewNodeCommand(
        {
          taskExecutionParticipants: dependencies.taskExecutionParticipants,
          db,
          upstreamAgents: dependencies.upstreamAgents,
          taskRolePolicy: dependencies.taskRolePolicy,
          taskLock: dependencies.taskLock,
          historyRestrictions: dependencies.historyRestrictions,
          content: dependencies.content,
          appHome: input.appHome,
          reviewArtifacts: dependencies.reviewArtifacts,
          portArtifactReader: dependencies.portArtifactReaderFor(input.appHome),
        },
        input,
      )
    },
    async inspectCrossClarify(input) {
      const { dispatchCrossClarifyNode } =
        await import('../application/clarify/crossClarifyShortCircuit')
      return dispatchCrossClarifyNode(
        createCrossClarifyShortCircuitDependencies({
          db,
          taskExecutionParticipants: dependencies.taskExecutionParticipants,
        }),
        input,
      )
    },
    async openAgentClarify(input) {
      const { createClarifyRound } = await import('../application/clarify/openRound')
      const open = createClarifyRoundOpenDependencies({
        db,
        taskExecutionParticipants: dependencies.taskExecutionParticipants,
        taskRolePolicy: dependencies.taskRolePolicy,
        taskLock: dependencies.taskLock,
        historyRestrictions: dependencies.historyRestrictions,
        content: dependencies.content,
      })
      const common = {
        taskId: input.taskId,
        askingNodeId: input.askingNodeId,
        askingNodeRunId: input.askingNodeRunId,
        containerRunId: input.frame?.containerRunId ?? null,
        intermediaryNodeId: input.intermediaryNodeId,
        questions: [...input.questions],
        ...(input.executionContext === undefined
          ? {}
          : { executionContext: input.executionContext }),
        ...(input.truncationWarnings === undefined
          ? {}
          : { truncationWarnings: [...input.truncationWarnings] }),
      }
      const result =
        input.kind === 'self'
          ? await createClarifyRound(open, {
              ...common,
              kind: 'self',
              askingShardKey: input.askingShardKey,
              iteration: input.iteration,
              // RFC-354: the park row's round inside its frame.
              ...(input.frame === undefined ? {} : { frameIteration: input.frame.iteration }),
              ...(input.parentNodeRunId === undefined
                ? {}
                : { parentNodeRunId: input.parentNodeRunId }),
            })
          : await createClarifyRound(open, {
              ...common,
              kind: 'cross',
              targetConsumerNodeId: input.targetConsumerNodeId,
              loopIter: input.loopIter,
            })
      return { intermediaryNodeRunId: result.intermediaryNodeRunId }
    },
    async resolveBorrowForNode(input) {
      const { resolveQuestionBorrowForNode } = await import('./questions/questionBorrowEntry')
      return resolveQuestionBorrowForNode(
        { db, taskExecutionParticipants: dependencies.taskExecutionParticipants },
        input.taskId,
        input.nodeId,
        input.iteration,
        input.definition,
      )
    },
    async buildReviewPromptContext(input) {
      // RFC-686: the prompt context is application's use case; the one entry loaded here binds it to the read factory
      // statically (one deferred import, as HEAD's `import('./review')`; RFC-685 implementation gate N1).
      const { reviewPromptContext } = await import('./review/reviewPromptContextEntry')
      return reviewPromptContext(
        {
          db,
          taskExecutionParticipants: dependencies.taskExecutionParticipants,
          upstreamAgents: dependencies.upstreamAgents,
        },
        {
          upstreamNodeId: input.upstreamNodeId,
          taskId: input.taskId,
          iteration: input.iteration,
        },
      )
    },
    async buildClarifyQueueContext(input) {
      const { buildClarifyQueueContext } = await import('./clarify/queue')
      return buildClarifyQueueContext({
        taskExecutionParticipants: dependencies.taskExecutionParticipants,
        db,
        ...input,
      })
    },
    async clarifyRoundStatus(input) {
      const [round] = await createClarifyRoundReads({
        db,
        taskExecutionParticipants: dependencies.taskExecutionParticipants,
      }).gateRoundStatuses(input.intermediaryNodeRunId)
      return round?.status ?? null
    },
    isTaskClarifySuppressed: (input) =>
      isTaskClarifySuppressed(
        createClarifyRoundReads({
          db,
          taskExecutionParticipants: dependencies.taskExecutionParticipants,
        }),
        input,
      ),
    callOffGates: (input) =>
      callOffGates(
        createGateCallOffDependencies(db, dependencies.taskExecutionParticipants),
        input,
      ),
    dismissOpenClarifyParksForAutonomous: (input) =>
      dismissOpenClarifyParksForAutonomous(
        createWorkgroupClarifyDependencies({
          db,
          taskExecutionParticipants: dependencies.taskExecutionParticipants,
          realtime: dependencies.realtime,
        }),
        input,
      ),
  } satisfies CollaborationRuntimeMechanics)
}
