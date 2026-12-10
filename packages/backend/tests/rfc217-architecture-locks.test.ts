// RFC-217 — architecture guard locks (table-driven, grows with each PR).
//
// T1 locks (G1 family): the module-init-cycle guard is only real if
//   (a) the dependency-cruiser rule exists,
//   (b) CI actually RUNS depcheck (design-gate finding: the script existed
//       for months while neither `lint` nor ci-work.yml ever invoked it), and
//   (c) the workgroup host sentinels stay in a ZERO-IMPORT leaf — they were
//       extracted precisely to cut `launch → task → scheduler → runner →
//       rounds → launch` (RFC-079 class: top-level const evaluates to
//       undefined under an unlucky init order; only build:binary caught it).
//       RFC-454: the leaf is shared's `workgroupHostIdentity.ts` (resource-catalog's
//       legacy `workgroup/constants.ts` duplicate is deleted).
//   (d) production code never re-grows the cycle edge by importing the
//       sentinel constants from workgroup/launch again.
//   (e) **the gate can actually SEE the graph** — added 2026-08-03 (架构审视
//       A1 / WP-0). (a)-(d) were all green while `tsConfig.fileName` pointed
//       at `tsconfig.base.json`, which has no `paths`: every `@/…` import
//       resolved to nothing and 62.5% of the dependency edges were silently
//       dropped, so `depcheck` reported 0 violations against a graph missing
//       most of itself (19 real violations appeared the moment it was fixed).
//       The resolution ratchet + the known-violation allowlist live in
//       `depcheck-gate.test.ts`; this file only asserts the wiring below so
//       the two cannot drift apart.
//
// Every lock here has been mutation-verified (break it → this file reds).

import { describe, expect, test } from 'bun:test'
import { readFileSync, readdirSync } from 'node:fs'
import { resolve, join } from 'node:path'

const ROOT = resolve(import.meta.dir, '..', '..', '..')
const read = (p: string): string => readFileSync(resolve(ROOT, p), 'utf8')

// RFC-317 T14 —— 判据提到模块顶层：扫描与「matcher 自证」共用同一份实现。
// 这条正则是「生产代码不得从 workgroup/launch 取哨兵常量」的全部判据；四种
// 导入路径写法少认一种，重开重模块环的那条边就能悄悄回来。
const WG_CONSTANT_IMPORT =
  /import\s*\{([^}]*)\}\s*from\s*'(?:@\/services\/workgroup\/launch|@\/modules\/resource-catalog\/infrastructure\/legacy\/workgroup\/launch|\.\/launch|\.\.\/workgroup\/launch)'/g

