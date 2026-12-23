// RFC-491 — 驱动的静态事实与运行族的提供者（RFC-294 §4.7 运行时驱动一族第四步）。
//
// 行为（与驱动直取对拍）：种类判定、驱动能力、续会话目标不存在的判据、材料引用的来源计划形式；bootstrap 交给本机系统代理运行的提供者就是
// runtime-management 的同一组函数。谁可以取谁由一般规则管（RFC-376 的跨模块门）。
import { describe, expect, test } from 'bun:test'
import {
  getRuntimeDriver,
  isKnownRuntimeKind as familyIsKnownRuntimeKind,
} from '@/modules/runtime-management/infrastructure/drivers'
import {
  detectRuntimeSessionNotFound,
  isKnownRuntimeKind,
  runtimeDriverCapabilities,
} from '@/modules/runtime-management/public/queries'
import {
  bindNativeAgentMaterialWorkspace,
  detectPluginLoadFailure,
  selectLocalAgentMaterialDefinition,
  selectNativeRuntimeDriver,
} from '@/modules/runtime-management/composition/localAgentMaterial'
import { detectPluginLoadFailure as pluginLoadFailureAtDeclaration } from '@/modules/runtime-management/infrastructure/local/pluginLoadDiagnostics'
import { localNativeSystemAgentRunProviders } from '@/bootstrap/runFamilyProviders'

describe('RFC-491 ⑦ 行为与驱动直取一致', () => {
  const KINDS = ['opencode', 'claude-code'] as const

  test('种类判定与一族同一函数的结果相同', () => {
    for (const value of ['opencode', 'claude-code', 'codex', '', null, undefined])
      expect([value, isKnownRuntimeKind(value)]).toEqual([value, familyIsKnownRuntimeKind(value)])
  })

  test('驱动能力就是驱动的静态声明；未知种类同样抛错', () => {
    for (const kind of KINDS)
      expect(runtimeDriverCapabilities(kind)).toBe(getRuntimeDriver(kind).capabilities)
    expect(() => runtimeDriverCapabilities('codex' as never)).toThrow(
      "unknown runtime kind 'codex' — no registered driver",
    )
  })

  test('续会话目标不存在的判据与驱动的判断相同（命中、未命中、空串）', () => {
    const samples = [
      'Error: No conversation found with session ID: 0b3c',
      'error: session not found: ses_123',
      'unrelated stderr',
      '',
    ]
    for (const kind of KINDS)
      for (const stderr of samples)
        expect([kind, stderr, detectRuntimeSessionNotFound(kind, stderr)]).toEqual([
          kind,
          stderr,
          getRuntimeDriver(kind).detectSessionNotFound?.(stderr),
        ])
    expect(detectRuntimeSessionNotFound('claude-code', samples[0]!)).toBe(true)
    expect(detectRuntimeSessionNotFound('opencode', samples[1]!)).toBe(true)
  })

  test('材料引用的来源计划形式：包裹后的计划沿用原计划的引用', () => {
    for (const kind of KINDS) {
      const definition = selectLocalAgentMaterialDefinition(kind)
      const base = {}
      const wrapped = {}
      const baseRef = definition.materialReference(base)
      expect(definition.materialReference(wrapped, base)).toBe(baseRef)
      expect(definition.materialReference(wrapped)).toBe(baseRef)
      // A plan with no recorded reference and no source plan gets a new one, kept for that plan (RFC-535: in this
      // definition's own table).
      const lone = {}
      const loneRef = definition.materialReference(lone)
      expect(loneRef).not.toBe(baseRef)
      expect(definition.materialReference(lone)).toBe(loneRef)
    }
  })

  test('bootstrap 交给本机系统代理运行的提供者就是 runtime-management 的同一组函数', () => {
    expect(localNativeSystemAgentRunProviders.drivers).toBe(selectNativeRuntimeDriver)
    expect(localNativeSystemAgentRunProviders.materialWorkspaces).toBe(
      bindNativeAgentMaterialWorkspace,
    )
    expect(localNativeSystemAgentRunProviders.materialDefinitions).toBe(
      selectLocalAgentMaterialDefinition,
    )
    for (const kind of KINDS) expect(selectNativeRuntimeDriver(kind)).toBe(getRuntimeDriver(kind))
    expect(detectPluginLoadFailure).toBe(pluginLoadFailureAtDeclaration)
  })
})
