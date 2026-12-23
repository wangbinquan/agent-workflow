// RFC-489 — 运行族取材料定义的协议与运行证据（RFC-294 §4.7 运行时驱动一族第三步）。
//
// 行为（纯函数，与原构造对拍）：材料定义的运行证据与材料引用等于原构造；材料定义的协议与原手工协议绑定一致；运行时管理装配把自己的诊断目标
// 交给探测族、只交一次。谁可以取 runtime-management 的内部由一般规则管（RFC-376 的跨模块门）。
import { describe, expect, test } from 'bun:test'
import { getRuntimeDriver } from '@/modules/runtime-management/infrastructure/drivers'
import { bindNativeAgentProtocol } from '@/modules/runtime-management/infrastructure/local/agentProtocol'
import { createLocalAgentMaterialEvidence } from '@/modules/runtime-management/infrastructure/local/agentMaterialEvidence'
import { selectLocalAgentMaterialDefinition } from '@/modules/runtime-management/composition/localAgentMaterial'
import { composeLocalRuntimeManagement } from '@/modules/runtime-management/composition/localRuntimeManagement'

describe('RFC-489 ⑥ 行为与原构造一致', () => {
  const scope = {
    environment: () => ({ SELECTED: 'env' }),
    runContent: () => '/selected-run',
    sessionLocation: () => ({ worktreePath: '/selected-working' }),
  }

  test('材料定义的运行证据与材料引用等于原构造（驱动的钩子加运行的 scope；计划的引用）', () => {
    for (const kind of ['opencode', 'claude-code'] as const) {
      const definition = selectLocalAgentMaterialDefinition(kind)
      const evidence = definition.evidence(scope)
      const original = createLocalAgentMaterialEvidence({ hooks: getRuntimeDriver(kind), scope })
      for (const member of [
        'prepareUsageMeter',
        'readInventory',
        'drainFinalEvents',
        'startLiveCapture',
        'captureSessionsToSink',
      ] as const)
        expect([kind, member, typeof evidence[member]]).toEqual([
          kind,
          member,
          typeof original[member],
        ])
      expect(typeof evidence.captureSessions).toBe('function')
      const plan = {}
      expect(definition.materialReference(plan)).toBe(definition.materialReference(plan))
      // RFC-535: each definition owns its reference table (no process-level table shared by every definition).
      expect(selectLocalAgentMaterialDefinition(kind).materialReference(plan)).not.toBe(
        definition.materialReference(plan),
      )
    }
  })

  test('材料定义的协议与原手工协议绑定一致（探测族此前自己做的那一份）', () => {
    for (const kind of ['opencode', 'claude-code'] as const) {
      const driver = getRuntimeDriver(kind)
      const selected = selectLocalAgentMaterialDefinition(kind).protocol
      const original = bindNativeAgentProtocol(driver)
      expect(selected.kind).toBe(original.kind)
      expect(selected.capabilities).toBe(original.capabilities)
      for (const member of [
        'usageMeter',
        'observeSystemEvent',
        'parseTerminalResultError',
      ] as const)
        expect([kind, member, typeof selected[member]]).toEqual([
          kind,
          member,
          typeof original[member],
        ])
      const outcome = (protocol: typeof original, line: string) => {
        try {
          return { value: protocol.parseEvent(line) }
        } catch (error) {
          return { error: String(error) }
        }
      }
      for (const line of ['{"type":"step_start"}', 'not json', ''])
        expect(outcome(selected, line)).toEqual(outcome(original, line))
    }
  })

  test('运行时管理装配把自己的诊断目标交给探测族，只交一次', () => {
    const received: unknown[] = []
    const management = composeLocalRuntimeManagement({
      configuration: {
        current: () => ({}),
        withProbeReceiptFence: (action) => action(),
      },
      runtimeRegistry: new Proxy(
        {} as Parameters<typeof composeLocalRuntimeManagement>[0]['runtimeRegistry'],
        {
          get() {
            throw new Error('composition must not read the registry')
          },
        },
      ),
      runtimeTests: { reconcileDurableIntents: async () => undefined },
      smoke(targets) {
        received.push(targets)
        return { run: async () => ({ ok: false }) as never }
      },
    })
    expect(received).toHaveLength(1)
    const targets = received[0] as { capture?: unknown; runtimeBinding?: unknown }
    expect(typeof targets.capture).toBe('function')
    expect(typeof targets.runtimeBinding).toBe('function')
    expect(Object.keys(management).sort()).toEqual([
      'configuration',
      'models',
      'observations',
      'runtimes',
    ])
  })
})
