// RFC-514 — 任务执行的驱动与三处 fail-closed（RFC-294 S10）。
//
// 行为：驱动在执行上下文里（或外）跑控制面，端口在控制面启动时才构造，成功、抛错与端口构造抛错时都回收两项登记；三处 fail-closed 的接受、
// 拒绝与原文错误。位置与组合文件的形状由一般规则管（rfc515-composition-assembly-only、RFC-376 的分层门）。
import { describe, expect, test } from 'bun:test'

import { cancelAndReadTask } from '@/modules/task-execution/application/digitalEmployeeExecution'
import { requireDynamicWorkflowOperations } from '@/modules/task-execution/application/dynamicWorkflowOperations'
import { createTaskRunConfigurationReferences } from '@/modules/task-execution/application/taskRunSelection'
import { driveTaskRun } from '@/modules/task-execution/engine/task/driveTaskRun'
import { NotFoundError } from '@/platform/errors/domainErrors'
import { httpStatusOf } from '@/platform/http/errorStatus'

// ④ Behaviour, through the new locations.

function permits(calls: string[]) {
  return {
    gcTaskWriteSem: (taskId: string) => void calls.push(`gc write ${taskId}`),
    gcTaskFanoutSem: (taskId: string) => void calls.push(`gc fanout ${taskId}`),
  }
}
/** Ports on which the control plane finds no task and returns (engine/task/runTask.ts). */
function missingTaskPorts(calls: string[]) {
  return {
    taskId: 'task-1',
    log: { error: (message: string) => void calls.push(`log ${message}`) },
    persistence: {
      drive: {
        load: async (taskId: string) => {
          calls.push(`load ${taskId}`)
          return null
        },
      },
    },
  } as never
}
const rejection = (run: () => Promise<unknown>) =>
  run().then(
    () => null,
    (error: unknown) => error,
  )

describe('RFC-514 ④ 驱动', () => {
  test('不带执行上下文：端口在控制面启动时才构造，跑完回收两项登记', async () => {
    const calls: string[] = []
    const drive = driveTaskRun({
      taskId: 'task-1',
      executionContext: undefined,
      executionPermits: permits(calls),
      ports: () => {
        calls.push('ports')
        return missingTaskPorts(calls)
      },
    })
    await drive
    expect(calls).toEqual([
      'ports',
      'load task-1',
      'log runTask: task not found',
      'gc write task-1',
      'gc fanout task-1',
    ])
  })

  test('带执行上下文：先核对上下文；不受信的上下文原样拒绝、不构造端口，仍回收两项登记', async () => {
    const calls: string[] = []
    const error = await rejection(() =>
      driveTaskRun({
        taskId: 'task-2',
        executionContext: { token: {} } as never,
        executionPermits: permits(calls),
        ports: () => {
          calls.push('ports')
          return missingTaskPorts(calls)
        },
      }),
    )
    expect((error as Error).message).toBe('untrusted-task-execution-context')
    expect(calls).toEqual(['gc write task-2', 'gc fanout task-2'])
  })

  test('端口构造抛错时原样拒绝，仍回收两项登记', async () => {
    const calls: string[] = []
    const thrown = new Error('ports-failed')
    const error = await rejection(() =>
      driveTaskRun({
        taskId: 'task-3',
        executionContext: undefined,
        executionPermits: permits(calls),
        ports: () => {
          throw thrown
        },
      }),
    )
    expect(error).toBe(thrown)
    expect(calls).toEqual(['gc write task-3', 'gc fanout task-3'])
  })
})

describe('RFC-514 ④ 三处 fail-closed', () => {
  test('动态工作流操作：交入的原样返回，缺省时抛原文错误', () => {
    const operations = { persistence: {}, validation: {} }
    expect(requireDynamicWorkflowOperations(operations)).toBe(operations)
    expect(() => requireDynamicWorkflowOperations(undefined)).toThrow(
      new Error('dynamic-workflow-operations-not-composed'),
    )
  })

  test('配置引用：每次登记一个新的冻结引用、找回原请求；未登记的引用与别的登记表都找不回', () => {
    const references = createTaskRunConfigurationReferences()
    const request = { taskId: 'task-1' } as never
    const configuration = references.configurationFor(request)
    expect(configuration.kind).toBe('task-run-configuration')
    expect(Object.isFrozen(configuration)).toBe(true)
    expect(Object.isFrozen(configuration.reference)).toBe(true)
    expect(references.configurationFor(request).reference).not.toBe(configuration.reference)
    expect(references.requestFor({ configuration } as never)).toBe(request)
    for (const unknown of [
      { configuration: { kind: 'task-run-configuration', reference: Object.freeze({}) } },
      { configuration },
    ]) {
      const owner =
        unknown.configuration === configuration
          ? createTaskRunConfigurationReferences()
          : references
      expect(() => owner.requestFor(unknown as never)).toThrow(
        new Error('local-task-run-configuration-unavailable'),
      )
    }
  })

  test('取消后读回：先取消、再读；读到即返回，读不到是 404；取消失败时不读', async () => {
    const calls: string[] = []
    const steps = (found: boolean) => ({
      cancel: async (taskId: string) => void calls.push(`cancel ${taskId}`),
      read: async (taskId: string) => (calls.push(`read ${taskId}`), found ? { id: taskId } : null),
    })
    expect(await cancelAndReadTask(steps(true), 'task-1')).toEqual({ id: 'task-1' })
    const missing = await rejection(() => cancelAndReadTask(steps(false), 'task-2'))
    expect(missing).toBeInstanceOf(NotFoundError)
    expect({
      code: (missing as NotFoundError).code,
      status: httpStatusOf(missing as NotFoundError),
      message: (missing as Error).message,
    }).toEqual({ code: 'task-not-found', status: 404, message: "task 'task-2' not found" })
    const failure = new Error('cancel-failed')
    const failed = await rejection(() =>
      cancelAndReadTask(
        {
          cancel: async () => {
            throw failure
          },
          read: async () => (calls.push('read after failure'), null),
        },
        'task-3',
      ),
    )
    expect(failed).toBe(failure)
    expect(calls).toEqual(['cancel task-1', 'read task-1', 'cancel task-2', 'read task-2'])
  })
})
