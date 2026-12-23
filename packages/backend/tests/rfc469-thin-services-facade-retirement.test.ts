// RFC-469 — 退役三个薄转出：taskAuthorization、sessionEventSink、taskExecutionCallClosure（RFC-294 W9-D 第十六步）。
//
// 锁四件事：
// ① 旧文件不回来、没有人取旧路径，不再由本文件逐条查（RFC-735）：旧的顶层目录由 `architecture/rfc317-module-boundary.test.ts` 的
//    顶层名单盖住，没有人取的文件由「生产可达」盖住，取一个不存在的文件编译不过。
// ② 会话 sink 的类型由 runtime-management `public/participants` 转出（RFC-735：没人经那里取的 `SessionCaptureTerminalState` 不再转出）：`services/` 的两个消费方
//    取那里；memory 的两个 infrastructure 文件取 memory 自己的蒸馏端口（它已经从 runtime-management 取这些类型，再转出），不新增
//    off-DAG offered 文件对。
// ③ 生产不可达的旧 SQLite 任务授权（原先只经那行空导入可达）迁入 `tests/helpers/`。
// ④ `freezeTaskExecutionCallClosure` 并入它唯一的调用方 `services/task.ts`，函数体就是原来那一行；`services/task.ts` 不再有空导入。
import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import ts from 'typescript'
const SRC = resolve(import.meta.dir, '..', 'src')
const TESTS = resolve(import.meta.dir)
const RM_PARTICIPANTS = '@/modules/runtime-management/public/participants'
// RFC-492: the opencode session capture moved into runtime-management's infrastructure with the driver family and
// reads the sink type from its declaration site (`application/ports/agentSessionEvents`), not its own module's public.
const SERVICE_SINK_CONSUMERS: ReadonlyArray<readonly [string, string]> = [
  [
    `modules/runtime-management/infrastructure/drivers/opencode/sessionCapture.ts`,
    '../../../application/ports/agentSessionEvents',
  ],
  // RFC-491: the native system-agent run moved into task-execution.
  ['modules/task-execution/infrastructure/local/nativeSystemAgentRun.ts', RM_PARTICIPANTS],
]
const MEMORY_SINK_CONSUMERS = [
  'modules/memory/infrastructure/memoryDistillSessionEventSink.ts',
  'modules/memory/infrastructure/memoryDistillWorkStore.ts',
]
const MEMORY_PORT = 'modules/memory/application/ports/distillWorkStore.ts'
const LEGACY_AUTHORIZATION =
  'modules/task-execution/infrastructure/legacySqliteTaskAuthorization.ts'
const read = (path: string) => readFileSync(join(SRC, path), 'utf8')

/** Every module specifier a file references: static (incl. empty `import {}`), side-effect, re-export, type, dynamic, require. */
const specifiersIn = (text: string) =>
  ts.preProcessFile(text, true, true).importedFiles.map((file) => file.fileName)

const specifiersOf = (path: string) => specifiersIn(read(path))

describe('RFC-469 —— 会话 sink 类型经 runtime-management public', () => {
  test('public/participants 转出有人取的两个会话 sink 类型', () => {
    const participants = read('modules/runtime-management/public/participants.ts')
    expect(participants).toMatch(
      /export type \{\s*SessionCaptureIncompleteReason,\s*SystemAgentEventSinkV1,\s*\} from '\.\.\/application\/ports\/agentSessionEvents'/,
    )
  })

  test('services/ 的两个消费方取 runtime-management public/participants', () => {
    for (const [path, owner] of SERVICE_SINK_CONSUMERS)
      expect([path, specifiersOf(path).includes(owner)]).toEqual([path, true])
  })

  // RFC-564：memory 的端口不再点名 runtime-management——这三个类型从 task-execution 的系统代理运行合同上取（memory 消费
  // task-execution 是目标 DAG 上的边），两个 infrastructure 文件照旧只取 memory 自己的端口。
  test('memory 的两个 infrastructure 文件取 memory 自己的端口，端口从 task-execution 的运行合同上取三个类型', () => {
    for (const path of MEMORY_SINK_CONSUMERS) {
      const specifiers = specifiersOf(path)
      expect([path, specifiers.includes('../application/ports/distillWorkStore')]).toEqual([
        path,
        true,
      ])
      expect([path, specifiers.filter((s) => s.includes('runtime-management'))]).toEqual([path, []])
    }
    const port = read(MEMORY_PORT)
    expect(port).not.toMatch(/from '@\/modules\/runtime-management\//)
    expect(port).toContain(
      "export type SystemAgentEventSinkV1 = NonNullable<SystemAgentRunRequest['eventSink']>",
    )
    expect(port).toContain(
      "export type SessionCaptureTerminalState = Parameters<SystemAgentEventSinkV1['markTerminal']>[0]",
    )
    expect(port).toMatch(
      /export type SessionCaptureIncompleteReason = NonNullable<\s*Parameters<SystemAgentEventSinkV1\['markTerminal'\]>\[1\]\s*>/,
    )
  })
})

describe('RFC-469 —— 生产不可达的旧 SQLite 任务授权迁入用例树', () => {
  test('不在 src，在 tests/helpers', () => {
    expect(existsSync(join(SRC, LEGACY_AUTHORIZATION))).toBe(false)
    expect(existsSync(join(TESTS, 'helpers', 'legacySqliteTaskAuthorization.ts'))).toBe(true)
  })
})

describe('RFC-469 —— 一行函数并回唯一调用方', () => {
  // RFC-478: the only caller (the workflow sync preview) left services/task.ts for task-execution application, and the
  // one-line freeze went with it.
  test('同步预览查询自己定义 freezeTaskExecutionCallClosure，函数体就是原来那一行', () => {
    const task = read('modules/task-execution/application/workflowSyncPreviewQuery.ts')
    expect(task).toContain('async function freezeTaskExecutionCallClosure(')
    expect(task).toContain(
      '  return await resourceAuthority.resources.freezeCallClosure(resourceAuthority, root)\n',
    )
    expect(task).toContain(
      'return await freezeTaskExecutionCallClosure({ id: workflowId, definition }, deps.launchResources)',
    )
    expect(task).not.toMatch(/import \{\s*\} from/)
  })
})
