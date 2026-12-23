import { tablesOf } from '@/platform/persistence/sessionTables'
// RFC-395 II-pre：生产启动 / 延续依赖及工作区租约改接线，保留既有断言。
// RFC-301 — launch-origin ownership and negative-wire source ratchets.
//
// AST inventory makes every new raw startTask seam a reviewed decision. Text
// locks keep the internal persisted fact out of public route/shared schemas and
// prevent lifecycle code from gaining an origin UPDATE path.

import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import { schemaFixtureDb } from './helpers/schemaFixture'

import ts from 'typescript'
import { readTaskServiceSuccessors } from './helpers/taskServiceSuccessors'
const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..')
const BACKEND_SRC = resolve(REPO_ROOT, 'packages', 'backend', 'src')
const SHARED_TASK_SCHEMA = resolve(REPO_ROOT, 'packages', 'shared', 'src', 'schemas', 'task.ts')

function sourceFiles(root: string): string[] {
  const files: string[] = []
  // RFC-641: routes/ is empty and git keeps no empty directory.
  if (!existsSync(root)) return files
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = resolve(dir, entry.name)
      if (entry.isDirectory()) visit(path)
      else if (entry.isFile() && path.endsWith('.ts')) files.push(path)
    }
  }
  visit(root)
  return files.sort()
}

const REVIEWED_CALL_NAMES = new Set([
  'startTask',
  'createFusion',
  'rejectFusion',
  'directTaskInitiatorFromActorSource',
])

let identifierCallInventory: Map<string, Map<string, number>> | undefined

/**
 * 一份源码里每个受审调用名出现几次。**纯函数**——扫描与 RFC-317 T14 的
 * 「matcher 自证」共用它，两边各留一份拷贝就等于 fixture 只在证明拷贝还活着。
 */
function reviewedCallCounts(text: string): Map<string, number> {
  // Reviewed names are ASCII. A backslash can encode one, so escaped text still
  // reaches the original AST matcher; every source file is still read.
  if (!text.includes('\\') && ![...REVIEWED_CALL_NAMES].some((name) => text.includes(name))) {
    return new Map()
  }
  const source = ts.createSourceFile(
    'probe.ts',
    text,
    ts.ScriptTarget.Latest,
    false,
    ts.ScriptKind.TS,
  )
  const counts = new Map<string, number>()
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      REVIEWED_CALL_NAMES.has(node.expression.text)
    ) {
      counts.set(node.expression.text, (counts.get(node.expression.text) ?? 0) + 1)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return counts
}

function identifierCalls(name: string): Map<string, number> {
  if (identifierCallInventory) return identifierCallInventory.get(name) ?? new Map()

  const inventory = new Map<string, Map<string, number>>()
  for (const file of sourceFiles(BACKEND_SRC)) {
    const rel = relative(BACKEND_SRC, file).replaceAll('\\', '/')
    for (const [callName, hits] of reviewedCallCounts(readFileSync(file, 'utf8'))) {
      const counts = inventory.get(callName) ?? new Map<string, number>()
      counts.set(rel, (counts.get(rel) ?? 0) + hits)
      inventory.set(callName, counts)
    }
  }
  identifierCallInventory = inventory
  return inventory.get(name) ?? new Map()
}

