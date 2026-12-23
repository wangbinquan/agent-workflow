import type { TaskNodeOutputReads, TaskNodeRunReads } from '@/modules/task-execution/public/types'
// RFC-461 — application 层的 WS 推送改经端口、运行时类型改取 owner 的出口（RFC-294 W9-D 第八步）。
//
// 锁四件事：
// ① task-execution `taskAgentRun`、memory 蒸馏与调度不再取 `@/ws/broadcaster`；三个类型文件不再经 `services/` 转手；memory 的
//    application 层零取 `@/services/` 与 `@/ws/`（census AST）。
// ② `taskAgentRun` 的三处 `node.status: running` 都经端口包的 `status`；RFC-669：端口包接的是交入的节点状态端口（生产上
//    是驱动经 owners 交给运行族的那一个，在应用的 task 主题上），它发出的消息与原来的字面量相同（同键、`id: -1`）。
// ③ memory 工作存储的 `events` 把两类消息原样发到原来的两个频道（RFC-668：应用交给它的那两个主题，键不变）。
// ④ 端口包构造仍不读任何选项（native 兼容路径的「构造不做 IO」不变）。
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { MemoryDistillJobWsMessage, MemoryWsMessage } from '@agent-workflow/shared'
import { memoryRealtimeOf, testTaskRealtimeTopic } from './helpers/realtimeTopics'
import { createNodeStatusEvents } from '@/modules/task-execution/infrastructure/nodeStatusEvents'
import { bindNativeTaskAgentRunPurpose } from './helpers/nativeTaskAgentRun'
import { selectLocalAgentMaterialDefinition } from '@/modules/runtime-management/composition/localAgentMaterial'
import type { RunNodeOptions } from './helpers/nativeTaskAgentRunOptions'
import { DrizzleMemoryDistillWorkStore } from '@/modules/memory/infrastructure/memoryDistillWorkStore'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type {
  ClarifyAnswerQueries,
  ReviewFeedbackSourceQueries,
} from '@/modules/collaboration/public/queries'
import { taskKnowledgeQueriesFor } from './helpers/taskKnowledge'
const SRC = resolve(import.meta.dir, '..', 'src')

const TASK_AGENT_RUN = join(SRC, 'modules/task-execution/application/taskAgentRun.ts')

describe('RFC-461 —— agent 运行的 node.status 经端口包', () => {
  test('三处 running ping 都经 purpose.status，没有别的 taskBroadcaster', () => {
    const text = readFileSync(TASK_AGENT_RUN, 'utf8')
    const ping =
      "purpose.status.broadcastNodeStatus(opts.taskId, opts.nodeRunId, opts.nodeId, 'running')"
    expect(text.split(ping).length - 1).toBe(3)
    expect(text).not.toContain('taskBroadcaster')
  })

  test('端口包接交入的节点状态端口（RFC-669），构造仍不读任何选项', () => {
    const noRead = (): never => {
      throw new Error('premature native options read')
    }
    const status = createNodeStatusEvents(testTaskRealtimeTopic())
    const purpose = bindNativeTaskAgentRunPurpose(
      new Proxy({} as RunNodeOptions, { get: noRead }),
      { materialDefinitions: selectLocalAgentMaterialDefinition, status },
    )
    expect(purpose.status).toBe(status)
  })

  test('节点状态端口在交入的 task 主题上发出原来的 node.status 字面量', () => {
    const realtime = testTaskRealtimeTopic()
    const received: unknown[] = []
    const unsubscribe = realtime.subscribe(realtime.keyOf('rfc461-task'), (msg) =>
      received.push(msg),
    )
    try {
      createNodeStatusEvents(realtime).broadcastNodeStatus(
        'rfc461-task',
        'run-1',
        'node-1',
        'running',
      )
    } finally {
      unsubscribe()
    }
    expect(received).toEqual([
      { id: -1, type: 'node.status', nodeRunId: 'run-1', nodeId: 'node-1', status: 'running' },
    ])
  })
})

describe('RFC-461 —— memory 工作存储的 events 发到原来的频道', () => {
  test('候选记忆消息与蒸馏作业消息原样到达', () => {
    const realtime = memoryRealtimeOf()
    expect([realtime.memories.key, realtime.distillJobs.key]).toEqual([
      'memories',
      'memory-distill-jobs',
    ])
    const store = new DrizzleMemoryDistillWorkStore(
      {} as PersistenceDb,
      {} as ClarifyAnswerQueries,
      {} as ReviewFeedbackSourceQueries,
      {} as TaskNodeRunReads,
      {} as TaskNodeOutputReads,
      taskKnowledgeQueriesFor({} as PersistenceDb),
      realtime,
      () => {
        throw new Error('the session sink is not used here')
      },
    )
    const memories: MemoryWsMessage[] = []
    const jobs: MemoryDistillJobWsMessage[] = []
    const offMemories = realtime.memories.subscribe(realtime.memories.key, (msg) =>
      memories.push(msg),
    )
    const offJobs = realtime.distillJobs.subscribe(realtime.distillJobs.key, (msg) =>
      jobs.push(msg),
    )
    const memory: MemoryWsMessage = { type: 'memory.deleted', memoryId: 'rfc461-memory' }
    const job: MemoryDistillJobWsMessage = {
      type: 'distill.queued',
      jobId: 'rfc461-job',
      debounceKey: 'rfc461-key',
    }
    try {
      store.events.memory(memory)
      store.events.distillJob(job)
    } finally {
      offMemories()
      offJobs()
    }
    expect(memories).toEqual([memory])
    expect(jobs).toEqual([job])
  })
})
