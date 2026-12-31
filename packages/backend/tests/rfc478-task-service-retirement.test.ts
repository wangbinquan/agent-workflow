// RFC-478 — `services/task.ts` 按内容分层归 task-execution（RFC-294 W9-D，task-execution 一族收尾）。
//
// 锁六件事：
// ① 旧文件不回来、没有人取旧路径，不再由本文件逐条查（RFC-735）：旧的顶层目录由 `architecture/rfc317-module-boundary.test.ts` 的
//    顶层名单盖住，没有人取的文件由「生产可达」盖住，取一个不存在的文件编译不过；workflow 的路径过滤由 `ci-workflow-path-filters` 查，
//    文档的相对链接由 CI 的链接检查查。
// ② 同 ①：`R1` 由架构报告全仓判定。
// ③ 按内容分层（RFC-294 C10）：定义处的导出清单；两个 domain 文件不取 `node:` / `@/db` / `drizzle-orm`；同步预览的 application 文件
//    不取 infrastructure 与 legacy；新的延后准备 infrastructure 文件不取 source-control（只经 task 自有的准备绑定，带负对照）。
// ④ 延后准备的绑定必填；绑定的组成员解析与 `groupName` 同一段解析；空清理账本与 source-control 构造的逐字段相同。
// ⑤ 失去模块外生产消费方的 public 符号已撤出（含随工厂失去读者的返回类型与 source-control 的组布局解析，带正对照）；测试专用出口与零调用方的停机函数不在 src。
// ⑥ 同步预览读端口的行为：四个读与直接查询同值（双引擎）。
// 行为由既有用例覆盖（都改走新位置）：延后准备（`rfc287-t13` / `t14` / `t14b`、`rfc359-w5hn`、`rfc363` 一族、`rfc395-a3`）、同步预览
// （`rfc109`、`rfc359-w58`）、任务详情与失败码（`rfc203`、`rfc395-a7`）、运行时选项（`rfc103`、`scheduler-subagent-live-capture-passthrough`）。
import { describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import ts from 'typescript'
import { describeEachProvider } from './helpers/eachProvider'
import { nodeRunFixture, nodeRunOutputFixture } from './helpers/model'
import { seedTask } from './helpers/questionDispatchFixture'
import { createMaterializedSpaceCleanup } from '@/modules/source-control/infrastructure/workspaceMaterializer'
import { createWorkflowSyncPreviewReads } from '@/modules/task-execution/infrastructure/workflowSyncPreviewReads'
import { createNodeOutputQueries } from '@/modules/task-execution/infrastructure/nodeOutputQueries'
import { createNodeRunQueries } from '@/modules/task-execution/infrastructure/nodeRunQueries'
import { createRunSelectionReader } from '@/modules/task-execution/infrastructure/runSelection/table/reader'
import { createTaskTriggerQueries } from '@/modules/task-execution/infrastructure/taskTriggerQueries'
import * as taskExecutionParticipants from '@/modules/task-execution/public/participants'
import * as taskExecutionQueries from '@/modules/task-execution/public/queries'
import * as sourceControlQueries from '@/modules/source-control/public/queries'
const SRC = resolve(import.meta.dir, '..', 'src')
const TE = 'modules/task-execution/'
const slash = (path: string) => path.split('\\').join('/')
const read = (path: string) => readFileSync(join(SRC, path), 'utf8')
const codeOnly = (text: string) =>
  text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')

function walk(dir: string, pattern = /\.[cm]?tsx?$/): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir).flatMap((name) => {
    if (name === 'node_modules' || name === 'dist') return []
    const path = join(dir, name)
    return statSync(path).isDirectory() ? walk(path, pattern) : pattern.test(name) ? [path] : []
  })
}

/** Every module specifier a file references: static (incl. empty `import {}`), side-effect, re-export, type, dynamic, require. */
const specifiersIn = (text: string) =>
  ts.preProcessFile(text, true, true).importedFiles.map((file) => file.fileName)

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