describe('RFC-301 task launch-origin architecture ratchets', () => {
  test('RFC-395 II-pre removed admission has no production callers', () => {
    expect(Object.fromEntries(identifierCalls('startTask'))).toEqual({})
  })

  test('Fusion has one route-owned create/reject face and both map trusted actor source', () => {
    expect(Object.fromEntries(identifierCalls('createFusion'))).toEqual({
      'modules/knowledge-evolution/inbound/http/fusionRoutes.ts': 1,
    })
    expect(Object.fromEntries(identifierCalls('rejectFusion'))).toEqual({
      'modules/knowledge-evolution/inbound/http/fusionRoutes.ts': 1,
    })
    expect(Object.fromEntries(identifierCalls('directTaskInitiatorFromActorSource'))).toEqual({
      // RFC-553: the fusion routes take the initiator through their own port; bootstrap binds the same projection once.
      'bootstrap/daemonHttpComposition.ts': 1,
      // RFC-359 AC-1（plan §5hn 批次二 ⑦）：`services/execution/executor.ts` 那一处随门面删除。
      // RFC-486：直连启动的 initiator 映射只在 composition 装配这一处（`createRootTaskLaunchKernelPorts`），
      // 内核经注入的 `directTaskInitiator` 取得——actor source 仍只在 inbound 函数里观察。
      'modules/task-execution/composition/taskRouteLaunch.ts': 1,
    })
  })

  test('direct launch adapters declare their exact JSON or multipart transport lane', () => {
    const neutralLaunch = readFileSync(
      resolve(
        BACKEND_SRC,
        'modules',
        'task-execution',
        'application',
        'launch',
        'taskRouteLaunchOperations.ts',
      ),
      'utf8',
    )
    // RFC-359 AC-1（plan §5hn 批次二 ⑥⑦）改锚：`services/multipartTaskStart.ts` 整份删除——
    // multipart 那条车道现在由**共用的** `launchMultipartTask` 声明（两个引擎同一处）。
    // RFC-682: it moved to task-execution's application (`application/taskRoutes/taskRouteQueries.ts`).
    const sharedMultipart = readFileSync(
      resolve(
        BACKEND_SRC,
        'modules',
        'task-execution',
        'application',
        'taskRoutes',
        'taskRouteQueries.ts',
      ),
      'utf8',
    )

    for (const launch of [neutralLaunch]) {
      expect(launch).toContain(
        "launchKind: command.uploads === undefined ? 'direct-json' : 'direct-multipart'",
      )
      expect(launch).toContain("launchKind: 'direct-json'")
    }
    expect((sharedMultipart.match(/launchKind: 'direct-multipart'/g) ?? []).length).toBe(1)
  })

  test('the persisted fact has one application INSERT owner and no response/request schema seam', () => {
    // RFC-478: services/task.ts is gone; the files that inherited its content stand in for it.
    const taskService = readTaskServiceSuccessors()
    const operations = readFileSync(
      resolve(
        BACKEND_SRC,
        'modules',
        'task-execution',
        'infrastructure',
        'taskListPage',
        'filters.ts',
      ),
      'utf8',
    )
    const sharedTaskSchema = readFileSync(SHARED_TASK_SCHEMA, 'utf8')

    // 7 → 8（2026-09-04）：列表查询新增一处**读**谓词
    // `inArray(tasks.launchOrigin, taskListOriginMatches(filters.origin))`。与下面
    // 列表页过滤器的那条同型——棘轮锁的是「写只有一个 owner」（紧随其后的
    // `.update(tasks) … launchOrigin` 否定断言）与「不进请求/响应 schema 和
    // routes/」，过滤谓词发生在查询层本就是它认可的形态。
    // 8 → 7（RFC-359 AC-1，plan §5hn 之后的盘点第 3 刀）：上面那处读谓词**搬走了**——
    // 列表三件两个引擎合一，`listTaskSummaryRows` 连同它一起从 `services/task.ts` 删除，
    // 现在住在共用的 `listRows` 里。棘轮**只降不升**，这是一次收敛：写侧的唯一 owner
    // 与「不进请求/响应 schema」两条判据都没动。
    expect((taskService.match(/\blaunchOrigin\b/g) ?? []).length).toBe(0)
    expect(taskService).not.toMatch(/\.update\(tasks\)[\s\S]{0,240}\blaunchOrigin\b/)
    const db = schemaFixtureDb()
    const { taskLaunchContexts } = tablesOf(db)
    expect(taskLaunchContexts.launchOrigin.name).toBe('launch_origin')
    expect(taskLaunchContexts.launchOrigin.getSQLType()).toBe('text')
    // RFC-311 G1:过滤谓词改成**可换别名**的形式(`col('launch_origin')`),因为
    // 旧穷举管线在已物化的 `base b` 上求值、新快路径直接打 `tasks t`,两条路径
    // 必须共用同一份过滤定义——写死 `b.` 前缀就做不到。棘轮跟着挪到新形态:
    // 它锁的仍是同一件事「launch_origin 的过滤发生在查询层」。
    //
    // RFC-357 又挪了一次形态：来源→存储值的映射不再在这里手写
    // （PostgreSQL 目录源曾另写一份按 `scheduled_task_id` 猜的实现，「事件」/「API」
    // 筛选直接 400），改走 shared 的 `taskListOriginMatches` 单一判据；查询层只负责
    // 把它交给 SQL。棘轮锁的仍是同一件事，只是判据从「手写这两条谓词」变成
    // 「过滤走单一映射 + 落在 launch_origin 上」。
    expect(operations).toContain('taskListOriginMatches(filters.origin)')
    expect(operations).toContain(
      'select task_id from task_launch_contexts where launch_origin in (${list(originMatches)})',
    )
    // 这里**不**加一条「文件里不许出现 scheduled_task_id」的否定断言：源码文本判据
    // 分不清代码与散文，第一版就被解释这个 bug 的注释自己命中了。「不按
    // scheduled_task_id 猜来源」由行为测试守
    // （`task-catalog-launch-origin-filter.test.ts`，两条变异各自致红），比数字符串靠谱。
    expect(sharedTaskSchema).not.toMatch(/\blaunchOrigin\b|\blaunch_origin\b/)

    // RFC-641: the HTTP bindings live in each module's inbound layer now; scan them as well as what is left in routes/.
    const modules = resolve(BACKEND_SRC, 'modules')
    const bindings = [
      ...sourceFiles(resolve(BACKEND_SRC, 'routes')),
      ...readdirSync(modules).flatMap((name) => sourceFiles(resolve(modules, name, 'inbound'))),
    ]
    expect(bindings.length).toBeGreaterThan(30)
    for (const file of bindings) {
      const text = readFileSync(file, 'utf8')
      expect(text).not.toMatch(/\blaunchOrigin\b|\blaunch_origin\b/)
    }
  }, 20_000)
})

