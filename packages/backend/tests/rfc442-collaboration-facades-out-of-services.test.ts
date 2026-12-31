// RFC-442 — 协作的三个 services/ 兼容层收口（RFC-294 W4 B / D 第八步）。
//
// 锁四件事：
// ① 提问节点判定与冲突码在 collaboration domain，infrastructure 不再定义判定。
//    旧文件不回来、没有人取旧路径，不再由本文件逐条查（RFC-735）：旧的顶层目录由 `architecture/rfc317-module-boundary.test.ts` 的
//    顶层名单盖住，没有人取的文件由「生产可达」盖住，取一个不存在的文件编译不过。
// ② 引用：同 ①。
// ③ 方向：两个 domain 文件只依赖共享合同。
// ④ 行为：提问节点为真，非提问节点与坏 JSON 为假；冲突码字面值逐个不变（REST 合同，客户端按字面值匹配）。
import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { CLARIFY_SOURCE_PORT_NAME } from '@agent-workflow/shared'

// RFC-579: both left collaboration's public with the routes; they are read from their domain files.
import { isAskingNodeInSnapshot } from '@/modules/collaboration/domain/clarifyAskingNode'
import { TASK_QUESTION_CONFLICT } from '@/modules/collaboration/domain/taskQuestionConflicts'
import { cachedSourceUnit, importEdges } from './architecture/census'

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..')
const SRC = resolve(import.meta.dir, '..', 'src')
const COLLABORATION = join(SRC, 'modules', 'collaboration')

const DOMAIN_FILES = ['domain/clarifyAskingNode.ts', 'domain/taskQuestionConflicts.ts'] as const

/** 文件的全部模块说明符（静态 / 类型 / 动态 import、export-from、require），去重；与 R1 账本同一口径。 */
function specifiersOf(path: string): string[] {
  const unit = cachedSourceUnit(path, REPO_ROOT)
  return [...new Set(importEdges(unit).map((edge) => edge.specifier))]
}

describe('RFC-442 —— 位置', () => {
  test('infrastructure 不再定义提问节点判定', () => {
    // RFC-482: collaboration's directive forwarders (`infrastructure/taskClarifyDirective.ts`) are gone — production
    // code reaches task-execution's directive persistence through the participant bindings — so the directive store
    // adapter is the infrastructure file left to check.
    expect(existsSync(join(COLLABORATION, 'infrastructure', 'taskClarifyDirective.ts'))).toBe(false)
    const infra = readFileSync(
      join(COLLABORATION, 'infrastructure', 'clarifyDirectiveStore.ts'),
      'utf8',
    )
    expect(infra).not.toContain('isAskingNodeInSnapshot')
    expect(infra).toContain('export function createClarifyDirectiveStore(')
  })
})

describe('RFC-442 —— 引用与方向', () => {
  test('两个 domain 文件只依赖共享合同', () => {
    for (const path of DOMAIN_FILES) {
      const found = specifiersOf(join(COLLABORATION, path))
      expect(
        found.filter((specifier) => specifier !== '@agent-workflow/shared'),
        path,
      ).toEqual([])
    }
  })
})

describe('RFC-442 —— 行为', () => {
  // `asker` 从反问出口连到澄清节点，是提问节点；`plain` 没有这条边。
  const snapshot = JSON.stringify({
    $schema_version: 1,
    nodes: [
      { id: 'asker', kind: 'agent-single', agentName: 'a' },
      { id: 'plain', kind: 'agent-single', agentName: 'b' },
      { id: 'clarify', kind: 'clarify' },
    ],
    edges: [
      {
        id: 'e1',
        source: { nodeId: 'asker', portName: CLARIFY_SOURCE_PORT_NAME },
        target: { nodeId: 'clarify', portName: 'questions' },
      },
    ],
  })

  test('提问节点为真；非提问节点、未知节点与坏 JSON 为假', () => {
    expect(isAskingNodeInSnapshot(snapshot, 'asker')).toBe(true)
    expect(isAskingNodeInSnapshot(snapshot, 'plain')).toBe(false)
    expect(isAskingNodeInSnapshot(snapshot, 'missing')).toBe(false)
    expect(isAskingNodeInSnapshot('{not json', 'asker')).toBe(false)
  })

  test('判定与共享合同的 isClarifyAskingNode 一致', async () => {
    const { isClarifyAskingNode } = await import('@agent-workflow/shared')
    const definition = JSON.parse(snapshot) as Parameters<typeof isClarifyAskingNode>[0]
    for (const nodeId of ['asker', 'plain', 'missing']) {
      expect(isAskingNodeInSnapshot(snapshot, nodeId), nodeId).toBe(
        isClarifyAskingNode(definition, nodeId),
      )
    }
  })

  // RFC-751 收走了 `task-question-open-wrapper-behind-target`：开着的包装器现在会让路，这种拒绝不再出现。
  test('冲突码字面值不变（REST 合同）', () => {
    expect(TASK_QUESTION_CONFLICT).toEqual({
      alreadyDispatched: 'task-question-already-dispatched',
      borrowLedgerConflict: 'task-question-borrow-ledger-conflict',
      designerNotReady: 'task-question-designer-not-ready',
      homeMultiBorrow: 'task-question-home-multi-borrow',
      nodeDispatchInFlight: 'task-question-node-dispatch-in-flight',
      notAwaitingConfirm: 'task-question-not-awaiting-confirm',
      notFound: 'task-question-not-found',
      notSealed: 'task-question-not-sealed',
      reassignInvalid: 'task-question-reassign-invalid',
      roundMissing: 'task-question-round-missing',
      roundMultiTarget: 'task-question-round-multi-target',
      snapshotUnparseable: 'task-question-snapshot-unparseable',
      targetChanged: 'task-question-target-changed',
      targetInFanOut: 'task-question-target-in-fan-out',
      targetWillNotRerun: 'task-question-target-will-not-rerun',
      terminal: 'task-question-terminal',
      unsafeDispatchTarget: 'task-question-unsafe-dispatch-target',
    })
  })
})
