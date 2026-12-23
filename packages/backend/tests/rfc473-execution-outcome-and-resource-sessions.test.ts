// RFC-473 — 执行结果投影与资源会话归 task-execution：`services/execution/{outcome,types,taskExecutionResources}.ts` 迁入（RFC-294 W9-D 第二十步）。
//
// 锁五件事：
// ① 旧文件不回来、没有人取旧路径，不再由本文件逐条查（RFC-735）：旧的顶层目录由 `architecture/rfc317-module-boundary.test.ts` 的
//    顶层名单盖住，没有人取的文件由「生产可达」盖住，取一个不存在的文件编译不过；workflow 的路径过滤由 `ci-workflow-path-filters` 查，
//    文档的相对链接由 CI 的链接检查查。
// ② 新位置的形状：投影文件的导出名（含随迁的 `ExecutionOutcome`）；资源会话文件的导出名，且它不再转出任何东西（那 3 条 `R1` 就是转出）。
// ③ 依赖方向：两个新文件不取本模块 public 的值（模块内取定义处，AST 判定带正负对照）；三处投影调用方、七处资源会话调用方取新位置；
//    `bootstrap/httpRoutes.ts` 与 `services/task.ts` 的两个类型取自 `public/commands`。
// ④ public 收回：`public/queries` 不再转出 `workgroupLaunchMode`（生产上只有投影取它）。
// ⑤ 清单不失明：`commons-manifest.json` 的每个内核文件都在（`rfc317-identity-dispatch` 读不到文件时静默跳过），投影内核指向新位置。
// 行为由既有用例覆盖（都改取新位置）：`rfc243-execution-outcome`（四种执行的投影，`getExecutionOutcome` 两引擎都跑）、资源绑定类用例等。
import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import ts from 'typescript'

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..')
const SRC = resolve(import.meta.dir, '..', 'src')
const TE = 'modules/task-execution/'
const OUTCOME = `${TE}infrastructure/executionOutcome.ts`
const RESOURCES = `${TE}infrastructure/taskExecutionResources.ts`
const slash = (path: string) => path.split('\\').join('/')
const read = (path: string) => readFileSync(join(SRC, path), 'utf8')

/** Resolve an import specifier to a `src/`-relative path stem (alias and relative forms), or null. */
function targetOf(from: string, specifier: string): string | null {
  if (specifier.startsWith('@/')) return specifier.slice(2).replace(/\.[cm]?tsx?$/, '')
  if (!specifier.startsWith('.')) return null
  const rel = slash(relative(SRC, resolve(from, '..', specifier)))
  return rel.startsWith('..') ? null : rel.replace(/\.[cm]?tsx?$/, '')
}

/** Value imports (not type-only) a module file takes from task-execution's own public entries. */
function ownPublicValueImports(path: string, text: string): string[] {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
  const found: string[] = []
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier))
      continue
    const specifier = statement.moduleSpecifier.text
    const target = targetOf(path, specifier)
    if (target === null || !target.startsWith(`${TE}public/`)) continue
    const clause = statement.importClause
    const named = clause?.namedBindings
    const typeOnly =
      clause !== undefined &&
      (clause.isTypeOnly ||
        (clause.name === undefined &&
          named !== undefined &&
          ts.isNamedImports(named) &&
          named.elements.length > 0 &&
          named.elements.every((element) => element.isTypeOnly)))
    if (!typeOnly) found.push(specifier)
  }
  return found
}

