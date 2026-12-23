// RFC-476 — 任务删除与评审变更队列归 task-execution（RFC-294 W9-D 第二十三步）。
//
// 锁五件事：
// ① 旧文件不回来、没有人取旧路径，不再由本文件逐条查（RFC-735）：旧的顶层目录由 `architecture/rfc317-module-boundary.test.ts` 的
//    顶层名单盖住，没有人取的文件由「生产可达」盖住，取一个不存在的文件编译不过；workflow 的路径过滤由 `ci-workflow-path-filters` 查，
//    文档的相对链接由 CI 的链接检查查。
// ② 同 ①：`R1` 由架构报告全仓判定。
// ③ 方向（目标 DAG：collaboration → task-execution 是 offered 边，反向只有 required-implementation）：队列在 task-execution、不取
//    collaboration；collaboration 只经 task-execution `public/participants` 进队列（带负对照）；删除实现不取 task-execution 自己的 public。
// ④ 合同与收口：task-execution public 交出参与方（只交值）；task-execution public 不再交出只剩删除实现在取的九个符号；bootstrap 的
//    删除恢复取自 `composition/bootRecovery`，与恢复实现是同一函数。
// ⑤ 队列行为：同一任务串行、不同任务并行、`reserve` 在调用时同步取号、已发出的作用域解析排在之后的 task 键入口前面、解析不到任务时
//    不入队、失败的工作不毒化后来者、队列用完即清。
// 行为由既有用例覆盖（都改走新位置）：删除一族（`rfc243`、`rfc287-t13`、`rfc311`、`rfc328`、`rfc359-t7c` / `w7` / `w8-t28`、`rfc370`），
// 评审 / 取消一族（`review-cancel-concurrency`、`review-decision-full-asserts`、`review-multidoc`、`rfc326`、`rfc359-w5hm` / `w11` / `w12`、
// `fusion-engine`、`lifecycle-repair-S1`）。
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import ts from 'typescript'
import { createTaskReviewMutationQueue } from '@/modules/task-execution/infrastructure/reviewMutationQueue'
import { recoverInterruptedTaskDeletes as composedRecovery } from '@/modules/task-execution/composition/bootRecovery'
import { recoverInterruptedTaskDeletes } from '@/modules/task-execution/infrastructure/taskDeleteRecovery'
import * as taskExecutionParticipants from '@/modules/task-execution/public/participants'
import * as taskExecutionQueries from '@/modules/task-execution/public/queries'
import { livePromises } from './helpers/livePromises'
const SRC = resolve(import.meta.dir, '..', 'src')
const TE = 'modules/task-execution/'
const CO = 'modules/collaboration/'
const QUEUE = TE + 'infrastructure/reviewMutationQueue.ts'
/** collaboration's entry into the queue (review-scope resolution and its not-found error stay here). */
const LOCK = CO + 'infrastructure/reviewMutationLock.ts'
// RFC-692: the deletion is the application's use case over its store (`infrastructure/taskDelete.ts` is deleted).
const DELETE = TE + 'infrastructure/taskDeletionStore.ts'
const DELETE_USE_CASE = TE + 'application/taskDeletion.ts'
const read = (path: string) => readFileSync(join(SRC, path), 'utf8')

/** Every module specifier a file references: static (incl. empty `import {}`), side-effect, re-export, type, dynamic, require. */
const specifiersIn = (text: string) =>
  ts.preProcessFile(text, true, true).importedFiles.map((file) => file.fileName)

/** The module specifier the import that binds `name` comes from (or null). */
function sourceOfName(path: string, text: string, name: string): string | null {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier))
      continue
    const named = statement.importClause?.namedBindings
    if (named !== undefined && ts.isNamedImports(named))
      if (named.elements.some((element) => element.name.text === name))
        return statement.moduleSpecifier.text
  }
  return null
}

/** Module specifiers under `prefix` that a file imports values from (type-only imports and type-only names excluded). */
function valueImportsFrom(path: string, text: string, prefix: string): string[] {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
  const hits: string[] = []
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier))
      continue
    const specifier = statement.moduleSpecifier.text
    if (!specifier.startsWith(prefix)) continue
    const clause = statement.importClause
    if (clause === undefined) {
      hits.push(specifier)
      continue
    }
    if (clause.isTypeOnly) continue
    const named = clause.namedBindings
    const valueNamed =
      named !== undefined &&
      (ts.isNamespaceImport(named) || named.elements.some((element) => !element.isTypeOnly))
    if (clause.name !== undefined || valueNamed) hits.push(specifier)
  }
  return hits
}

