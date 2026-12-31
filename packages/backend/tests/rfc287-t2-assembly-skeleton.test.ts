// RFC-287 T2 —— 装配骨架的单元测试。
//
// 三轮设计门在同一批契约上反复翻车，所以这里逐条钉死最容易搞错的：
//   ① settle 只在窗口正常走完时执行——任何 skip / disposition / catch-all 产出的
//      结果直接成为装配结果；
//   ② finally 里释放许可**先于**清理 iso，且释放按逆序（RFC-208 事故）；
//   ③ persistBase 相位按线声明：'in-setup' 抛出→走 onIsoSetupFailure；
//      'in-window' 抛出→经 finally 释放后继续传播；
//   ④ 线级 catch-all 逐线不同，'rethrow' 保持抛出直穿；
//   ⑤ merge 抛出的默认处置=保留 iso + 标记合并失败 + 按失败 settle。

import { describe, expect, test } from 'bun:test'
import {
  runAssembly,
  type AssemblySpec,
  type IsoLike,
  type PoolLike,
} from '../src/modules/task-execution/engine/kernel/assembly'

const silentLog = { warn: () => {}, info: () => {}, error: () => {}, debug: () => {} } as never
/** 合并没有做成、也没有失败时，本线各自的结果。 */
const ENDS = {
  onInterrupted: () => 'interrupted',
  onHeldUp: (detail: string) => `held up: ${detail}`,
}

/** 记录事件序的测试脚手架。 */
function makeSpec(over: Partial<AssemblySpec<{ id: string }, string, string>> = {}) {
  const events: string[] = []
  const pool = (name: string): PoolLike => ({
    acquire: async () => {
      events.push(`acquire:${name}`)
      return () => events.push(`release:${name}`)
    },
  })
  const handle: IsoLike = { passthrough: false }
  const spec: AssemblySpec<{ id: string }, string, string> = {
    pools: [pool('a'), pool('b')],
    iso: {
      create: async () => {
        events.push('iso:create')
        return handle
      },
      persistBase: 'in-window',
      persist: async () => {
        events.push('iso:persist')
      },
    },
    spawn: async () => {
      events.push('spawn')
      return 'done'
    },
    mergePhase: () => 'merge',
    mergeBack: {
      run: async () => {
        events.push('merge')
        // RFC-287 T3 把返回类型从 `{kind:'ok'}` 收窄为真实原语的
        // `merged | conflict-human`，本夹具未同步（该 commit 未触及本文件）。
        // 这里补成功路径的 `merged`，只为让 HEAD 自洽——夹具意图与归属不变。
        return { kind: 'merged' as const }
      },
      ...ENDS,
    },
    onIsoSetupFailure: () => 'iso-setup-failed',
    markMergeFailed: async () => {
      events.push('markMergeFailed')
    },
    discardIso: async () => {
      events.push('discard')
    },
    settle: async () => {
      events.push('settle')
      return 'settled'
    },
    log: silentLog,
    ...over,
  }
  return { spec, events }
}

