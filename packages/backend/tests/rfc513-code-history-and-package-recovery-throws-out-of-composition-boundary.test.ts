// RFC-513 — 资源包维护的互斥核对（RFC-294 S10）。
//
// 行为：两项都给时抛原文错误，其余情形放行。位置与组合文件的形状由一般规则管（rfc515-composition-assembly-only、RFC-376 的分层门）。
import { describe, expect, test } from 'bun:test'
import { requireExclusiveRecoverySelection } from '@/modules/resource-catalog/application/resourcePackageMaintenance'

describe('RFC-513 ④ 行为', () => {
  test('互斥核对：两项都给时抛原文错误；产物端口为空、缺省或只给其一时放行', () => {
    const artifacts = { recover: async () => undefined } as never
    const recoveryEffectsFactory = { bind: () => undefined } as never
    expect(() => requireExclusiveRecoverySelection({ artifacts, recoveryEffectsFactory })).toThrow(
      new Error('resource-package-recovery-selections-conflict'),
    )
    for (const input of [
      { artifacts: null as never, recoveryEffectsFactory },
      { recoveryEffectsFactory },
      { artifacts },
      {},
    ])
      expect(() => requireExclusiveRecoverySelection(input)).not.toThrow()
  })
})
