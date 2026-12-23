// RFC-519 — 托管技能工件、备用实例与写入围栏（RFC-294 S10）。
//
// 行为：托管技能工件的引用校验与旧工件拒绝；没拿到围栏的备用实例跳过收敛；写入围栏在执行权失效时抛错、在手时交出租约。
// 位置与组合文件的形状由一般规则管（rfc515-composition-assembly-only、RFC-376 的分层门）。
import { describe, expect, test } from 'bun:test'

import { createHostedIntentArtifactContent } from '@/modules/intent/infrastructure/crewstation/intentArtifactContent'
import { reconcileWhenFenceHeld } from '@/modules/resource-catalog/infrastructure/crewstation/mcpDiagnosticsEffects'
import { createHostedMutationFence } from '@/modules/system-operations/infrastructure/crewstation/deploymentDatabase'
import {
  HostedExecutionLeaseLostError,
  hostedLeaseOf,
} from '@/modules/system-operations/infrastructure/hostedExecutionControl'

describe('RFC-519 ④ 行为', () => {
  test('托管技能工件：暂存引用相符才交给工件属主，不符抛原错误；旧工件要先迁移；插件读写照传', async () => {
    const calls: unknown[] = []
    const resources = {
      pluginArtifacts: 'plugins',
      skillArtifacts: 'skills',
      stageSkillReference: (value: { skillId: string; operationId: string; version: number }) =>
        `stage:${value.skillId}:${value.operationId}:${value.version}`,
      pluginExists: async (reference: string) => (calls.push(['exists', reference]), true),
      discardPlugin: async (reference: string) => void calls.push(['discardPlugin', reference]),
      publishSkill: async (value: unknown) => void calls.push(['publishSkill', value]),
      discardSkill: async (value: unknown) => void calls.push(['discardSkill', value]),
    }
    const content = createHostedIntentArtifactContent(resources as never)
    const staged = {
      kind: 'skill-stage',
      skillId: 's1',
      operationId: 'op1',
      version: 1,
      stagingDirectory: 'stage:s1:op1:1',
    }
    await content.publishSkill({ artifact: staged, version: 1 } as never)
    await content.discardSkill({ artifact: staged, version: 1 } as never)
    expect(await content.pluginExists('plugin-1' as never)).toBe(true)
    await content.discardPlugin('plugin-2' as never)
    expect(calls).toEqual([
      ['publishSkill', { skillId: 's1', operationId: 'op1', version: 1 }],
      ['discardSkill', { skillId: 's1', operationId: 'op1', version: 1 }],
      ['exists', 'plugin-1'],
      ['discardPlugin', 'plugin-2'],
    ])
    await expect(
      content.publishSkill({
        artifact: { ...staged, stagingDirectory: 'elsewhere' },
        version: 1,
      } as never),
    ).rejects.toThrow('hosted-intent-skill-reference-mismatch')
    await expect(content.discardSkill({ artifact: staged, version: 2 } as never)).rejects.toThrow(
      'hosted-intent-skill-reference-mismatch',
    )
    expect(() => (content.discardLegacy as (...args: never[]) => unknown)()).toThrow(
      'hosted-intent-legacy-artifact-requires-migration',
    )
    expect(calls).toHaveLength(4)
  })

  test('没拿到围栏的备用实例跳过持久意图收敛，拿到后照常收敛', async () => {
    let held = false
    const calls: string[] = []
    const fence = {
      current() {
        if (!held) throw new Error('standby')
        return 'lease'
      },
    }
    const reconcile = reconcileWhenFenceHeld(
      fence as never,
      async () => void calls.push('reconcile'),
    )
    await reconcile()
    expect(calls).toEqual([])
    held = true
    await reconcile()
    expect(calls).toEqual(['reconcile'])
  })

  test('写入围栏：执行权不在手时抛原错误，在手时交出租约；持有校验照传', () => {
    let state: { kind: string; fence?: { epoch: number; token: string } } = { kind: 'standby' }
    const asserted: unknown[] = []
    const fence = createHostedMutationFence(
      { current: () => state } as never,
      { assertHeld: (tx: unknown, lease: unknown) => void asserted.push([tx, lease]) } as never,
    )
    expect(() => fence.current()).toThrow(HostedExecutionLeaseLostError)
    expect(() => fence.current()).toThrow('(standby)')
    state = { kind: 'active', fence: { epoch: 3, token: 'holder/lease' } }
    expect(fence.current()).toEqual(hostedLeaseOf(state.fence as never))
    fence.assertHeld('tx' as never, 'lease' as never)
    expect(asserted).toEqual([['tx', 'lease']])
  })
})