describe('RFC-287 T2 — 装配骨架', () => {
  test('正常路径：许可→物化→spawn→合并→settle，finally 释放逆序后清理', async () => {
    const { spec, events } = makeSpec()
    expect(await runAssembly({ id: 't' }, spec)).toBe('settled')
    expect(events).toEqual([
      'acquire:a',
      'acquire:b',
      'iso:create',
      'iso:persist',
      'spawn',
      'merge',
      'settle',
      'release:b', // ② 逆序
      'release:a',
      'discard', // ② 释放先于清理
    ])
  })

  test('① 跳合并且短路产出：settle 不执行', async () => {
    const { spec, events } = makeSpec({
      mergePhase: () => ({ skip: 'park', keep: true, then: { produce: async () => 'parked' } }),
    })
    expect(await runAssembly({ id: 't' }, spec)).toBe('parked')
    expect(events).not.toContain('settle')
    expect(events).not.toContain('merge')
    expect(events).not.toContain('discard') // keep=true ⇒ 不清理
  })

  test('① 跳合并但 then=settle：settle 仍执行，keep 生效', async () => {
    const { spec, events } = makeSpec({
      mergePhase: () => ({ skip: 'not-done', keep: false, then: 'settle' }),
    })
    expect(await runAssembly({ id: 't' }, spec)).toBe('settled')
    expect(events).toContain('settle')
    expect(events).not.toContain('merge')
    expect(events).toContain('discard') // keep=false ⇒ 清理
  })

  test('⑤ merge 抛出的默认处置：保留 iso + 标记合并失败 + 按失败 settle', async () => {
    const { spec, events } = makeSpec({
      mergeBack: {
        run: async () => {
          throw new Error('merge boom')
        },
        ...ENDS,
      },
    })
    expect(await runAssembly({ id: 't' }, spec)).toBe('settled')
    expect(events).toContain('markMergeFailed')
    expect(events).not.toContain('discard') // 默认 keep
  })

  test('⑤ 覆写 onThrow=rethrow：保持 L1 的重抛语义，且 keep 由覆写决定', async () => {
    const { spec, events } = makeSpec({
      mergeBack: {
        run: async () => {
          throw new Error('boom')
        },
        ...ENDS,
        disposition: { onThrow: () => ({ keep: true, then: 'rethrow' }) },
      },
    })
    await expect(runAssembly({ id: 't' }, spec)).rejects.toThrow('boom')
    expect(events).not.toContain('discard')
    expect(events).not.toContain('markMergeFailed') // 覆写后不走默认
  })

  test('conflict-human 默认：keep + settle；覆写可改为 abandon 形态', async () => {
    const base = {
      run: async () => ({ kind: 'conflict-human' as const, detail: 'x' }),
      ...ENDS,
    }
    const d = makeSpec({ mergeBack: base })
    expect(await runAssembly({ id: 't' }, d.spec)).toBe('settled')
    expect(d.events).not.toContain('discard')

    const o = makeSpec({
      mergeBack: {
        ...base,
        disposition: { onConflictHuman: () => ({ keep: false, produce: async () => 'abandoned' }) },
      },
    })
    expect(await runAssembly({ id: 't' }, o.spec)).toBe('abandoned')
    expect(o.events).toContain('discard') // keep=false
  })

  test('合并代理随 daemon 停下：保留 iso，直接用本线的“被停止”结果，不标合并失败、不 settle', async () => {
    const { spec, events } = makeSpec({
      mergeBack: {
        run: async () => ({ kind: 'interrupted' as const }),
        ...ENDS,
        disposition: {
          onConflictHuman: () => ({ keep: false, produce: async () => 'conflict' }),
          onThrow: () => ({ keep: false, then: 'rethrow' }),
        },
      },
    })
    expect(await runAssembly({ id: 't' }, spec)).toBe('interrupted')
    expect(events).not.toContain('discard')
    expect(events).not.toContain('markMergeFailed')
    expect(events).not.toContain('settle')
  })

  test('目录锁到这一趟结束（先前一次合并中断了）：保留 iso，直接用本线的结果，不标合并失败、不 settle', async () => {
    const { spec, events } = makeSpec({
      mergeBack: {
        run: async () => ({ kind: 'held-up' as const, detail: 'locked' }),
        ...ENDS,
        disposition: {
          onConflictHuman: () => ({ keep: false, produce: async () => 'conflict' }),
          onThrow: () => ({ keep: false, then: 'rethrow' }),
        },
      },
    })
    expect(await runAssembly({ id: 't' }, spec)).toBe('held up: locked')
    expect(events).not.toContain('discard')
    expect(events).not.toContain('markMergeFailed')
    expect(events).not.toContain('settle')
  })

  test('③ persistBase=in-setup：落基线抛出走 onIsoSetupFailure', async () => {
    const { spec, events } = makeSpec({
      iso: {
        create: async () => ({ passthrough: false }),
        persistBase: 'in-setup',
        persist: async () => {
          throw new Error('persist boom')
        },
      },
    })
    expect(await runAssembly({ id: 't' }, spec)).toBe('iso-setup-failed')
    expect(events).not.toContain('spawn')
  })

  test('③ persistBase=in-window：落基线抛出继续传播（不吞成 iso-setup-failed）', async () => {
    const { spec } = makeSpec({
      iso: {
        create: async () => ({ passthrough: false }),
        persistBase: 'in-window',
        persist: async () => {
          throw new Error('persist boom')
        },
      },
    })
    await expect(runAssembly({ id: 't' }, spec)).rejects.toThrow('persist boom')
  })

  test('④ 线级 catch-all 产出结果；未声明则抛出直穿', async () => {
    const caught = makeSpec({
      spawn: async () => {
        throw new Error('spawn boom')
      },
      onUnhandledThrow: () => 'caught',
    })
    expect(await runAssembly({ id: 't' }, caught.spec)).toBe('caught')
    expect(caught.events).not.toContain('settle')

    const bare = makeSpec({
      spawn: async () => {
        throw new Error('spawn boom')
      },
    })
    await expect(runAssembly({ id: 't' }, bare.spec)).rejects.toThrow('spawn boom')
  })

  test('⑥ keepFromOutcome 置真则 keep 恒真，且**不被后续相位下调**', async () => {
    // 现状四条线的 processUnreaped ⇒ keep：旧 child 可能还活着，此时清理 iso 会让
    // 新会话重试在同一棵工作树里造出两个写者。迁移时只搬 mergePhase 会静默丢掉它。
    const { spec, events } = makeSpec({
      keepFromOutcome: () => true,
      // 相位显式说 keep=false —— 仍不得下调。
      mergePhase: () => ({ skip: 'not-done', keep: false, then: 'settle' }),
    })
    expect(await runAssembly({ id: 't' }, spec)).toBe('settled')
    expect(events).not.toContain('discard')
  })

  test('⑥ keepFromOutcome 置真时，即便走覆写产出也不清理', async () => {
    const { spec, events } = makeSpec({
      keepFromOutcome: () => true,
      mergeBack: {
        run: async () => ({ kind: 'conflict-human' as const, detail: 'x' }),
        ...ENDS,
        disposition: { onConflictHuman: () => ({ keep: false, produce: async () => 'abandoned' }) },
      },
    })
    expect(await runAssembly({ id: 't' }, spec)).toBe('abandoned')
    expect(events).not.toContain('discard')
  })

  // ---------------------------------------------------------------------------
  // 模式 B（跨 attempt 窗口）——T5b 补。要害是两条线的 iso 处置**相反**，
  // 统一任一方都是行为变更：agent 线跨 attempt 保住同一棵（同会话续跑要它），
  // 脚本线每次换新树（否则上次的文件写入与这次叠加）。
  // ---------------------------------------------------------------------------
  test('模式 B：窗口内多次 spawn，许可与 iso 只取一次', async () => {
    let spawns = 0
    const { spec, events } = makeSpec({
      spawn: async () => {
        spawns++
        events.push(`spawn#${spawns}`)
        return spawns < 3 ? 'retryable' : 'done'
      },
      retryPolicy: {
        shouldRetry: (o) => o === 'retryable',
        isoOnRetry: { keepIf: () => true },
        onIsoRecreateFailure: () => 'recreate-failed',
        onNextAttempt: async (n) => {
          events.push(`nextAttempt#${n}`)
        },
      },
    })
    expect(await runAssembly({ id: 't' }, spec)).toBe('settled')
    expect(spawns).toBe(3)
    // 许可只取一次、iso 只建一次（keepIf 恒真 ⇒ 不换树）——这正是 agent 线的形态。
    expect(events.filter((e) => e === 'acquire:a')).toHaveLength(1)
    expect(events.filter((e) => e === 'iso:create')).toHaveLength(1)
    expect(events.filter((e) => e === 'discard')).toHaveLength(1) // 只有收尾那次
  })

  // T7 前置：agent 线的留树判据是 RFC-042 同会话续跑决策，需要**异步 DB 读**
  // （上一次 attempt 的 text 事件计数 + port 校验失败记录），同步 keepIf 接不住。
  // 而那条决策还要被 onNextAttempt（铸行带不带 envelopeNonce / 写哪种审计事件）与
  // spawn（发不发续跑短提示、带不带 resumeSessionId）各读一次——agent 线把它 memo
  // 进闭包，因此**每次重试内的调用序是契约**：keepIf →〔换树〕→ onNextAttempt → spawn。
  // 序一旦变动，那三处会读到上一轮的决策：静默错，且只在重试路径上现形。
  test('模式 B：keepIf 可异步，且每次重试的调用序是 keepIf → onNextAttempt → spawn', async () => {
    let spawns = 0
    const { spec, events } = makeSpec({
      spawn: async () => {
        spawns++
        events.push(`spawn#${spawns}`)
        return spawns < 3 ? 'retryable' : 'done'
      },
      retryPolicy: {
        shouldRetry: (o: string) => o === 'retryable',
        isoOnRetry: {
          keepIf: async () => {
            await Promise.resolve()
            events.push('keepIf')
            return true
          },
        },
        onIsoRecreateFailure: () => 'recreate-failed',
        onNextAttempt: async (n: number) => {
          events.push(`nextAttempt#${n}`)
        },
      },
    })
    expect(await runAssembly({ id: 't' }, spec)).toBe('settled')
    // 异步 keepIf 被 await：返回 true ⇒ 不换树（只有收尾那一次 discard）。
    expect(events.filter((e) => e === 'iso:create')).toHaveLength(1)
    expect(events.filter((e) => e === 'discard')).toHaveLength(1)
    // 逐轮序：第 1 轮无重试前奏；第 2/3 轮必须严格 keepIf → nextAttempt → spawn。
    const seq = events.filter(
      (e) => e === 'keepIf' || e.startsWith('nextAttempt#') || e.startsWith('spawn#'),
    )
    expect(seq).toEqual([
      'spawn#1',
      'keepIf',
      'nextAttempt#1',
      'spawn#2',
      'keepIf',
      'nextAttempt#2',
      'spawn#3',
    ])
  })

  // T14 实现门抓到的回归（脚本线）：迁移前取消检查在**每轮循环最顶上**，先于换树与
  // 铸行；迁进骨架后只剩 spawn 入口一处，于是取消若落在换树窗口里会先丢旧树、建新
  // 树、铸一条 pending 行并标 isolating，spawn 才看见 abort 返回合成 canceled——那条
  // 行永不运行也永不终结，留成孤儿，后续 retryNode 对它 begin-isolation 会抛非法
  // merge-state 转移，把一次正常取消升级成 scheduler error。
  //
  // 故 preAttempt 的位置是契约：它必须先于 keepIf / discard / create / onNextAttempt
  // **全部**副作用。这条测试正是按「有没有产生副作用」判，而不是只看返回值。
  test('模式 B：preAttempt 抢占时，换树与 onNextAttempt 一个都不许发生', async () => {
    let spawns = 0
    const { spec, events } = makeSpec({
      spawn: async () => {
        spawns++
        events.push(`spawn#${spawns}`)
        return 'retryable'
      },
      retryPolicy: {
        shouldRetry: (o: string) => o === 'retryable',
        // 第 2 轮开始就抢占——模拟「第 1 次 attempt 跑完后任务被取消」。
        preAttempt: () => {
          events.push('preAttempt')
          return 'canceled'
        },
        isoOnRetry: 'always-recreate',
        onIsoRecreateFailure: () => 'recreate-failed',
        onNextAttempt: async (n: number) => {
          events.push(`nextAttempt#${n}`)
        },
      },
    })
    // 抢占返回值成为最终 outcome，走 mergePhase/settle 收场。
    expect(await runAssembly({ id: 't' }, spec)).toBe('settled')
    // **逐事件序**断言，而不是只数副作用次数（二轮实现门 A-3）：只数次数的话，把
    // preAttempt 挪到 `discardIso` 之后仍然全绿——那时 iso:create 依旧一次、
    // nextAttempt 依旧零次，但取消已经发生却还是丢了一棵树。丢树本身若抛出，抢占
    // 检查根本轮不到执行，一次正常取消会被升级成异常。
    // 契约要求 preAttempt 先于**全部**副作用，就得按序列锁。
    // 射程从**首轮 spawn 之后**起算：在那之前的 `iso:create` 是初始物化，不是重试
    // 换树，不该混进来。
    const afterFirstSpawn = events.slice(events.indexOf('spawn#1') + 1)
    const seq = afterFirstSpawn.filter(
      (e) =>
        e === 'preAttempt' ||
        e === 'discard' ||
        e === 'iso:create' ||
        e === 'keepIf' ||
        e.startsWith('nextAttempt#'),
    )
    expect(seq[0], 'preAttempt 必须先于 keepIf / discard / iso:create / onNextAttempt').toBe(
      'preAttempt',
    )
    // 只跑过一次 spawn，之后立刻被抢占。
    expect(spawns).toBe(1)
    // **副作用一个都不许有**：没有第二次建树、没有铸行。
    expect(events.filter((e) => e === 'iso:create')).toHaveLength(1)
    expect(events.filter((e) => e.startsWith('nextAttempt#'))).toHaveLength(0)
    // 且抢占确实发生在 spawn#1 之后、任何重试前奏之前。
    expect(events.filter((e) => e === 'preAttempt' || e.startsWith('spawn#'))).toEqual([
      'spawn#1',
      'preAttempt',
    ])
  })

  test('模式 B：preAttempt 返回 null 时完全不改变既有调用序', async () => {
    let spawns = 0
    const { spec, events } = makeSpec({
      spawn: async () => {
        spawns++
        events.push(`spawn#${spawns}`)
        return spawns < 2 ? 'retryable' : 'done'
      },
      retryPolicy: {
        shouldRetry: (o: string) => o === 'retryable',
        preAttempt: () => null,
        isoOnRetry: { keepIf: () => true },
        onIsoRecreateFailure: () => 'recreate-failed',
        onNextAttempt: async (n: number) => {
          events.push(`nextAttempt#${n}`)
        },
      },
    })
    expect(await runAssembly({ id: 't' }, spec)).toBe('settled')
    expect(spawns).toBe(2)
    expect(events.filter((e) => e.startsWith('nextAttempt#'))).toHaveLength(1)
  })

  test("模式 B：isoOnRetry='always-recreate' 每次重试换新树（脚本线形态）", async () => {
    let spawns = 0
    const { spec, events } = makeSpec({
      spawn: async () => {
        spawns++
        return spawns < 3 ? 'retryable' : 'done'
      },
      retryPolicy: {
        shouldRetry: (o) => o === 'retryable',
        isoOnRetry: 'always-recreate',
        onIsoRecreateFailure: () => 'recreate-failed',
        onNextAttempt: async () => {},
      },
    })
    expect(await runAssembly({ id: 't' }, spec)).toBe('settled')
    // 两次重试 ⇒ 两次「先丢弃再物化」，加初始物化共 3 次 create、收尾 1 次 discard。
    expect(events.filter((e) => e === 'iso:create')).toHaveLength(3)
    expect(events.filter((e) => e === 'discard')).toHaveLength(3)
    // 顺序不可颠倒：每次都是 discard 在 create 之前。
    const isoEvents = events.filter((e) => e === 'iso:create' || e === 'discard')
    expect(isoEvents.slice(0, 4)).toEqual(['iso:create', 'discard', 'iso:create', 'discard'])
  })

  test('模式 B：换树失败走 onIsoRecreateFailure（与初始物化失败是两种结局）', async () => {
    let creates = 0
    const { spec } = makeSpec({
      iso: {
        create: async () => {
          creates++
          if (creates > 1) throw new Error('recreate boom')
          return { passthrough: false }
        },
        persistBase: 'in-window',
        persist: async () => {},
      },
      spawn: async () => 'retryable',
      retryPolicy: {
        shouldRetry: (o) => o === 'retryable',
        isoOnRetry: 'always-recreate',
        onIsoRecreateFailure: () => 'recreate-failed',
        onNextAttempt: async () => {},
      },
    })
    // 不是 'iso-setup-failed'——那是**初始**物化失败的结局。
    expect(await runAssembly({ id: 't' }, spec)).toBe('recreate-failed')
  })

  test('模式 B：shouldRetry 永不收敛时撞硬上限并响亮抛出（防 daemon 自旋）', async () => {
    // 这条是变异实证逼出来的：把 isoOnRetry 的判定写死成「一律留树」时，本文件的
    // 「换树失败」用例会变成无限循环——它靠换树失败来终止。真实的两条线各有重试
    // 预算兜着，但骨架不该依赖调用方不犯错：无限自旋会占着许可与隔离工作树把
    // daemon 拖住。
    let spawns = 0
    const { spec } = makeSpec({
      spawn: async () => {
        spawns++
        return 'never-settles'
      },
      retryPolicy: {
        shouldRetry: () => true, // 永远返真 = spec bug
        isoOnRetry: { keepIf: () => true },
        onIsoRecreateFailure: () => 'recreate-failed',
        onNextAttempt: async () => {},
      },
    })
    await expect(runAssembly({ id: 't' }, spec)).rejects.toThrow(/exceeded .* attempts/)
    expect(spawns).toBeLessThan(200) // 有界，而不是跑到天荒地老
  })

  test('模式 A（不声明 retryPolicy）仍只跑一次 spawn', async () => {
    let spawns = 0
    const { spec } = makeSpec({
      spawn: async () => {
        spawns++
        return 'done'
      },
    })
    await runAssembly({ id: 't' }, spec)
    expect(spawns).toBe(1)
  })

  test('② 许可在异常路径上也必然释放', async () => {
    const { spec, events } = makeSpec({
      spawn: async () => {
        throw new Error('boom')
      },
    })
    await expect(runAssembly({ id: 't' }, spec)).rejects.toThrow()
    expect(events.filter((e) => e.startsWith('release:'))).toEqual(['release:b', 'release:a'])
  })

  test('② 清理失败被吞并记 warn，不改变装配结果', async () => {
    const warns: string[] = []
    const { spec } = makeSpec({
      discardIso: async () => {
        throw new Error('discard boom')
      },
      log: { warn: (m: string) => warns.push(m) } as never,
    })
    expect(await runAssembly({ id: 't' }, spec)).toBe('settled')
    expect(warns).toEqual(['iso discard failed'])
  })
})
