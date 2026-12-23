// RFC-555 — Mission 续接（RFC-294 S9 第十步）。
//
// 行为：adapter 不碰数据库，拿一个内存里的 Mission 存储就能续接（匹配、唤醒判定与唤醒提示）。
// 只有指定的 adapter 取 integration 的 required-ports 由 RFC-376 的跨模块门管。
import { describe, expect, test } from 'bun:test'

import { missionCodeHostEventContinuation } from '../src/modules/development-automation/application/adapters/integration-adapter'

describe('RFC-555 —— adapter 不碰数据库', () => {
  type Store = Parameters<typeof missionCodeHostEventContinuation>[0]
  function memoryStore(
    claim: { state: string; missionId: string } | null,
    terminalKind: string | null,
  ) {
    const hints: unknown[] = []
    const store = {
      findMrClaim: () => (claim === null ? null : { id: 'claim-1', ...claim }),
      getMission: (id: string) =>
        claim !== null && id === claim.missionId ? { id, terminalKind } : null,
      recordWakeHint: (input: unknown) => {
        hints.push(input)
      },
    } as unknown as Store
    return { store, hints }
  }
  const mr = { provider: 'gitlab-main', repoPath: 'group/repo', mrIid: '7' }

  test('不认识的 MR 不续接；active claim 续接到它的 Mission', async () => {
    expect(
      await missionCodeHostEventContinuation(memoryStore(null, null).store).match(mr),
    ).toBeNull()
    expect(
      await missionCodeHostEventContinuation(
        memoryStore({ state: 'active', missionId: 'm-1' }, null).store,
      ).match(mr),
    ).toEqual({
      continuationRef: 'm-1',
      definitionRevision: 'claim-1',
      displayName: { 'zh-CN': '继续开发任务 m-1', 'en-US': 'Continue development mission m-1' },
    })
  })

  test('released claim 只有 closed-unmerged 的 Mission 续接（reopen 信号）', async () => {
    const released = (kind: string | null) =>
      missionCodeHostEventContinuation(
        memoryStore({ state: 'released', missionId: 'm-2' }, kind).store,
      ).match(mr)
    expect(await released('merged')).toBeNull()
    expect((await released('closed-unmerged'))?.continuationRef).toBe('m-2')
  })

  test('consume 记一条按投递去重的 webhook 唤醒提示', async () => {
    const { store, hints } = memoryStore({ state: 'active', missionId: 'm-3' }, null)
    await missionCodeHostEventContinuation(store).consume({
      continuationRef: 'm-3',
      eventDeliveryId: 'delivery-9',
      occurredAt: 1_700_000_000_000,
    })
    expect(hints).toHaveLength(1)
    expect(hints[0]).toMatchObject({
      missionId: 'm-3',
      source: 'webhook',
      deliveryKey: 'event-center:delivery-9',
      now: 1_700_000_000_000,
    })
  })
})
