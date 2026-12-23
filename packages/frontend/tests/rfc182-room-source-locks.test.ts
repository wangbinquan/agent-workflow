// RFC-182 —— 工作组房间里行为用例看不见的三处接线（design §6.6）。jsdom 没有真实滚动高度，抽屉内部的历史归并又跨 tab：
//   1. 跑完即消失的合成活跃行已被持久回合卡取代，不得回来；
//   2. 抽屉的 runs 按成员过滤（否则串进别的成员的回合，D7），且总含选中的那一次；
//   3. 日志滚动时更新「在不在底部」，并给出回到最新的浮标。
// 有条件贴底那一半由 `workgroup-room.test.tsx` 的 RFC-229 用例看住（RFC-735 拆掉条件即红）。
import { describe, expect, test } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { blindClauses, brokenPlaces, type PlacedLock } from '../../shared/tests/helpers/sourceLock'

const LOCKS = {
  drawer: {
    at: 'WorkgroupRoom.tsx',
    never: ['streamActiveExecutions', 'wg-active-executions'],
    order: ['ids.add(drawerRunId)', 'runs={drawerRuns}'],
  },
  log: {
    at: 'RoomTimeline.tsx',
    never: ['streamActiveExecutions', 'wg-active-executions'],
    says: ['onScroll={onLogScroll}', 'workgroup-room__jump', 'el.scrollTop = el.scrollHeight'],
  },
} satisfies Record<string, PlacedLock>

describe('RFC-182 源级锁', () => {
  test('活跃行、抽屉作用域与滚动锚定', () => {
    const read = (file: string) =>
      readFileSync(resolve(__dirname, '../src/components/workgroup/room', file), 'utf8')
    expect(brokenPlaces(read, LOCKS)).toEqual([])
  })

  test('negative control: a source that breaks a clause is seen', () => {
    expect(blindClauses(LOCKS)).toEqual([])
  })
})
