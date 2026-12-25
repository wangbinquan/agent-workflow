// RFC-239 T5 — ChangeNarrative schema: lenient on model-authored collections
// (malformed group / reading-order entries are DROPPED, not fatal), strict on
// the overview (a narrative without one has nothing to render and must reject
// so the service never persists a husk).

import { describe, expect, test } from 'bun:test'
import { changeNarrativeSchema, changeNarrativeStatusSchema } from '../src/schemas/changeNarrative'

const BASE = {
  version: 1,
  overview: '新增贪吃蛇游戏的完整实现,UI 与引擎分层清晰。',
  groups: [{ key: 'repo:main/mod:ui', summary: 'Swing 绘制层:窗口、菜单与画布渲染。' }],
  readingOrder: [{ ref: 'src/snakegame/SnakeGame.java', why: '程序入口,先看装配。' }],
  generatedAt: 1_788_200_000_000,
  inputDigest: 'deadbeefdeadbeef',
}

describe('RFC-239 change narrative schema', () => {
  test('well-formed document round-trips', () => {
    const n = changeNarrativeSchema.parse(BASE)
    expect(n.groups).toHaveLength(1)
    expect(n.readingOrder[0]?.ref).toBe('src/snakegame/SnakeGame.java')
  })

  test('malformed group/readingOrder entries are dropped, valid ones kept', () => {
    const n = changeNarrativeSchema.parse({
      ...BASE,
      groups: [
        { key: 'docs', summary: '文档组说明。' },
        { key: '', summary: 'bad: empty key' },
        { summary: 'bad: no key' },
        'not-an-object',
        42,
      ],
      readingOrder: [{ ref: 'docs', why: '先读文档。' }, { ref: 'x' }, null],
    })
    expect(n.groups).toEqual([{ key: 'docs', summary: '文档组说明。' }])
    expect(n.readingOrder).toEqual([{ ref: 'docs', why: '先读文档。' }])
  })

  test('missing/empty overview rejects; unknown extra fields are tolerated', () => {
    expect(() => changeNarrativeSchema.parse({ ...BASE, overview: '' })).toThrow()
    const { overview: _drop, ...rest } = BASE
    expect(() => changeNarrativeSchema.parse(rest)).toThrow()
    const n = changeNarrativeSchema.parse({ ...BASE, futureField: 'ignored' })
    expect(n.overview).toBe(BASE.overview)
  })

  // RFC-731: a stored record, not an in-memory flag — every outcome has its own arm. Compared whole: zod drops an
  // undeclared key, so comparing `status` alone would stay green without `lastAttempt`.
  test('status union parses every arm and rejects unknown status', () => {
    const arms = [
      { status: 'ready', narrative: BASE },
      {
        status: 'ready',
        narrative: BASE,
        lastAttempt: { outcome: 'failed', code: 'narrative-run-timeout', message: 'x', at: 2 },
      },
      { status: 'ready', narrative: BASE, lastAttempt: { outcome: 'interrupted', at: 2 } },
      { status: 'ready', narrative: BASE, lastAttempt: { outcome: 'canceled', at: 2 } },
      { status: 'generating', startedAt: 1 },
      { status: 'generating', startedAt: 1, narrative: BASE },
      { status: 'failed', code: 'narrative-run-failed', message: 'x', at: 2 },
      { status: 'interrupted', at: 2 },
      { status: 'canceled', at: 2 },
    ]
    for (const arm of arms) expect<unknown>(changeNarrativeStatusSchema.parse(arm)).toEqual(arm)
  })

  test('a failure without its code or time, and an unknown status or outcome, are rejected', () => {
    for (const bad of [
      { status: 'failed', message: 'x' },
      { status: 'failed', code: 'narrative-failed', message: 'x' },
      { status: 'interrupted' },
      { status: 'ready', narrative: BASE, lastAttempt: { outcome: 'failed', at: 2 } },
      { status: 'ready', narrative: BASE, lastAttempt: { outcome: 'done', at: 2 } },
      { status: 'other' },
    ]) {
      expect(() => changeNarrativeStatusSchema.parse(bad)).toThrow()
    }
  })

  // One field missing at a time, from an answer that is otherwise accepted: with two missing, one required field hides
  // that the other became optional.
  const COMPLETE = {
    failed: { code: 'narrative-failed', message: 'x', at: 2 },
    interrupted: { at: 2 },
    canceled: { at: 2 },
  }
  test.each([
    ['failed', 'code'],
    ['failed', 'message'],
    ['failed', 'at'],
    ['interrupted', 'at'],
    ['canceled', 'at'],
  ] as const)('%s without its %s is rejected, by itself and as the last attempt', (kind, field) => {
    const byItself = { status: kind, ...COMPLETE[kind] }
    const lastAttempt = { outcome: kind, ...COMPLETE[kind] }
    const accepts = (value: unknown): boolean =>
      changeNarrativeStatusSchema.safeParse(value).success
    const without = (value: object): object =>
      Object.fromEntries(Object.entries(value).filter(([key]) => key !== field))

    expect(accepts(byItself)).toBe(true)
    expect(accepts(without(byItself))).toBe(false)
    expect(accepts({ status: 'ready', narrative: BASE, lastAttempt })).toBe(true)
    expect(accepts({ status: 'ready', narrative: BASE, lastAttempt: without(lastAttempt) })).toBe(
      false,
    )
  })
})
