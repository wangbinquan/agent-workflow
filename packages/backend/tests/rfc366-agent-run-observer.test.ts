// RFC-366 —— agent 运行结束这条通知的接线。
//
// 引擎侧的挂点（`nodeMechanics.ts` 的每次 attempt 结算）在单测里没法整段跑起来，
// 所以这里按 CLAUDE.md §Test-with-every-change「运行时巨型组件难直接覆盖时，
// 最低限度保留一条源代码层文本断言」的口径分两层锁：
//
//   ① 适配器（composeAgentRunDistillObserver）的行为断言与装配处的绑定——「通知有没有变成入队」的实际逻辑；
//   ② 挂点本身的源码文本断言——终态过滤必须留在引擎侧、异常必须被 swallow。
//      这两条一旦被后来的重构挪走或改写，功能面不会红（通知只是少发/多发），
//      但产品行为会悄悄变：多发 = canceled 的运行也烧蒸馏，不 swallow = 一次
//      入队失败把已经成功的 agent 运行改判成失败。

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { EnqueueMemoryDistillJobInput } from '../src/modules/memory/public/commands'
import type { MemoryDistillEnqueuer } from '../src/modules/memory/public/participants'
import { composeAgentRunDistillObserver } from '../src/modules/task-execution/composition/agentRunDistillObserver'
import { AGENT_NODE_SOURCE } from './helpers/executionMechanismSources'

// RFC-405: the agent-run settle hook lives in the agent-single body, which left nodeMechanics.ts.

function recordingEnqueuer(): {
  calls: EnqueueMemoryDistillJobInput[]
  enqueuer: MemoryDistillEnqueuer
} {
  const calls: EnqueueMemoryDistillJobInput[] = []
  return {
    calls,
    enqueuer: Object.freeze({
      async enqueue(input) {
        calls.push(input)
        return { jobId: 'job-1', debounceKey: 'k', nextRunAt: 0 }
      },
    }),
  }
}

describe('RFC-366 agent-run observer — 适配器', () => {
  test('把结算事实原样转成一次 agent-run 入队（nodeId 一并带上）', async () => {
    const { calls, enqueuer } = recordingEnqueuer()
    await composeAgentRunDistillObserver(enqueuer).onAgentRunSettled({
      taskId: 't-1',
      nodeRunId: 'nr-1',
      nodeId: 'agent-a',
      status: 'done',
    })
    expect(calls).toEqual([
      { sourceKind: 'agent-run', sourceEventId: 'nr-1', taskId: 't-1', nodeId: 'agent-a' },
    ])
  })

  test('入队被准入门拒绝（返回 null）不抛——「没产生 job」是正常结局', async () => {
    const observer = composeAgentRunDistillObserver(
      Object.freeze({
        async enqueue() {
          return null
        },
      }),
    )
    await expect(
      observer.onAgentRunSettled({
        taskId: 't-1',
        nodeRunId: 'nr-1',
        nodeId: 'agent-a',
        status: 'failed',
      }),
    ).resolves.toBeUndefined()
  })
})

// RFC-737：观察者是引擎的应用级参与方，装配时绑定一次、必填——新任务、续跑、重试与子任务的每次驱动用的都是它，不再随运行
// 配置逐次转交。真实驱动里的通知由 rfc359-w5-t21b-execution-chain 覆盖。
describe('RFC-366 agent-run observer — 装配', () => {
  test('守护进程把 memory 的蒸馏入队绑成引擎唯一的观察者', () => {
    const bundle = readFileSync(
      join(import.meta.dir, '../src/bootstrap/daemonModules/taskExecution.ts'),
      'utf8',
    )
    expect(bundle).toContain(
      'agentRunSettled: composeAgentRunDistillObserver(memory.memoryOperations.distillCommands),',
    )
  })
})

describe('RFC-366 agent-run 挂点 — 源码层守卫', () => {
  test('终态过滤留在引擎侧：只有 done / failed 通知下游', async () => {
    const src = AGENT_NODE_SOURCE
    expect(src).toContain("if (lastResult.status === 'done' || lastResult.status === 'failed') {")
    expect(src).toContain('.onAgentRunSettled({')
  })

  test('best-effort：通知挂了不能改变节点结算结果', async () => {
    const src = AGENT_NODE_SOURCE
    const at = src.indexOf('.onAgentRunSettled({')
    expect(at).toBeGreaterThan(0)
    // 调用之后必须紧跟 .catch —— 没有它，一次蒸馏入队错误就会把一次成功的 agent
    // 运行变成 throw，被上层当成节点失败。
    expect(src.slice(at, at + 600)).toContain('.catch(')
  })

  test('挂点在重试循环体内：每次 attempt 各通知一次（D1）', async () => {
    const src = AGENT_NODE_SOURCE
    const broadcastAt = src.indexOf(
      'broadcastNodeStatus(taskId, nodeRunId, node.id, lastResult.status)',
    )
    const notifyAt = src.indexOf('.onAgentRunSettled({')
    expect(broadcastAt).toBeGreaterThan(0)
    expect(notifyAt).toBeGreaterThan(broadcastAt)
    // 两者之间不得插入 `return`：那会让失败路径直接退出、永远不通知。
    expect(src.slice(broadcastAt, notifyAt)).not.toContain('return ')
  })
})