describe('rfc217 G1 — no-circular guard is real', () => {
  test('dependency-cruiser config carries an error-severity no-circular rule', () => {
    const cfg = read('.dependency-cruiser.cjs')
    expect(cfg).toContain("name: 'no-circular'")
    expect(cfg).toContain('circular: true')
    // type-only edges vanish at emit — the rule must keep ignoring them,
    // otherwise the 5 outputKinds type-import cycles instantly red CI.
    expect(cfg).toContain("viaOnly: { dependencyTypesNot: ['type-only'] }")
  })

  test('CI wires depcheck (a rule nobody runs is not a lock)', () => {
    const ci = read('.github/workflows/ci-work.yml')
    expect(ci).toContain('bun run depcheck')
  })

  test('depcheck resolves per-package tsconfig (a rule that sees nothing is not a lock)', () => {
    // (e) — 2026-08-03. `depcheck` must go through scripts/depcheck.ts, which
    // feeds depcruise a per-package tsconfig carrying `@/*`. Point it back at
    // a paths-less tsconfig and the whole graph collapses to unresolved edges
    // while every assertion above stays green — that is exactly what happened
    // for two years. Judgment lives in depcheck-gate.test.ts.
    const pkg = JSON.parse(read('package.json')) as { scripts: Record<string, string> }
    expect(pkg.scripts.depcheck).toContain('scripts/depcheck.ts')
    expect(read('.dependency-cruiser.cjs')).toContain('DEPCRUISE_TSCONFIG')
  })

  // RFC-454: the workgroup host sentinels have one home — shared's `workgroupHostIdentity.ts` (resource-catalog's
  // legacy `workgroup/constants.ts` duplicated two of them and is deleted).
  test('the workgroup host sentinels live in a zero-import leaf module', () => {
    const src = read('packages/shared/src/workgroupHostIdentity.ts')
    expect(src).not.toMatch(/^\s*import\b/m)
    expect(src).not.toMatch(/\brequire\s*\(/)
    // the sentinels themselves must stay here (wire-frozen values)
    expect(src).toContain("'__wg_leader__'")
    expect(src).toContain("'__wg_member__'")
    expect(src).toContain("'__wg_clarify__'")
  })

  test('production src never imports sentinel constants from workgroup/launch', () => {
    // the launch re-export exists for legacy TEST importers only; production
    // importing constants via launch re-opens the heavy-module cycle edge.
    const offenders: string[] = []
    const walk = (dir: string): void => {
      for (const e of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
        const rel = `${dir}/${e.name}`
        if (e.isDirectory()) walk(rel)
        else if (e.name.endsWith('.ts')) {
          const src = read(rel)
          for (const m of src.matchAll(WG_CONSTANT_IMPORT)) {
            if (/WG_|WORKGROUP_HOST/.test(m[1] ?? '')) offenders.push(rel)
          }
        }
      }
    }
    walk('packages/backend/src')
    expect(offenders).toEqual([])
  })
})

describe('rfc217 G2/G3 — retired runtime-state slots stay retired', () => {
  const SRC = 'packages/backend/src'
  const walkTs = (dir: string, out: string[] = []): string[] => {
    for (const e of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
      const rel = `${dir}/${e.name}`
      if (e.isDirectory()) walkTs(rel, out)
      else if (e.name.endsWith('.ts')) out.push(rel)
    }
    return out
  }

  test('G3: no backend code touches the retired $.gate / $.dw / $.wgPause slots', () => {
    // migration SQL lives outside src/ and is implicitly allowlisted. Comments
    // may reference history; these patterns only match CODE shapes.
    const banned = [
      "'$.gate'",
      "'$.dw'",
      "'$.wgPause'",
      'raw.gate',
      'rawConfig.gate',
      'raw.dw',
      'rawConfig.dw',
      'raw.wgPause',
      'json_set(${tasks.workgroupConfigJson}',
    ]
    const offenders: string[] = []
    for (const f of walkTs(SRC)) {
      const src = read(f)
      for (const b of banned) if (src.includes(b)) offenders.push(`${f} ⇒ ${b}`)
    }
    expect(offenders).toEqual([])
  })

  test('G2: room-table writes live in Resource Catalog infrastructure (routes are transport only)', () => {
    // RFC-217 T4 终态：workgroupConfigJson 唯一 UPDATE 写点在 TaskExecution 的 definition 参与者
    //（房间的 config PUT 通过它落盘）；routes/ 里任何房间表裸写（messages/assignments/
    // configJson）都是回归。RFC-359 W4-D19b 合一后 legacy 那份 `configActions.ts` 已随
    // 两份 provider 房间一起退役，写点从两处收敛成一处。
    const allow = new Set([
      'packages/backend/src/modules/task-execution/infrastructure/taskDefinitionWriteParticipant.ts',
    ])
    const offenders: string[] = []
    for (const f of walkTs(SRC)) {
      const src = read(f)
      if (
        src.includes('workgroupConfigJson:') &&
        src.includes('.update(tasks)') &&
        f.startsWith('packages/backend/src/routes/')
      )
        offenders.push(`${f} ⇒ config write`)
      if (src.includes('.set({ workgroupConfigJson') && !allow.has(f)) offenders.push(f)
      if (f.startsWith('packages/backend/src/routes/')) {
        for (const b of ['insert(workgroupMessages)', 'insert(workgroupAssignments)']) {
          if (src.includes(b)) offenders.push(`${f} ⇒ ${b}`)
        }
      }
    }
    expect(offenders).toEqual([])
    const puts =
      read(
        'packages/backend/src/modules/task-execution/infrastructure/taskDefinitionWriteParticipant.ts',
      ).match(
        /\.update\(workgroupTaskState\)\s*\.set\(\{\s*runtimeConfigJson: workgroupConfigJson,/g,
      )?.length ?? 0
    expect(puts).toBe(1)
    const room = read(
      'packages/backend/src/modules/task-execution/infrastructure/workgroupTaskRoomTaskParticipant.ts',
    )
    expect(room).toMatch(
      /createTaskDefinitionWriteParticipantInTx\(\s*tx,?\s*\)\.replaceWorkgroupRuntimeConfig\(/,
    )
    expect(room).toContain('expectedRevision: input.expectedConfigJson')
    expect(room).toContain('nextConfig: input.nextConfigJson')
    expect(room).not.toContain('.set({ workgroupConfigJson')
  })
})

describe('rfc217 G6 — the protocol-error reprompt has ONE definition site', () => {
  test('`## Protocol errors in your previous reply` lives only in turnExecution.ts', () => {
    const offenders: string[] = []
    const walk = (dir: string): void => {
      for (const e of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
        const rel = `${dir}/${e.name}`
        if (e.isDirectory()) walk(rel)
        else if (
          e.name.endsWith('.ts') &&
          read(rel).includes('## Protocol errors in your previous reply')
        )
          offenders.push(rel)
      }
    }
    walk('packages/backend/src')
    // RFC-359 W4-D19c：定义点搬到中立回合驱动（两个 provider 共用）；legacy 那份只剩一行 re-export，
    // 不再包含这段字面量，所以它从清单里消失是**收敛**，不是漏扫。
    expect(offenders).toEqual([
      'packages/backend/src/modules/task-execution/engine/task/workgroup/workgroupTurns.ts',
    ])
  })
})

describe('rfc217 G5/G7 — mode branches ratcheted, shardKey goes through codecs', () => {
  // RFC-454: resource-catalog's legacy `workgroup/` directory is gone (its last two files, `constants` / `askerKey`,
  // had no mode branch and no shardKey parsing); G5 counts the explicit owner files below, G7 scans all of backend src.
  // RFC-317 T18 / findings G-04 —— 这条棘轮原本是 `<=` + `strategies/ ⇒ Infinity`，
  // 两处都漏水：
  //   ① `<=`：某个文件收敛到低于快照后，差额变成**可复用的免费槽位**——下一个人
  //      再加回一处 `mode === '` 不会红。实测漏了 3 个槽位（room.ts 1、dwActions.ts 2，
  //      两者都已收敛到 0，账本却还许 1 和 2）。
  //   ② `Infinity`：`strategies/` 整个目录不设上限。「新增比较必须落在 strategies/」
  //      是**放置规则**，不等于放进去就不用记账——不记账就没人知道那里长了多少。
  // 改成 `toBe`（逐字相等）后两个方向都会红：**增**是新散射，**减**是收敛了、去把
  // 账本改小。收敛必须留下一次提交记录，这正是棘轮的意义。
  test("G5 ratchet: per-file `mode === '` count is pinned exactly", () => {
    // T3b 收形后的快照（原 runner 单文件 15 处+全仓 40+ 散射）。新增比较必须
    // 落在 strategies/；数字**逐字相等**——增了是新散射，减了是收敛，都要改账本。
    const SNAPSHOT: Record<string, number> = {
      // RFC-345 provider split: DB mechanics keep one mode guard; the three
      // pure projection branches live in the shared SQLite/PG application owner.
      // RFC-678: the projection moved with the room into task-execution's domain (pure; same three branches).
      'domain/workgroup/roomProjection.ts': 3,
      // RFC-359 W4-D19c-tail：legacy 工作组引擎岛（engine / memberTurns / prompts / wake /
      // rounds / lifecycle / strategies，共 18 处）整个退役——它的模式分支不是收敛了，是搬到了
      // 两个 provider 共用的中立回合驱动里。那两个文件此前不在棘轮的扫描面上，等于这些分支从
      // 账本视野里消失了；这次把它们一并纳入按同一把棘轮记账。
      // RFC-411：轮次驱动与提示词迁入 task-execution（engine/task/workgroup/），按同一把棘轮继续记账。
      'task-execution/workgroupTurns.ts': 17,
      'task-execution/turnPrompts.ts': 3,
      // RFC-243 §6.3 曾 +2：`startWorkgroupTaskFromFrozen`（冻结启动面）在同文件内复刻
      // readiness 的 leader 判定与 dw 快照选择。
      // **RFC-359 AC-1（plan §5hn 批次二 ⑤）3 → 1：那个函数整份删除，棘轮收敛。**
      // 子任务启动合一之后它的唯一生产消费者（SQLite 那层 87 行转发壳）没了，
      // 两个引擎共用的铸造机自带 `prepareWorkgroupSubject`——冻结启动面不再有第二份实现。
      // **RFC-359 AC-1（plan §5hn 批次二 ⑧）1 → 0：整行出账。** `startWorkgroupTask` 也删了
      //（门面退役后生产零消费者，测试侧调用点已迁到启动参与者），`launch.ts` 只剩合成宿主快照
      // 与运行期配置，一个 `mode === '` 分支都没有。
      // RFC-359 W4-D19b：房间合一，legacy 的 configActions / room / dwActions 一起退役；
      // 它们的模式分支落到中立房间的这两个文件里，继续按同一把棘轮记账。
      // RFC-678: the room moved into task-execution's infrastructure unchanged (same branches, same counts).
      // RFC-679: the use cases moved into application and the requeue rule into domain; the requeue's two branches (its
      // status and its assignee clearing) became one rule, so 3 → 2 and the session (infrastructure) has none.
      'application/workgroup/taskRoomCommands.ts': 1,
      'domain/workgroup/roomRules.ts': 1,
      // RFC-317 T18：room.ts 与 dwActions.ts 原记 1 / 2，实际已收敛到 0——
      // 那 3 个差额就是被回收的免费槽位，删掉条目即等于把上限收到 0。
    }
    const files: string[] = []
    const DOMAIN = 'packages/backend/src/modules/task-execution/domain/workgroup'
    const applicationFiles = [`${DOMAIN}/roomProjection.ts`, `${DOMAIN}/roomRules.ts`]
    const TURNS = 'packages/backend/src/modules/task-execution/engine/task/workgroup'
    const turnEngineFiles = [`${TURNS}/workgroupTurns.ts`, `${TURNS}/turnPrompts.ts`]
    // 合一后的任务房不在 legacy 目录里，但它承接了房间那部分模式分支——一起纳入扫描面，
    // 否则这些分支会从棘轮的视野里消失。
    // RFC-679: the room's session (infrastructure) and its use cases (application).
    const roomFiles = [
      'packages/backend/src/modules/task-execution/infrastructure/workgroupTaskRoom.ts',
      'packages/backend/src/modules/task-execution/application/workgroup/taskRoomCommands.ts',
      'packages/backend/src/modules/task-execution/application/workgroup/taskRoomQueries.ts',
      'packages/backend/src/modules/task-execution/application/workgroup/taskRoomLoad.ts',
    ]
    files.push(...applicationFiles, ...turnEngineFiles, ...roomFiles)
    const actual: Record<string, number> = {}
    for (const f of files) {
      const rel = applicationFiles.includes(f)
        ? `domain/workgroup/${f.slice(f.lastIndexOf('/') + 1)}`
        : turnEngineFiles.includes(f)
          ? `task-execution/${f.slice(f.lastIndexOf('/') + 1)}`
          : f.includes('/application/workgroup/')
            ? `application/workgroup/${f.slice(f.lastIndexOf('/') + 1)}`
            : `infrastructure/${f.slice(f.lastIndexOf('/') + 1)}`
      const count = read(f).split("mode === '").length - 1
      if (count > 0) actual[rel] = count
    }
    expect(
      actual,
      "`mode === '` 的逐文件散射面与账本不符。**增**了说明新长了一处模式分支——" +
        '要么收进 strategies/，要么解释清楚再记账；**减**了说明收敛发生了——' +
        '把账本一起改小，否则差额会变成下一个人的免费槽位（G-04 实测漏过 3 个）',
    ).toEqual(SNAPSHOT)
  })

  test('G7: no hand-rolled shardKey split/startsWith outside the shared codecs', () => {
    const offenders: string[] = []
    const walk = (dir: string): void => {
      for (const e of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
        const rel = `${dir}/${e.name}`
        if (e.isDirectory()) walk(rel)
        else if (e.name.endsWith('.ts')) {
          const src = read(rel)
          if (
            src.includes("startsWith('msg:") ||
            src.includes("startsWith('batch:") ||
            /shardKey[^\n]*\.split\(':'\)/.test(src)
          )
            offenders.push(rel)
        }
      }
    }
    walk('packages/backend/src')
    expect(offenders).toEqual([])
  })
})

describe('rfc217 G4 — the workgroup discriminator has ONE oracle', () => {
  test('raw workgroupId null-checks are banned outside the subject oracles', () => {
    // RFC-395: backend decodeTaskSubject uses the ordered discriminator descriptor;
    // the shared API helper keeps the same precedence, pinned by the agreement test.
    // Consumers in backend and frontend must not recompute a raw-field kind.
    const roots = ['packages/backend/src', 'packages/frontend/src']
    const banned = [
      'workgroupId !== null',
      'workgroupId != null',
      'workgroupId === null',
      'workgroupId == null',
      'workgroupId !== undefined',
    ]
    const offenders: string[] = []
    const walk = (dir: string): void => {
      for (const e of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
        const rel = `${dir}/${e.name}`
        if (e.isDirectory()) walk(rel)
        else if (/\.(ts|tsx)$/.test(e.name)) {
          const src = read(rel)
          for (const b of banned) if (src.includes(b)) offenders.push(`${rel} ⇒ ${b}`)
        }
      }
    }
    for (const r of roots) walk(r)
    expect(offenders).toEqual([])
  })
})

describe('rfc217 T6 — assignment writes have ONE owning module', () => {
  test('update(workgroupAssignments) stays inside the exact owner-native infrastructure set', () => {
    // 工作组任务房合一后（RFC-359 W4-D19b）两个 provider 共用同一份房间写入（RFC-678 起随房间迁入 task-execution）；
    // 剩下的写点是回合引擎的持久化，与自治撤销反问时的重排队（RFC-677 起是 task-execution 的事务内参与者，collaboration 调它）。
    // 四个写者文件都在 task-execution（表的 owner）。
    // Transport/application code is deliberately absent; any new writer still changes this
    // exact inventory.
    const offenders: string[] = []
    const walk = (dir: string): void => {
      for (const e of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
        const rel = `${dir}/${e.name}`
        if (e.isDirectory()) walk(rel)
        else if (e.name.endsWith('.ts') && read(rel).includes('update(workgroupAssignments)'))
          offenders.push(rel)
      }
    }
    walk('packages/backend/src')
    offenders.sort()
    expect(offenders).toEqual([
      // RFC-359 W7：协作侧的自治遣散合一后只剩这一份（PG 那份原生重写已退役）。RFC-677：那条重排队语句原样迁入
      // task-execution 的事务内参与者，collaboration 在自己的事务里调它。
      'packages/backend/src/modules/task-execution/infrastructure/humanGateTaskParticipants.ts',
      // RFC-678: the room's writer files, moved from resource-catalog unchanged. RFC-679: its statements are the room
      // session's (the use cases in application write through it).
      'packages/backend/src/modules/task-execution/infrastructure/workgroupTaskRoom.ts',
      'packages/backend/src/modules/task-execution/infrastructure/workgroupTurnsPersistence.ts',
    ])
  })
})

describe('rfc217 G8 — clarify 单地层（遗留标识符归零）', () => {
  test('backend src 不再出现 clarify_sessions / cross_clarify_sessions / clarifyMigration', () => {
    const banned = [
      "'clarify_sessions'",
      "'cross_clarify_sessions'",
      'clarifyMigration',
      'insert(clarifySessions',
      'from(clarifySessions',
      'update(clarifySessions',
      'insert(crossClarifySessions',
      'from(crossClarifySessions',
      'update(crossClarifySessions',
    ]
    const offenders: string[] = []
    const walk = (dir: string): void => {
      for (const e of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
        const rel = `${dir}/${e.name}`
        if (e.isDirectory()) walk(rel)
        else if (e.name.endsWith('.ts')) {
          const src = read(rel)
          for (const b of banned) if (src.includes(b)) offenders.push(`${rel} ⇒ ${b}`)
        }
      }
    }
    walk('packages/backend/src')
    expect(offenders).toEqual([])
  })
})

describe('rfc217 G9 — 房间 query 单 owner', () => {
  test('workgroupRoomKey 作为 queryKey 的 useQuery 声明全前端只有 tasks.detail.tsx 一处', () => {
    // T10 数据流：tasks.detail.tsx 持有唯一房间聚合 query，WorkgroupRoom /
    // DynamicWorkflowPanel 经 props 接 data+refetch。此前 3 处各自声明
    // （轮询策略随之分叉）正是本锁要钉死的回归形态。invalidateQueries 引用
    // key 不受限（写端失效必须到处可用）。
    const offenders: string[] = []
    const walk = (dir: string): void => {
      for (const e of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
        const rel = `${dir}/${e.name}`
        if (e.isDirectory()) walk(rel)
        else if (e.name.endsWith('.ts') || e.name.endsWith('.tsx')) {
          const src = read(rel)
          // 声明形态锚点：useQuery<WorkgroupRoomResponse> —— 失效端
          // invalidateQueries({ queryKey: workgroupRoomKey(...) }) 不受限
          // （写端失效必须到处可用），只有 query 声明本身被钉死单点。
          if (src.includes('useQuery<WorkgroupRoomResponse>')) offenders.push(rel)
        }
      }
    }
    walk('packages/frontend/src')
    expect(offenders).toEqual(['packages/frontend/src/routes/tasks.detail.tsx'])
  })
})

// RFC-317 T13 —— 语料非空（守卫的守卫：architecture/rfc317-guard-corpus-floor.test.ts）。
//
// 本文件的扫描器都是各 test 内部的局部 walk，共享同一个前提：`ROOT` 指向仓库根、
// 其下 `packages/backend/src` 是一棵有内容的 TS 树。这个前提一旦破（目录改名、
// 相对层级算错），每个局部 walk 都会安静地扫出 0 个文件，而所有 `toEqual([])` 照绿。
// 这里用同一形态的 walk 把该前提变成可断言事实。
describe('RFC-317 T13 —— 语料非空', () => {
  test('扫描确实覆盖到源码语料（扫空即假绿）', () => {
    const walkTs = (dir: string, out: string[] = []): string[] => {
      for (const e of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
        const rel = `${dir}/${e.name}`
        if (e.isDirectory()) walkTs(rel, out)
        else if (e.name.endsWith('.ts')) out.push(rel)
      }
      return out
    }
    expect(walkTs('packages/backend/src').length).toBeGreaterThanOrEqual(300)
  })
})

// RFC-317 T14 —— 负 fixture：把伪造的违规喂给**扫描用的同一份判据**。
//
// 这条锁的判据是一条带三个可选前缀的正则。少认一种导入路径写法，「生产代码从
// workgroup/launch 取哨兵常量」这条重开重模块环的边就能悄悄回来，而扫描仍报零。
describe('RFC-317 T14 —— matcher 自证：伪造的哨兵常量导入必须被抓到', () => {
  const smuggled = (source: string): boolean => {
    WG_CONSTANT_IMPORT.lastIndex = 0
    for (const match of source.matchAll(WG_CONSTANT_IMPORT)) {
      if (/WG_|WORKGROUP_HOST/.test(match[1] ?? '')) return true
    }
    return false
  }

  test('四种导入路径写法都命中', () => {
    for (const fabricated of [
      "import { WG_CLARIFY } from '@/modules/resource-catalog/infrastructure/legacy/workgroup/launch'",
      "import { WG_CLARIFY } from '@/modules/resource-catalog/infrastructure/legacy/workgroup/launch'",
      "import { WORKGROUP_HOST_ID } from './launch'",
      "import { WG_A, WG_B } from '../workgroup/launch'",
    ]) {
      expect(smuggled(fabricated), `没抓到：${fabricated}`).toBe(true)
    }
  })

  test('从 launch 取非哨兵符号放行（锁的是常量，不是整个模块）', () => {
    expect(
      smuggled(
        "import { launchWorkgroup } from '@/modules/resource-catalog/infrastructure/legacy/workgroup/launch'",
      ),
    ).toBe(false)
  })

  test('从别的模块取同名常量不算（判据锁的是来源）', () => {
    expect(smuggled("import { WG_CLARIFY } from '@/services/workgroup/constants'")).toBe(false)
  })
})
