// RFC-491 — 驱动的静态事实与运行族的提供者（RFC-294 §4.7 运行时驱动一族第四步）。
//
// 行为（与驱动直取对拍）：每个种类有自己的驱动、驱动能力、续会话目标不存在的判据、材料引用的来源计划形式；bootstrap 交给本机系统代理运行的
// 提供者就是 runtime-management 的同一组函数。谁可以取谁由一般规则管（RFC-376 的跨模块门）。
// RFC-736：种类由领域声明一次；能力与“续不上会话”的判断由 bootstrap 交入，公共入口不再自己去取驱动。
import { describe, expect, test } from 'bun:test'
import { getRuntimeDriver } from '@/modules/runtime-management/infrastructure/drivers'
import {
  RUNTIME_KINDS,
  isKnownRuntimeKind,
} from '@/modules/runtime-management/domain/runtimeProfile'
import { runtimeCapabilityFacts } from '@/modules/runtime-management/composition/runtimeDrivers'
import { createLocalTaskAgentRuntimeBindings } from '@/modules/runtime-management/infrastructure/local/taskAgentRuntimeBindings'
import {
  bindNativeAgentMaterialWorkspace,
  detectPluginLoadFailure,
  selectLocalAgentMaterialDefinition,
  selectNativeRuntimeDriver,
} from '@/modules/runtime-management/composition/localAgentMaterial'
import { detectPluginLoadFailure as pluginLoadFailureAtDeclaration } from '@/modules/runtime-management/infrastructure/local/pluginLoadDiagnostics'
import { localNativeSystemAgentRunProviders } from '@/bootstrap/runFamilyProviders'

const unavailable = (): never => {
  throw new Error('a question about a runtime reads no stored row and no configuration')
}

describe('RFC-491 ⑦ 行为与驱动直取一致', () => {
  test('领域声明的每个种类有自己的驱动；别的值都不是种类', () => {
    for (const kind of RUNTIME_KINDS)
      expect([kind, isKnownRuntimeKind(kind), getRuntimeDriver(kind).kind]).toEqual([
        kind,
        true,
        kind,
      ])
    for (const value of ['codex', '', null, undefined])
      expect([value, isKnownRuntimeKind(value)]).toEqual([value, false])
  })

  test('驱动能力就是驱动的静态声明；未知种类同样抛错', () => {
    for (const kind of RUNTIME_KINDS)
      expect(runtimeCapabilityFacts.capabilitiesOf(kind)).toBe(getRuntimeDriver(kind).capabilities)
    expect(() => runtimeCapabilityFacts.capabilitiesOf('codex' as never)).toThrow(
      "unknown runtime kind 'codex' — no registered driver",
    )
  })

  test('续会话目标不存在的判据与驱动的判断相同（命中、未命中、空串）', () => {
    const { bindings } = createLocalTaskAgentRuntimeBindings({
      persistence: { withSelection: unavailable, findBySessionId: unavailable },
      registry: { resolveInternalAgentRuntime: unavailable } as never,
      readBinaryConfiguration: unavailable,
    })
    const samples = [
      'Error: No conversation found with session ID: 0b3c',
      'error: session not found: ses_123',
      'unrelated stderr',
      '',
    ]
    for (const kind of RUNTIME_KINDS)
      for (const stderr of samples)
        expect([kind, stderr, bindings.sessionNotFound(kind, stderr)]).toEqual([
          kind,
          stderr,
          getRuntimeDriver(kind).detectSessionNotFound?.(stderr),
        ])
    expect(bindings.sessionNotFound('claude-code', samples[0]!)).toBe(true)
    expect(bindings.sessionNotFound('opencode', samples[1]!)).toBe(true)
  })

  test('材料引用的来源计划形式：包裹后的计划沿用原计划的引用', () => {
    for (const kind of RUNTIME_KINDS) {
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
    for (const kind of RUNTIME_KINDS)
      expect(selectNativeRuntimeDriver(kind)).toBe(getRuntimeDriver(kind))
    expect(detectPluginLoadFailure).toBe(pluginLoadFailureAtDeclaration)
  })
})
