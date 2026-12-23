// RFC-317 T58 · findings NK-02 —— 边界提升表的穷尽性与「未知 wrapper 不得借身份」。
//
// 改造前 `promotedSourceForWrapper` 是一条 if-chain 加**隐式默认**（末尾裸 return null），
// 而它所在的模块自称「唯一的结构预言」。加第四种 wrapper kind 会静默落进那个默认，
// 表现为「这个 wrapper 的所有内层端口都过不了边界」——不是任何一处编译错误。
//
// 另一半：两处失败返回把 `'wrapper-git'` 当占位符用
// （`wrapper?.kind ?? 'wrapper-git'` 与直接写死），而该字段**原样**渲染进用户可见诊断
// （workflow.validator.ts ×3、scheduler.ts ×1）。于是一条「这个父节点根本不是 wrapper」
// 的错误，会告诉用户问题出在一个 git wrapper 上。

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { WRAPPER_NODE_KINDS } from '../src/schemas/workflow'
import { describeWrapperKind } from '../src/workflowScope'
import { blindClauses, brokenPlaces, type PlacedLock } from './helpers/sourceLock'

const read = (path: string): string =>
  readFileSync(resolve(import.meta.dir, '..', 'src', path), 'utf8')

const LOCKS = {
  // `satisfies Record<…>` 保证的是编译期：漏一个 kind 是编译错误。`wrapper-git` 那条也写成显式的 `() => null`——它此前是“掉进
  // 默认分支”，与“设计上就不暴露内层端口”在代码里长得一模一样。
  promoters: {
    at: 'workflowScope.ts',
    says: ['} as const satisfies Record<(typeof WRAPPER_NODE_KINDS)[number]'],
    // 注释里提到那个名字是允许的；这里只禁**赋值**形态。
    never: ["wrapperKind: 'wrapper-git'", "wrapperKind: wrapper?.kind ?? 'wrapper-git'"],
  },
} satisfies Record<string, PlacedLock>

describe('RFC-317 T58 —— 提升表对 WrapperKind 穷尽，未知 wrapper 不借用 git 的身份', () => {
  test('表由类型约束穷尽，两处失败返回不写死 wrapper-git', () => {
    expect(brokenPlaces(read, LOCKS)).toEqual([])
  })

  test('负对照：违反任一条的源码会被认出', () => {
    expect(blindClauses(LOCKS)).toEqual([])
  })

  test('`describeWrapperKind(null)` 说通名，不说 wrapper-git', () => {
    expect(describeWrapperKind(null)).toBe('wrapper')
    expect(describeWrapperKind(null)).not.toBe('wrapper-git')
  })

  test('已知 kind 原样返回（渲染器不改写真实身份）', () => {
    for (const kind of WRAPPER_NODE_KINDS) {
      expect(describeWrapperKind(kind)).toBe(kind)
    }
  })
})