describe('RFC-478 —— 按内容分层', () => {
  test('定义处的导出清单', () => {
    const expectations: ReadonlyArray<readonly [string, readonly string[]]> = [
      [
        TE + 'domain/builtinWorkflowLayout.ts',
        [
          'layoutBuiltinWorkflowSnapshot',
          'layoutBuiltinWorkflowSnapshotJson',
          'projectWorkflowSnapshotForRead',
        ],
      ],
      [
        TE + 'domain/workflowSyncPreview.ts',
        [
          'SyncedNodeRun',
          'buildSyncRunSummary',
          'builtinWorkflowSyncPreview',
          'notSyncableWorkflowPreview',
          'parseSnapshotDefinition',
          'workflowSyncGateReason',
          'wrappersInTheMiddle',
        ],
      ],
      [
        TE + 'application/workflowSyncPreviewQuery.ts',
        ['WorkflowSyncPreviewValidation', 'computeWorkflowSyncPreview'],
      ],
      [TE + 'application/ports/workflowSyncPreviewReads.ts', ['WorkflowSyncPreviewReads']],
      [
        TE + 'application/resumeRollbackTargets.ts',
        ['selectResumeRollbackTargets', 'selectSyncRollbackTargets'],
      ],
      [TE + 'infrastructure/workflowSyncPreviewReads.ts', ['createWorkflowSyncPreviewReads']],
      [
        TE + 'infrastructure/deferredRepositoryPreparation.ts',
        [
          'DeferredRepositoryPreparationDependencies',
          'createDeferredRepositoryPreparationMechanics',
          'createDeferredRepositoryPreparationReader',
        ],
      ],
      [TE + 'infrastructure/taskDetailRead.ts', ['getTask', 'loadTaskFailureCodes']],
      [
        TE + 'composition/taskDriveRuntimeOptions.ts',
        ['TaskDriveRuntimeConfiguration', 'TaskDriveRuntimeOptions', 'runtimeConfigOpts'],
      ],
      [
        TE + 'composition/deferredRepositoryPreparation.ts',
        ['composeDeferredRepositoryPreparation', 'composeDeferredRepositoryPreparationStep'],
      ],
    ]
    for (const [path, names] of expectations)
      expect([path, exportedNames(path, read(path))]).toEqual([path, [...names].sort()])
  })

  test('domain 纯；同步预览的 application 不取 infrastructure 与 legacy', () => {
    for (const path of [
      TE + 'domain/builtinWorkflowLayout.ts',
      TE + 'domain/workflowSyncPreview.ts',
    ])
      expect([
        path,
        specifiersIn(read(path)).filter(
          (s) =>
            s.startsWith('node:') ||
            s.startsWith('@/platform/persistence/sqlite/') ||
            s === 'drizzle-orm',
        ),
      ]).toEqual([path, []])
    const fencedApplication = (text: string) =>
      specifiersIn(text).filter(
        (s) =>
          /(?:^|\/)infrastructure(?:\/|$)/.test(s) ||
          /^@\/(?:platform\/websocket|platform\/mcp|platform\/persistence\/sqlite)\//.test(s) ||
          s === 'drizzle-orm',
      )
    for (const path of [
      TE + 'application/workflowSyncPreviewQuery.ts',
      TE + 'application/ports/workflowSyncPreviewReads.ts',
      TE + 'application/resumeRollbackTargets.ts',
    ])
      expect([path, fencedApplication(read(path))]).toEqual([path, []])
    // Negative control: the same reader reports an infrastructure and a transport import.
    expect(
      fencedApplication(
        "import { x } from '../infrastructure/nodeRunQueries'\nimport { y } from '@/platform/mcp/server'\n",
      ),
    ).toEqual(['../infrastructure/nodeRunQueries', '@/platform/mcp/server'])
  })

  test('延后准备的 infrastructure 不取 source-control，只经 task 自有的准备绑定', () => {
    const sourceControl = (text: string) =>
      specifiersIn(text).filter((s) => s.startsWith('@/modules/source-control/'))
    const preparation = read(TE + 'infrastructure/deferredRepositoryPreparation.ts')
    expect(sourceControl(preparation)).toEqual([])
    expect(preparation).toContain(
      "import type { TaskRepositoryPreparationBinding } from './repositoryPreparationBinding'",
    )
    // Negative control: a deep import of source-control's composition is reported.
    expect(
      sourceControl(
        "import { cleanupMaterializedSpaceLease } from '@/modules/source-control/composition'",
      ),
    ).toEqual(['@/modules/source-control/composition'])
  })
})

