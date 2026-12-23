// RFC-568 — 动作执行环境读脚本定义（RFC-294 S9 第二十三步）。
//
// 行为：只取目录里的工作流、建在环境自己的句柄上、取第一行的定义，没有则为 null；造环境时什么都不读。两个查询工厂的结果由
// `rfc395-a7-owner-queries` 覆盖（两种数据库）。工厂不经 public 交出由一般规则管（public 面的偏差计数为零）。
import { describe, expect, test } from 'bun:test'
import {
  createActionExecutionEnvironment,
  type ActionExecutionEnvironmentDependencies,
} from '../src/modules/task-execution/composition/actionExecutionEnvironment'

describe('RFC-568 —— 工厂经入参到达消费方，调用点传的还是原来的句柄', () => {
  test('执行环境的脚本定义读：只取目录里的工作流、建在环境自己的句柄上、取第一行的定义，没有则为 null', async () => {
    const DB = { handle: 'environment' }
    const calls: unknown[] = []
    let rows: readonly { readonly definition: string }[] = []
    const dependencies = {
      db: DB,
      createWorkflowExecutionQueries: (db: unknown) => ({
        documents: async (ids: readonly string[], catalogOnly?: boolean) => {
          calls.push([db, ids, catalogOnly])
          return rows
        },
      }),
      agents: { get: async () => null },
      readModels: { executionOutcome: {}, statusProjection: {} },
      terminalWatch: { watch: async () => undefined },
    } as unknown as ActionExecutionEnvironmentDependencies
    const environment = createActionExecutionEnvironment(dependencies)
    // Nothing is read while the environment is built.
    expect(calls).toEqual([])
    expect(await environment.catalogWorkflowDefinition('workflow-1')).toBeNull()
    rows = [{ definition: '{"nodes":[]}' }, { definition: 'second' }]
    expect(await environment.catalogWorkflowDefinition('workflow-2')).toBe('{"nodes":[]}')
    rows = [{ definition: '' }]
    expect(await environment.catalogWorkflowDefinition('workflow-3')).toBe('')
    expect(calls).toEqual([
      [DB, ['workflow-1'], true],
      [DB, ['workflow-2'], true],
      [DB, ['workflow-3'], true],
    ])
  })
})
