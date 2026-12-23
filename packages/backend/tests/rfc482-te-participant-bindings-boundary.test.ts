// RFC-482 — 持久化包的澄清指令读取（RFC-294 S9 第三步）。
//
// 行为（双引擎）：`clarifyDirectives.get` 读到指令持久化写入的值，无行时为 undefined。
// task-execution 的工厂不经 public 交出由一般规则管（public 面的偏差计数为零、RFC-376 的跨模块门）。
import { expect, test } from 'bun:test'
import { describeEachProvider } from './helpers/eachProvider'
import { freshTaskId, seedTask } from './helpers/questionDispatchFixture'
import { epoch2RuntimeTestPorts } from './helpers/epoch2RuntimePorts'
import { o2Ports } from './helpers/o2Closure'
import { composeHumanGateOpenParticipantFactory } from '@/modules/collaboration/composition'
import {
  createTaskClarifyDirectivePersistence,
  neverPruneTerminalWorkspaces,
} from '@/modules/task-execution/composition'
import { createTaskExecutionPersistence } from '@/modules/task-execution/composition/taskExecutionPersistence'

describeEachProvider('RFC-482 —— 持久化包的指令读取', (harness) => {
  test('clarifyDirectives.get 读到指令持久化写入的值，无行时为 undefined', async () => {
    const db = harness.db
    const taskId = freshTaskId()
    await seedTask(db, taskId)
    const bundle = createTaskExecutionPersistence(db, {
      terminalWorkspacePrune: neverPruneTerminalWorkspaces,
      humanGateOpen: composeHumanGateOpenParticipantFactory(),
      historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
      collaborationReads: o2Ports(db).collaborationReads,
      activeUsers: o2Ports(db).memberAdmission.activeUsers,
      recoveryEvents: o2Ports(db).recoveryEvents,
    })
    expect(await bundle.clarifyDirectives.get(taskId, 'asker')).toBeUndefined()
    await createTaskClarifyDirectivePersistence(db).set(taskId, 'asker', 'stop', 'u1', null, 1)
    expect(await bundle.clarifyDirectives.get(taskId, 'asker')).toBe('stop')
    await createTaskClarifyDirectivePersistence(db).set(taskId, 'asker', 'continue', 'u1', null, 2)
    expect(await bundle.clarifyDirectives.get(taskId, 'asker')).toBe('continue')
  })
})
