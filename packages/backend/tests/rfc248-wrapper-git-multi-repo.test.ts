// RFC-248 PR-4 T28 —— wrapper-git 的多仓形态（D9）。
//
// 设计门二轮 H4 更正了这块的设计：`git_diff` 端口**从来不是完整 patch**，
// 它是 `list<path<*>>`（`shared/src/nodePorts.ts:188`，`scheduler.ts` 的注释亦
// 写明「newline-joined file paths」）。初稿写的「每仓一段拼接的 patch」照做会让
// 下游 wrapper-fanout 把 `# === Repo:` 标记行和补丁行当成文件路径。
//
// 正确契约：逐仓 `gitChangedFiles`，各自的路径用该成员的**挂载路径**前缀化后
// 合并成一个路径列表。这样：
//   - 端口类型不变，下游 fanout 一行不用改；
//   - 分片天然带仓归属（两个仓的同名文件不再撞成一个 shard_key）；
//   - agent 拿到 `vendor/sdk/lib/x.rs`，`cd` 过去就到位。
//
// 逐仓比较、只读过滤与前缀合并由 `rfc413-port-bindings.test.ts` 对生产实现断言（RFC-735 前本文件测的是写在测试里的一份
// 复刻）；这里只留进度载荷的逐仓字段与向后兼容。

import { describe, expect, test } from 'bun:test'
import { WrapperProgressSchema } from '@/modules/task-execution/domain/wrapperProgress'

describe('T28 —— WrapperProgress 的逐仓字段与向后兼容', () => {
  test('新增的 baselines / preDirtyByRepo 被 schema 接受', () => {
    const parsed = WrapperProgressSchema.parse({
      kind: 'git',
      baseline: 'abc',
      preDirty: { 'a.ts': 'h1' },
      baselines: { '': 'abc', 'vendor/sdk': 'def' },
      preDirtyByRepo: { '': { 'a.ts': 'h1' }, 'vendor/sdk': {} },
      phase: 'inner-running',
    })
    expect(parsed.baselines?.['vendor/sdk']).toBe('def')
    expect(parsed.preDirtyByRepo?.['']?.['a.ts']).toBe('h1')
  })

  test('RFC-248 之前的 payload（只有标量）仍能解析——升级期跑在半路的包裹器不能炸', () => {
    const parsed = WrapperProgressSchema.parse({
      kind: 'git',
      baseline: 'abc',
      preDirty: { 'a.ts': 'h1' },
      phase: 'inner-running',
    })
    expect(parsed.baseline).toBe('abc')
    expect(parsed.baselines).toBeUndefined()
    // 调用方据此回落成 `{ '': baseline }`——单仓的挂载路径正好是空串，
    // 两种形态天然对齐（见 scheduler.ts 的 resume 分支）。
    const fallback = parsed.baselines ?? { '': parsed.baseline }
    expect(fallback['']).toBe('abc')
  })

  test('标量字段仍是必留的——既有遥测与老 payload resume 都读它', () => {
    // 翻新成 map-only 会让升级瞬间跑在半路的包裹器读不到基线、把整棵工作树
    // 当成新增。这条锁住「标量不许删」这个决定。
    const shape = WrapperProgressSchema.parse({ kind: 'git', baseline: 'x', phase: 'awaiting' })
    expect(shape.baseline).toBe('x')
  })
})