/** Every name a file exports (declarations and `export { … }` / `export type { … }` clauses), sorted. */
function exportedNames(path: string, text: string): string[] {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
  const names: string[] = []
  for (const statement of source.statements) {
    if (ts.isExportDeclaration(statement) && statement.exportClause !== undefined) {
      if (ts.isNamedExports(statement.exportClause))
        names.push(...statement.exportClause.elements.map((element) => element.name.text))
      continue
    }
    const exported = ts.canHaveModifiers(statement)
      ? (ts.getModifiers(statement) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
      : false
    if (!exported) continue
    if (ts.isVariableStatement(statement))
      for (const declaration of statement.declarationList.declarations)
        if (ts.isIdentifier(declaration.name)) names.push(declaration.name.text)
    if (
      (ts.isFunctionDeclaration(statement) ||
        ts.isClassDeclaration(statement) ||
        ts.isInterfaceDeclaration(statement) ||
        ts.isTypeAliasDeclaration(statement)) &&
      statement.name !== undefined
    )
      names.push(statement.name.text)
  }
  return names.sort()
}

/** Module specifiers of a file that leave the module through anything but another context's exact `public/` entry. */
function crossContextInternals(text: string, ownContext: string): string[] {
  return specifiersIn(text).filter((specifier) => {
    const match = /^@\/modules\/([a-z-]+)\/(.+)$/.exec(specifier)
    if (match === null || match[1] === ownContext) return false
    return !/^public\/(?:commands|queries|participants|events|operations|types)$/.test(match[2]!)
  })
}

describe('RFC-476 —— R1 销账与方向', () => {
  test('队列在 task-execution、不取 collaboration；collaboration 只经 task-execution public 进队列；删除实现不取自己的 public', () => {
    expect(specifiersIn(read(QUEUE)).filter((s) => s.startsWith('@/modules/'))).toEqual([])
    expect(crossContextInternals(read(LOCK), 'collaboration')).toEqual([])
    // Positive control: collaboration's adapter does take the queue's contract type from task-execution's public entry
    // (RFC-711: the instance arrives in the participant bindings), and collaboration's review and collaborator writers
    // go through the adapter.
    expect(sourceOfName(LOCK, read(LOCK), 'TaskReviewMutationQueue')).toBe(
      '@/modules/task-execution/public/participants',
    )
    // RFC-674: the collaborator writer (`application/taskMembership.ts`) takes the lock as a port, which the composition
    // binds to the adapter.
    // RFC-685 / RFC-686: the review decision's and the route operations' node-keyed lock is the lock port the session
    // and route store build from the adapter.
    for (const [path, name, from] of [
      [
        CO + 'infrastructure/review/reviewRouteStore.ts',
        'createReviewNodeMutationLock',
        '../reviewMutationLock',
      ],
      [
        CO + 'infrastructure/review/reviewDecisionSession.ts',
        'createReviewNodeMutationLock',
        '../reviewMutationLock',
      ],
      // RFC-687: the dispatch's task-keyed lock is the lock port its store builds from the adapter.
      [
        CO + 'infrastructure/review/reviewDispatchStore.ts',
        'createTaskReviewMutationLock',
        '../reviewMutationLock',
      ],
      [
        CO + 'composition.ts',
        'createTaskReviewMutationLock',
        './infrastructure/reviewMutationLock',
      ],
    ] as const)
      expect([path, name, sourceOfName(path, read(path), name)]).toEqual([path, name, from])
    // Negative control: a deep import of the queue implementation is reported.
    expect(
      crossContextInternals(
        [
          "import { withTaskReviewMutationLock } from '@/modules/task-execution/infrastructure/reviewMutationQueue'",
          "import { taskReviewMutationQueue } from '@/modules/task-execution/public/participants'",
        ].join('\n'),
        'collaboration',
      ),
    ).toEqual(['@/modules/task-execution/infrastructure/reviewMutationQueue'])
    for (const path of [DELETE, DELETE_USE_CASE])
      expect(
        specifiersIn(read(path)).filter((specifier) =>
          /^(?:@\/modules\/task-execution\/public\/|(?:\.\.\/)+public\/)/.test(specifier),
        ),
      ).toEqual([])
  })

  test('删除实现不取 collaboration：协作一半是 task-execution 自有的端口，由组合根注入 collaboration 的实现', () => {
    for (const path of [DELETE, DELETE_USE_CASE])
      expect(
        specifiersIn(read(path)).filter((s) => s.startsWith('@/modules/collaboration/')),
      ).toEqual([])
    // Positive control: the port the delete takes is task-execution's own.
    expect(sourceOfName(DELETE, read(DELETE), 'TaskDeletionCollaborationInTx')).toBe(
      '../application/ports/taskDeletionCollaboration',
    )
    // Negative control: the value-import reader reports a value import and ignores a type-only one.
    expect(
      valueImportsFrom(
        DELETE,
        [
          "import { createTaskDeletionCollaborationParticipantInTx } from '@/modules/collaboration/public/participants'",
          "import type { TaskDeletionCollaborationParticipant } from '@/modules/collaboration/public/types'",
        ].join('\n'),
        '@/modules/collaboration/',
      ),
    ).toEqual(['@/modules/collaboration/public/participants'])
    const root = read('bootstrap/daemonModules/taskExecution.ts')
    expect(root).toContain(
      'taskDeletionCollaboration: createTaskDeletionCollaborationParticipantInTx,',
    )
    expect(
      sourceOfName(
        'bootstrap/daemonModules/taskExecution.ts',
        root,
        'createTaskDeletionCollaborationParticipantInTx',
      ),
      // RFC-481: bootstrap takes the factory from collaboration's composition (it left public/participants).
    ).toBe('@/modules/collaboration/composition')
  })
})

describe('RFC-476 —— 合同与 public 收口', () => {
  test('task-execution public 只交队列的合同类型（RFC-711：实例按应用构造，经参与者绑定交给 collaboration）', () => {
    expect('taskReviewMutationQueue' in taskExecutionParticipants).toBe(false)
    expect(
      exportedNames(TE + 'public/participants.ts', read(TE + 'public/participants.ts')).filter(
        (name) => /^TaskReview|^taskReviewMutationQueue$/.test(name),
      ),
    ).toEqual(['TaskReviewMutationQueue'])
    expect(Object.keys(createTaskReviewMutationQueue()).sort()).toEqual([
      'reserve',
      'run',
      'serialize',
      'serializeAfterLookup',
    ])
  })

  test('task-execution public 不再交出只剩删除实现在取的符号', () => {
    const withdrawn = [
      'ActiveTaskExecutionParticipant',
      'TaskDeletionParticipant',
      'TaskDeletionQueries',
      'TerminalMaintenanceStore',
      'assertTerminalMaintenanceClaimTx',
      'createTaskDeletionParticipantInTx',
      'createTaskDeletionQueries',
      'createTerminalMaintenanceStore',
      'transitionTerminalMaintenanceClaimTx',
    ]
    const exported = [
      ...exportedNames(TE + 'public/participants.ts', read(TE + 'public/participants.ts')),
      ...exportedNames(TE + 'public/queries.ts', read(TE + 'public/queries.ts')),
    ]
    expect(withdrawn.filter((name) => exported.includes(name))).toEqual([])
    for (const name of withdrawn) {
      expect([name, name in taskExecutionParticipants]).toEqual([name, false])
      expect([name, name in taskExecutionQueries]).toEqual([name, false])
    }
    // Positive control: the export reader sees what the entry still offers.
    // RFC-478 withdrew `createTaskPreparationParticipantInTx`; RFC-482 moved its sibling factory to the
    // composition-time bindings, so the control is the consumed-inputs projection the entry still offers.
    expect(exported).toContain('prepareConsumedInputs')
    expect(exported).toContain('TaskExecutionPermits')
  })

  test('bootstrap 的删除恢复取自 composition/bootRecovery，与恢复实现是同一函数', () => {
    expect(composedRecovery).toBe(recoverInterruptedTaskDeletes)
    expect(
      sourceOfName(
        'bootstrap/daemonApplication.ts',
        read('bootstrap/daemonApplication.ts'),
        'recoverInterruptedTaskDeletes',
      ),
    ).toBe('@/modules/task-execution/composition/bootRecovery')
  })
})

describe('RFC-476 —— 评审变更队列的行为', () => {
  let n = 0
  // RFC-711: one queue per application; this suite drives one.
  const taskReviewMutationQueue = createTaskReviewMutationQueue()
  const reserveTaskReviewMutationSlot = taskReviewMutationQueue.reserve
  const taskId = () => `rfc476-task-${process.pid}-${++n}`
  const gate = () => {
    let open: () => void = () => {}
    const opened = new Promise<void>((resolve) => {
      open = resolve
    })
    return { open, opened }
  }

  test('同一任务串行：后来者等前一个做完', async () => {
    const id = taskId()
    const order: string[] = []
    const started = gate()
    const first = gate()
    const a = taskReviewMutationQueue.serialize(id, {
      run: async () => {
        order.push('a:start')
        started.open()
        await first.opened
        order.push('a:end')
        return 'a'
      },
    })
    const b = taskReviewMutationQueue.serialize(id, {
      run: async () => {
        order.push('b')
        return 'b'
      },
    })
    await started.opened
    expect(order).toEqual(['a:start'])
    first.open()
    expect(await Promise.all([a, b])).toEqual(['a', 'b'])
    expect(order).toEqual(['a:start', 'a:end', 'b'])
  })

  test('不同任务并行', async () => {
    const [x, y] = [taskId(), taskId()]
    const held = gate()
    const order: string[] = []
    const a = taskReviewMutationQueue.serialize(x, {
      run: async () => {
        await held.opened
        order.push('x')
      },
    })
    await taskReviewMutationQueue.serialize(y, {
      run: async () => {
        order.push('y')
      },
    })
    expect(order).toEqual(['y'])
    held.open()
    await a
    expect(order).toEqual(['y', 'x'])
  })

  test('reserve 在调用时同步取号：先取号者先跑，即使后来者先入队', async () => {
    const id = taskId()
    const order: string[] = []
    const enter = reserveTaskReviewMutationSlot(id)
    const later = taskReviewMutationQueue.serialize(id, {
      run: async () => {
        order.push('serialize')
      },
    })
    await Promise.resolve()
    const reserved = enter(async () => {
      order.push('reserve')
      return 7
    })
    expect(await reserved).toBe(7)
    await later
    expect(order).toEqual(['reserve', 'serialize'])
  })

  test('已发出的作用域解析排在之后的 task 键入口前面（先发出者先入队）', async () => {
    const id = taskId()
    const order: string[] = []
    const lookup = gate()
    let resolveLookup: (value: string | null) => void = () => {}
    const pending = new Promise<string | null>((resolve) => {
      resolveLookup = resolve
    })
    const scoped = taskReviewMutationQueue.serializeAfterLookup(pending, {
      run: async () => {
        order.push('scoped')
        return 'scoped'
      },
      missing: async () => {
        throw new Error('unexpected missing')
      },
    })
    // Issued after the lookup: it must wait for the lookup to join first.
    const keyed = taskReviewMutationQueue.serialize(id, {
      run: async () => {
        order.push('keyed')
        return 'keyed'
      },
    })
    lookup.open()
    await lookup.opened
    await Promise.resolve()
    expect(order).toEqual([])
    resolveLookup(id)
    expect(await Promise.all([scoped, keyed])).toEqual(['scoped', 'keyed'])
    expect(order).toEqual(['scoped', 'keyed'])
  })

  test('解析不到任务时走 missing、不入队；同步抛出的 missing 以拒绝交回', async () => {
    let ran = false
    const outcome = taskReviewMutationQueue.serializeAfterLookup(Promise.resolve(null), {
      run: async () => {
        ran = true
        return 'ran'
      },
      missing: () => {
        throw new Error('rfc476 not found')
      },
    })
    await expect(outcome).rejects.toThrow('rfc476 not found')
    expect(ran).toBe(false)
  })

  test('失败的工作不毒化后来者', async () => {
    const id = taskId()
    const failing = taskReviewMutationQueue.serialize(id, {
      run: async () => {
        throw new Error('rfc476 probe failure')
      },
    })
    const next = taskReviewMutationQueue.serialize(id, { run: async () => 'ok' })
    await expect(failing).rejects.toThrow('rfc476 probe failure')
    expect(await next).toBe('ok')
  })

  test('做完的工作不在进程里留下东西', async () => {
    const queue = createTaskReviewMutationQueue()
    const before = livePromises()
    for (let index = 0; index < 5_000; index += 1) await queue.run(`task-${index}`, async () => {})
    expect(livePromises() - before).toBeLessThan(500)
    // The queue outlives the count, and with it whatever it might have kept.
    await queue.run('task-0', async () => {})
  })
})