// RFC-317 T14 —— 负 fixture：把伪造的源码喂给**扫描用的同一份纯函数**。
//
// 这条 ratchet 的形状是「受审调用名 → 允许出现的文件与次数」逐字相等。它的静默
// 失效面在第一环：AST 判据只认 `ts.isIdentifier(node.expression)`，也就是**裸调用**。
// 如果哪天有人把 `startTask(...)` 改成 `deps.startTask(...)`，清点结果会从 3 掉到 0，
// 而账本里的期望值也会被一起改成 0——两边同时归零，看起来仍然「逐字相等」。
// 这里把「裸调用会被数到、成员调用不会」这个判据边界钉死，让上面的改动至少留下痕迹。
describe('RFC-317 T14 —— matcher 自证：受审调用的清点判据', () => {
  test('裸调用逐个数得到，重复调用累加', () => {
    const fabricated =
      "import { startTask } from '@/services/task'\n" +
      'export async function launch(a: Input, b: Input) {\n' +
      '  await startTask(a)\n' +
      '  await startTask(b)\n' +
      '  await createFusion(a)\n' +
      '}\n'
    expect(Object.fromEntries(reviewedCallCounts(fabricated))).toEqual({
      ['startTask']: 2,
      createFusion: 1,
    })
  })

  test('成员调用与同名标识符引用都不算（判据只认裸调用——这是它的已知边界）', () => {
    const fabricated =
      'await deps.startTask(input)\n' + 'const fn = startTask\n' + 'type T = typeof startTask\n'
    expect(reviewedCallCounts(fabricated).size).toBe(0)
  })

  test('未受审的调用名不进清点（REVIEWED_CALL_NAMES 被误删一项就会在这里暴露）', () => {
    expect(reviewedCallCounts('await someOtherLaunch(x)\n').size).toBe(0)
    for (const name of REVIEWED_CALL_NAMES) {
      expect(reviewedCallCounts(`await ${name}(x)\n`).get(name), `${name} 没被数到`).toBe(1)
    }
  })
})

// RFC-317 T13 —— 语料非空。
//
// 上面每条断言的绿都可能来自两处：真的没有违规，或者**扫描根失效、语料被筛成空**。
// 两者在断言层面同形，后者是永久静默的假绿。这一条把「扫描器还活着」变成可断言事实；
// 下限同时两向钉进 architecture/guard-manifest.json，静默调低会红。
describe('RFC-317 T13 —— 语料非空', () => {
  test('扫描确实覆盖到后端源码语料（扫空即假绿）', () => {
    expect(sourceFiles(BACKEND_SRC).length).toBeGreaterThanOrEqual(600)
  }, 20_000)
})

describe('RFC-359 W27 reviewed call scanner admission', () => {
  test('escaped reviewed identifiers retain the original AST call matcher', () => {
    const code = String.raw`
      st\u0061rtTask()
      st\u{61}rtTask()
      createF\u0075sion()
      rejectF\u0075sion()
      directTaskInitiatorFromActorSour\u0063e()
      holder.st\u0061rtTask()
      const saved = st\u0061rtTask
    `
    expect([...REVIEWED_CALL_NAMES].some((name) => code.includes(name))).toBe(false)
    expect(Object.fromEntries(reviewedCallCounts(code))).toEqual({
      ['startTask']: 2,
      createFusion: 1,
      rejectFusion: 1,
      directTaskInitiatorFromActorSource: 1,
    })
  })

  test('ASCII admission retains the original AST call-expression boundary', () => {
    expect(
      Object.fromEntries(
        reviewedCallCounts(`
          // startTask() createFusion() rejectFusion() directTaskInitiatorFromActorSource()
          const text = 'startTask()'
          holder.startTask()
          const saved = createFusion
          unrelated()
        `),
      ),
    ).toEqual({})
    expect(Object.fromEntries(reviewedCallCounts('const value = unrelated()'))).toEqual({})
  })
})