/** Names a file exports by declaration (not re-exports), plus whether it re-exports anything. */
function exportShape(path: string, text: string) {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
  const names: string[] = []
  let reExports = 0
  for (const statement of source.statements) {
    if (ts.isExportDeclaration(statement)) {
      reExports += 1
      continue
    }
    const exported =
      ts.canHaveModifiers(statement) &&
      (ts.getModifiers(statement) ?? []).some(
        (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
      )
    if (!exported) continue
    if (
      (ts.isFunctionDeclaration(statement) ||
        ts.isInterfaceDeclaration(statement) ||
        ts.isTypeAliasDeclaration(statement)) &&
      statement.name !== undefined
    )
      names.push(statement.name.text)
  }
  return { names: names.sort(), reExports }
}

/** The single import declaration that brings `name` into `text`, as its module specifier (or null). */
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

describe('RFC-473 —— 新位置的形状', () => {
  test('投影文件：原有导出加随迁的 ExecutionOutcome，不转出别处', () => {
    expect(exportShape(OUTCOME, read(OUTCOME))).toEqual({
      names: [
        'ExecutionOutcome',
        'OutcomeOutputRow',
        'OutcomeRunRow',
        'OutcomeTaskRow',
        'WorkgroupOutcomeInput',
        'getExecutionOutcome',
        'projectExecutionOutcome',
      ],
      reExports: 0,
    })
  })

  test('资源会话文件：五个函数与五个类型，不再转出任何东西', () => {
    expect(exportShape(RESOURCES, read(RESOURCES))).toEqual({
      names: [
        'TaskAgentInjectionResolution',
        'TaskAgentResolvedInjectionSpec',
        'TaskAgentResourceSession',
        'TaskExecutionInjectionResolution',
        'TaskExecutionResolvedInjectionSpec',
        'createTaskAgentResourceSession',
        'loadTaskExecutionResourceSnapshot',
        'resolveSyntheticTaskAgentInjection',
        'resolveSyntheticTaskExecutionInjection',
        'resolveTaskAgentInjection',
      ],
      reExports: 0,
    })
  })
})

describe('RFC-473 —— 依赖方向', () => {
  test('两个新文件不取本模块 public 的值；调用方取新位置', () => {
    for (const path of [OUTCOME, RESOURCES])
      expect([path, ownPublicValueImports(join(SRC, path), read(path))]).toEqual([path, []])
    // Positive control: the projection still takes its read-model type from where it is defined (public/types), type-only.
    expect(sourceOfName(OUTCOME, read(OUTCOME), 'TaskExecutionOutcomeReadModel')).toBe(
      '../public/types',
    )
    for (const [file, name, from] of [
      [
        'composition/actionExecutionEnvironment.ts',
        'getExecutionOutcome',
        '../infrastructure/executionOutcome',
      ],
      [
        'composition/childCallNodeExecution.ts',
        'getExecutionOutcome',
        '../infrastructure/executionOutcome',
      ],
      [
        'composition/digitalEmployeeExecution.ts',
        'projectExecutionOutcome',
        '../infrastructure/executionOutcome',
      ],
      [
        'composition/taskEngineApplication.ts',
        'createTaskAgentResourceSession',
        '../infrastructure/taskExecutionResources',
      ],
      [
        'composition/taskMechanicsState.ts',
        'TaskAgentResourceSession',
        '../infrastructure/taskExecutionResources',
      ],
      [
        'composition/agentNodeExecution.ts',
        'resolveSyntheticTaskAgentInjection',
        '../infrastructure/taskExecutionResources',
      ],
      [
        'composition/commitPushBinding.ts',
        'resolveSyntheticTaskAgentInjection',
        '../infrastructure/taskExecutionResources',
      ],
      [
        'composition/mergeConflictResolution.ts',
        'resolveSyntheticTaskAgentInjection',
        '../infrastructure/taskExecutionResources',
      ],
      [
        'composition/taskEngineRuntimeOptions.ts',
        'TaskExecutionResourceBinding',
        '../application/ports/taskExecutionResourceSnapshots',
      ],
      [
        'infrastructure/taskExecutionRuntimeParticipants.ts',
        'TaskExecutionResourceBinding',
        '../application/ports/taskExecutionResourceSnapshots',
      ],
      // RFC-478: the sync preview (services/task.ts's last use of the authority type) moved inside the module.
      [
        'application/workflowSyncPreviewQuery.ts',
        'TaskExecutionResourceAuthority',
        './ports/taskExecutionResourceSnapshots',
      ],
    ] as const)
      expect([file, sourceOfName(TE + file, read(TE + file), name)]).toEqual([file, from])
    expect(
      sourceOfName(
        'bootstrap/httpRoutes.ts',
        read('bootstrap/httpRoutes.ts'),
        'TaskExecutionResourceBinding',
      ),
    ).toBe('@/modules/task-execution/public/commands')
  })

  test('负对照：本模块 public 的值导入与混合导入认得出，纯类型导入不算', () => {
    const probe = join(SRC, TE, 'infrastructure', 'probe.ts')
    expect(
      ownPublicValueImports(
        probe,
        [
          "import { a } from '../public/queries'",
          "import { type B, c } from '@/modules/task-execution/public/types'",
          "import type { D } from '../public/types'",
          "import { type E } from '../public/commands'",
          "import { f } from '../domain/taskSubject'",
          "import { g } from '@/modules/collaboration/public/queries'",
        ].join('\n'),
      ),
    ).toEqual(['../public/queries', '@/modules/task-execution/public/types'])
  })

  test('public 收回：public/queries 不再转出 workgroupLaunchMode', () => {
    const queries = read(`${TE}public/queries.ts`)
    expect(queries).not.toMatch(/\bworkgroupLaunchMode\b/)
    // 正对照：读到的是真文件。RFC-480 把同处的 `decodeTaskWorkgroupConfig` 转出也撤了（模块外零消费），
    // 改取仍留在 public 的一项。
    expect(queries).toContain(
      "export { hasTaskRollbackCheckpoint } from '../domain/taskCheckpointRollback'",
    )
  })
})

describe('RFC-473 —— 清单不失明', () => {
  test('公共内核清单里的每个文件都在，投影内核指向新位置', () => {
    const manifest = JSON.parse(
      readFileSync(join(REPO_ROOT, 'architecture', 'commons-manifest.json'), 'utf8'),
    ) as {
      readonly kernels: ReadonlyArray<{ readonly id: string; readonly files?: readonly string[] }>
    }
    const missing = manifest.kernels.flatMap((kernel) =>
      (kernel.files ?? [])
        .filter((file) => !existsSync(join(REPO_ROOT, file)))
        .map((file) => `${kernel.id}: ${file}`),
    )
    expect(missing).toEqual([])
    expect(
      manifest.kernels.find((kernel) => kernel.id === 'projectexecutionoutcome')?.files,
    ).toEqual([`packages/backend/src/${OUTCOME}`])
  })
})