describe('RFC-478 —— 准备绑定与清理账本', () => {
  test('绑定必填；组成员解析与 groupName 同一段解析', () => {
    const preparation = read(TE + 'infrastructure/deferredRepositoryPreparation.ts')
    expect(preparation).toContain(
      '  readonly repositoryPreparation: TaskRepositoryPreparationBinding\n',
    )
    expect(preparation).not.toContain('repositoryPreparation?:')
    // The deleted no-binding fallback took `repositoryWorkspace`; only a comment still names it.
    expect(codeOnly(preparation)).not.toContain('repositoryWorkspace')
    // RFC-725: the stale-preparation reclaim (with its group member resolution) moved into source-control; the binding
    // offers it whole.
    expect(read(TE + 'infrastructure/repositoryPreparationBinding.ts')).toContain(
      '  reclaimStalePreparation(task: StalePreparationTask, log: Logger): Promise<void>\n',
    )
    // RFC-499: the preparation binding moved from composition/repositoryPreparation.ts into infrastructure.
    const binding = read('modules/source-control/infrastructure/repositoryPreparationBridge.ts')
    const resolution =
      '        await resolveRepoGroupLayout(\n' +
      '          composeRepositoryWorkspaceStore(input.db, input.taskPorts),\n' +
      '          groupId,\n' +
      '        )\n'
    const groupName = binding.indexOf('    async groupName(groupId: string): Promise<string> {')
    expect(groupName).toBeGreaterThan(0)
    expect(binding.slice(groupName, binding.indexOf('    legacy: {', groupName))).toContain(
      resolution,
    )
    // The reclaim resolves the members with the same resolution over the same store.
    const reclaim = read('modules/source-control/infrastructure/local/stalePreparationReclaim.ts')
    expect(reclaim).toContain(
      '      const layout = await resolveRepoGroupLayout(\n' +
        '        composeRepositoryWorkspaceStore(input.db, input.taskPorts),\n' +
        '        task.repoGroupId,\n' +
        '      )\n' +
        '      for (const cachedRepoId of layout.repos.map((repository) => repository.cachedRepoId)) {\n',
    )
  })

  test('空清理账本与 source-control 构造的逐字段相同', () => {
    expect(createMaterializedSpaceCleanup('rfc478-task', null)).toEqual({
      taskId: 'rfc478-task',
      ownedRoot: null,
      worktrees: [],
      state: 'owned',
      report: null,
    })
    expect(read(TE + 'infrastructure/deferredRepositoryPreparation.ts')).toContain(
      '      const cleanup: MaterializedSpaceCleanup = {\n' +
        '        taskId: descriptor.taskId,\n' +
        '        ownedRoot: null,\n' +
        '        worktrees: [],\n' +
        "        state: 'owned',\n" +
        '        report: null,\n' +
        '      }\n',
    )
  })
})

