// RFC-553 — 融合启动人的投影（RFC-294 S9 第九步）。
//
// 行为：session 映成 manual，PAT 与 daemon 映成 api（与 task-execution 根启动用的是同一个函数）。
// knowledge-evolution 只经 public 取 task-execution 由 RFC-376 的跨模块门管。
import { describe, expect, test } from 'bun:test'
import { directTaskInitiatorFromActorSource } from '@/modules/task-execution/composition'

describe('RFC-553 —— 绑定的投影（行为）', () => {
  test('session → manual，PAT / daemon → api', () => {
    expect(directTaskInitiatorFromActorSource('session')).toBe('manual')
    expect(directTaskInitiatorFromActorSource('pat')).toBe('api')
    expect(directTaskInitiatorFromActorSource('daemon')).toBe('api')
  })
})
