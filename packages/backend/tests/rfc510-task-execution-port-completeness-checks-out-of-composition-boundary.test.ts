// RFC-510 — 任务执行的端口完整性核对（RFC-294 S10）。
//
// 行为：每个核对接受齐全的值、拒绝缺方法或缺字段的值并抛原文 `TypeError`，判断的先后不变。
// 位置与组合文件的形状由一般规则管（rfc515-composition-assembly-only、RFC-376 的分层门）。
import { describe, expect, test } from 'bun:test'

import { requireTaskLaunchConfigurationInput } from '@/modules/task-execution/application/launchConfiguration'
import {
  requireNodeRunPromptContentEffects,
  requireNodeRunPromptOperations,
} from '@/modules/task-execution/application/nodeRunPrompt'
import {
  requirePortArtifactContentEffects,
  requirePortArtifactReader,
} from '@/modules/task-execution/application/portArtifacts'
import { requirePortOutputValidationContent } from '@/modules/task-execution/application/portOutputValidation'
import {
  requireTaskDeletionContentEffects,
  requireTaskDeletionEffects,
} from '@/modules/task-execution/application/taskDeletionEffects'
import {
  requireTaskRunConfiguration,
  requireTaskRunDriveBinding,
  requireTaskRunRootSelection,
} from '@/modules/task-execution/application/taskRunSelection'

// ④ Behaviour, through the new locations.

const fn = () => undefined
const methods = (names: readonly string[]) => Object.fromEntries(names.map((name) => [name, fn]))
const ARTIFACT_EFFECTS = [
  'prepareArchive',
  'reference',
  'size',
  'copy',
  'readPrefix',
  'write',
  'linkTarget',
  'readArchive',
  'existsArchive',
  'readWorkspace',
  'existsWorkspace',
]

describe('RFC-510 ④ 端口完整性核对', () => {
  test('产物端口：内容收发 11 个方法、只读读取器的 read，缺一就抛原文', () => {
    expect(() => requirePortArtifactContentEffects(methods(ARTIFACT_EFFECTS))).not.toThrow()
    for (const missing of ARTIFACT_EFFECTS) {
      const partial = methods(ARTIFACT_EFFECTS.filter((name) => name !== missing))
      expect(() => requirePortArtifactContentEffects(partial)).toThrow(
        new TypeError('Port artifacts require a complete content effects receiver'),
      )
    }
    expect(() => requirePortArtifactReader(methods(['read']) as never)).not.toThrow()
    for (const value of [null, {}, { read: 'x' }])
      expect(() => requirePortArtifactReader(value as never)).toThrow(
        new TypeError('Port artifacts require a complete reader'),
      )
  })

  test('删除效果：先核对效果对象，再核对内容收发，最后核对仓库参与者', () => {
    const content = methods(['directories', 'removeIfPresent'])
    const repositories = methods(['removeWorktree', 'deleteSnapshotRefs'])
    expect(() => requireTaskDeletionEffects({ content, repositories } as never)).not.toThrow()
    expect(() => requireTaskDeletionEffects(null as never)).toThrow(
      new TypeError('Task deletion requires complete effects'),
    )
    expect(() =>
      requireTaskDeletionEffects({
        content: methods(['directories']),
        repositories: null,
      } as never),
    ).toThrow(new TypeError('Task deletion requires a complete content effects receiver'))
    expect(() =>
      requireTaskDeletionEffects({ content, repositories: methods(['removeWorktree']) } as never),
    ).toThrow(new TypeError('Task deletion requires a complete repository participant'))
    expect(() => requireTaskDeletionContentEffects(content)).not.toThrow()
    expect(() => requireTaskDeletionContentEffects(undefined)).toThrow(
      new TypeError('Task deletion requires a complete content effects receiver'),
    )
  })

  test('提示词端口：内容收发的 reference / write / read 与操作的 store / read', () => {
    expect(() =>
      requireNodeRunPromptContentEffects(methods(['reference', 'write', 'read'])),
    ).not.toThrow()
    expect(() => requireNodeRunPromptContentEffects(methods(['reference', 'write']))).toThrow(
      new TypeError('Node-run prompts require a complete content effects receiver'),
    )
    expect(() => requireNodeRunPromptOperations(methods(['store', 'read']))).not.toThrow()
    expect(() => requireNodeRunPromptOperations(methods(['store']))).toThrow(
      new TypeError('Node-run prompts require complete operations'),
    )
  })

  test('输出校验与启动配置：内容接收方的 resolve / readUtf8，读取器的种类与 read', () => {
    expect(() =>
      requirePortOutputValidationContent(methods(['resolve', 'readUtf8']) as never),
    ).not.toThrow()
    expect(() => requirePortOutputValidationContent(methods(['resolve']) as never)).toThrow(
      new TypeError('Port output validation requires a complete content receiver'),
    )
    for (const kind of ['local-sync', 'selected'])
      expect(() =>
        requireTaskLaunchConfigurationInput({ kind, queries: { read: fn } }),
      ).not.toThrow()
    for (const input of [
      { kind: 'other', queries: { read: fn } },
      { kind: 'selected', queries: null },
      { kind: 'local-sync', queries: undefined },
      { kind: 'selected', queries: {} as never },
    ])
      expect(() => requireTaskLaunchConfigurationInput(input)).toThrow(
        new TypeError('task-launch-configuration-incomplete'),
      )
  })

  test('运行选择：根选择的命名空间与两个运行族工厂、每次驱动的配置引用、选定的运行绑定', () => {
    const selection = {
      configurationFor: fn,
      runs: {
        contentNamespace: { kind: 'task-run-content-namespace', reference: {} },
        nodeRunPrompts: methods(['read', 'store']),
        portArtifacts: methods(['read', 'archive']),
        taskAgentRunsFor: fn,
        taskScriptRunsFor: fn,
      },
    }
    expect(() => requireTaskRunRootSelection(selection as never)).not.toThrow()
    for (const broken of [
      { ...selection, configurationFor: undefined },
      {
        ...selection,
        runs: { ...selection.runs, contentNamespace: { kind: 'other', reference: {} } },
      },
      { ...selection, runs: { ...selection.runs, taskScriptRunsFor: undefined } },
    ])
      expect(() => requireTaskRunRootSelection(broken as never)).toThrow(
        new TypeError('Task run selection requires complete content and execution families'),
      )
    expect(() =>
      requireTaskRunConfiguration({ kind: 'task-run-configuration', reference: {} } as never),
    ).not.toThrow()
    for (const configuration of [
      undefined,
      { kind: 'other', reference: {} },
      { kind: 'task-run-configuration', reference: null },
    ])
      expect(() => requireTaskRunConfiguration(configuration as never)).toThrow(
        new TypeError('Task run selection requires its configuration reference'),
      )
    expect(() => requireTaskRunDriveBinding({ bind: fn } as never)).not.toThrow()
    for (const binding of [null, {}, { bind: 'x' }])
      expect(() => requireTaskRunDriveBinding(binding as never)).toThrow(
        new TypeError('Task provider requires a complete run binding'),
      )
  })
})
