// RFC-516 — 在线状态登记表、OIDC 投影收敛与员工案例操作宿主（RFC-294 S10）。
//
// 行为：在线状态登记表只为会话来源开连接、释放幂等、关停释放全部；投影收敛逐行同步、移除缺失的提供方；员工案例操作宿主的核对。
// 位置与模块根的形状由一般规则管（rfc515-composition-assembly-only、RFC-376 的分层门）。
import { describe, expect, test } from 'bun:test'

import { RuntimePresenceConnections } from '@/modules/identity-access/application/runtimePresenceConnections'
import { requireEmployeeCaseWorkspaceOperations } from '@/modules/source-control/application/employeeCaseWorkspace'
import {
  buildRepositoryTransportConnectionProjection,
  reconcileRepositoryTransportConnectionProjections,
} from '@/modules/source-control/application/repositoryTransportConnectionProjection'

describe('RFC-516 ④ 行为', () => {
  test('在线状态登记表：只为会话来源开连接；释放幂等；关停释放全部活着的连接', () => {
    const calls: string[] = []
    const direct = {
      legacyProjectionForAuthority: (authority: {
        readonly source: string
        readonly userId: string
      }) => authority,
    }
    const tracker = {
      opened: (userId: string) => void calls.push(`opened ${userId}`),
      closed: (userId: string) => void calls.push(`closed ${userId}`),
    }
    const connections = new RuntimePresenceConnections(direct as never, tracker as never)
    expect(connections.open({ source: 'pat', userId: 'u0' } as never)).toBeNull()
    const first = connections.open({ source: 'session', userId: 'u1' } as never)!
    connections.open({ source: 'session', userId: 'u2' } as never)
    first.release()
    first.release()
    connections.shutdown()
    connections.shutdown()
    expect(calls).toEqual(['opened u1', 'opened u2', 'closed u1', 'closed u2'])
  })

  test('投影收敛：逐行同步，移除没有配置行的提供方', async () => {
    const row = {
      provider: 'gitlab',
      connectionGeneration: 'generation-1',
      baseUrl: 'https://gitlab.example.com',
      rejectUnauthorized: true,
      repositoryUrlPrefixesJson: '[]',
      transportMappingsJson: '[]',
      tokenEnc: 'enc',
      tokenHint: 'hint',
      lastTestJson: null,
      updatedAt: 1,
      updatedBy: null,
    } as const
    const calls: unknown[] = []
    await reconcileRepositoryTransportConnectionProjections(
      { listConfiguredConnections: async () => [row] } as never,
      {
        synchronize: async (input) => void calls.push(['synchronize', input]),
        removeConnection: async (provider) => (calls.push(['remove', provider]), true),
      },
    )
    expect(calls).toEqual([
      ['synchronize', buildRepositoryTransportConnectionProjection(row)],
      ['remove', 'github'],
    ])
  })

  // RFC-729: the case-root discard had no production caller and left the operations with its command.
  test('员工案例操作宿主：操作齐全时放行，缺操作或操作为空时抛原文错误', () => {
    const operations = Object.fromEntries(
      [
        'materialize',
        'rematerialize',
        'settle',
        'fetchRemoteHead',
        'checkpoint',
        'restore',
        'resolveBaseline',
        'importCommit',
      ].map((name) => [name, () => undefined]),
    )
    expect(() => requireEmployeeCaseWorkspaceOperations({ operations } as never)).not.toThrow()
    const { importCommit: _importCommit, ...missing } = operations
    for (const host of [{ operations: missing }, { operations: null }])
      expect(() => requireEmployeeCaseWorkspaceOperations(host as never)).toThrow(
        new Error('employee-case-workspace-effects-incomplete'),
      )
  })
})