describe('RFC-478 —— public 收口与测试专用出口', () => {
  test('失去模块外生产消费方的 public 符号已撤出', () => {
    const withdrawn: ReadonlyArray<readonly [string, Record<string, unknown>, readonly string[]]> =
      [
        [
          TE + 'public/queries.ts',
          taskExecutionQueries,
          [
            'createRunHistoryBatchSnapshot',
            'createTaskDetailQueries',
            'createTaskPreparationQueries',
            'resolveTaskLaunchRuntimeConfiguration',
            'TaskDetailQueries',
            'TaskLaunchConfigurationQueries',
            'TaskPreparationQueries',
          ],
        ],
        [
          TE + 'public/participants.ts',
          taskExecutionParticipants,
          [
            'builtinWorkflowSyncPreview',
            'createLocalEffectAttemptObserver',
            'createTaskPreparationParticipantInTx',
            'setNodeRunStatusInTransaction',
            'taskExecutionModule',
            'TaskPreparationParticipant',
            'workflowSyncGateReason',
          ],
        ],
        // The retry reclaim was source-control's last outside reader; it now resolves group members through the binding.
        [
          'modules/source-control/public/queries.ts',
          sourceControlQueries,
          ['resolveRepoGroupLayout'],
        ],
      ]
    for (const [path, namespace, names] of withdrawn) {
      const exported = exportedNames(path, read(path))
      for (const name of names) {
        expect([path, name, exported.includes(name)]).toEqual([path, name, false])
        expect([name, name in namespace]).toEqual([name, false])
      }
    }
    // Positive control: the reader sees what the entries still offer.
    expect(exportedNames(TE + 'public/queries.ts', read(TE + 'public/queries.ts'))).toContain(
      'createRunHistorySnapshot',
    )
    expect('currentTaskExecutionContext' in taskExecutionParticipants).toBe(true)
    // RFC-480 retired `public/operations` as a whole: the three names RFC-478 withdrew from it are in no surviving
    // entry either (the namespace import of that file went with it).
    expect(existsSync(join(SRC, TE + 'public/operations.ts'))).toBe(false)
    for (const entry of ['commands', 'queries', 'participants', 'types', 'events']) {
      const path = TE + `public/${entry}.ts`
      const exported = exportedNames(path, read(path))
      for (const name of ['mintNodeRun', 'setNodeRunStatus', 'setTaskStatus'])
        expect([path, name, exported.includes(name)]).toEqual([path, name, false])
    }
    expect(
      exportedNames(TE + 'public/participants.ts', read(TE + 'public/participants.ts')),
    ).toContain('currentTaskExecutionContext')
  })

  test('测试专用出口与零调用方的停机函数不在 src', () => {
    const declared = walk(SRC).flatMap((path) => {
      const text = readFileSync(path, 'utf8')
      return [
        'function isTaskActive(',
        'function abortAllActiveTasks(',
        'function shutdownActiveTaskExecutions(',
        'interface TaskContinuationDependencies ',
      ]
        .filter((needle) => text.includes(needle))
        .map((needle) => `${slash(relative(SRC, path))}: ${needle}`)
    })
    expect(declared).toEqual([])
  }, 60_000)
})

describeEachProvider('RFC-478 —— 同步预览读端口', (harness) => {
  test('四个读与直接查询同值', async () => {
    const taskId = `rfc478-task-${process.pid}`
    await seedTask(harness.db, taskId)
    await nodeRunFixture(harness.db, {
      id: `${taskId}-a0`,
      taskId,
      nodeId: 'a',
      status: 'done',
      retryIndex: 0,
      iteration: 0,
    })
    await nodeRunFixture(harness.db, {
      id: `${taskId}-a1`,
      taskId,
      nodeId: 'a',
      status: 'failed',
      retryIndex: 1,
      iteration: 0,
    })
    await nodeRunOutputFixture(harness.db, {
      nodeRunId: `${taskId}-a0`,
      portName: 'answer',
      content: 'rfc478',
      kind: 'markdown',
    })
    const reads = createWorkflowSyncPreviewReads(harness.db)
    expect(await reads.listNodeRuns(taskId)).toEqual(
      await createNodeRunQueries(harness.db).list({ taskId }),
    )
    const direct = (
      await createRunSelectionReader(harness.db).familyHistory(
        taskId,
        { nodeId: 'a' },
        { topLevelOnly: true, statusIn: ['done'] },
      )
    ).at(-1)
    const freshest = await reads.freshestDoneTopLevelRunId(taskId, 'a')
    expect(freshest).toBe(direct?.id ?? null)
    // Positive control: the done run is found even though a later failed attempt exists.
    expect(freshest).toBe(`${taskId}-a0`)
    expect(await reads.freshestDoneTopLevelRunId(taskId, 'missing-node')).toBeNull()
    expect(await reads.producedPorts([`${taskId}-a0`])).toEqual(
      await createNodeOutputQueries(harness.db).listProducedPorts([`${taskId}-a0`]),
    )
    expect((await reads.producedPorts([`${taskId}-a0`])).map((row) => row.portName)).toEqual([
      'answer',
    ])
    expect(await reads.frozenTriggerContext(taskId)).toEqual(
      await createTaskTriggerQueries(harness.db).frozenContext(taskId),
    )
  })
})
