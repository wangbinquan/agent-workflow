// RFC-580 — resource-catalog 的工作流、工作组任务房间与资源包路由归入模块 inbound（RFC-294 W9-D：`routes/` → 模块 `inbound/` 第五批）。
//
// 为什么存在：三个路由原样迁进 `modules/resource-catalog/inbound/http/`，挂载函数经模块的 `composition.ts` 转出，`bootstrap/httpRoutes.ts` 从那里取；只被这些
// 路由用的 22 个 public 声明（按架构报告的消费者表与 public 类型引用算到不动点）逐字移进 application / domain。锁四件事：
// ① 三个旧路径不存在；`src` / `tests` / `scripts` 里没有任何说明符再解析到它们（判据带负对照）。
// ② 三个绑定对模块的 import 只取本模块（别名只到本模块 public，相对路径只到本模块 application / domain / public）与登记过的别的模块 public
//    （资源包路由：identity-access `public/participants`）；不取 `@/db` 与 `services/`（判据带负对照）。
// ③ resource-catalog 的四个 public 文件不再导出这 22 个名字；两个新的 application 文件与 `domain/resourceKinds.ts` 声明了它们。
// ④ `bootstrap/httpRoutes.ts` 从 composition 取三个挂载函数，不再取 `@/routes/` 下的这三个文件。
//
// 覆盖范围（C12）：① 覆盖 backend 的 `src`、`tests`、`scripts` 与仓库根 `scripts` 的全部 TS / MJS 文件；② 只读三个绑定；③ 只读四个 public 文件与
// 三个落位文件；④ 只读 `bootstrap/httpRoutes.ts`。路由行为由既有用例覆盖（`rfc345-resource-catalog-contracts`、`rfc199`、`rfc209`、`rfc271-*`、`rfc187`、`rfc164`、
// `wg-readonly-claim-and-pause-reason` 与 `routes-inventory`）。
import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import ts from 'typescript'
import { RFC580_RULE } from './helpers/rfc624MigrationReferenceRules'
import { resolveMigrationSpecifiers } from './helpers/rfc624MigrationSpecifiers'

const BACKEND = resolve(import.meta.dir, '..')

const SRC = join(BACKEND, 'src')
const slash = (path: string) => path.split('\\').join('/')

/** Old location → new location (below `src`, no extension), owning module, mount function, other modules' public it may take. */
const MOVED = RFC580_RULE.moved
const OLD = new Set<string>(RFC580_RULE.oldPaths)

const RC = 'modules/resource-catalog'
/** RFC-678: the room contracts moved on into task-execution with the room. */
const ROOM_CONTRACTS = 'modules/task-execution/application/workgroup/taskRoomContracts'
/** Where each withdrawn declaration lives now (below `src`, no extension), with the public file it left. */
const RELOCATED: ReadonlyArray<readonly [string, string, readonly string[]]> = [
  [
    `${RC}/application/workflows/operationContracts`,
    `${RC}/public/types`,
    [
      'CopyWorkflowCatalogInput',
      'CreateWorkflowCatalogInput',
      'DeleteWorkflowCatalogInput',
      'DeleteWorkflowCatalogReceipt',
      'UpdateWorkflowCatalogInput',
      'UpdateWorkflowCatalogReceipt',
    ],
  ],
  [
    `${RC}/application/workflows/operationContracts`,
    `${RC}/public/operations`,
    ['WorkflowOperationDescriptors'],
  ],
  [
    ROOM_CONTRACTS,
    `${RC}/public/types`,
    [
      'WorkgroupTaskAssignmentRef',
      'WorkgroupTaskAssignmentSubmission',
      'WorkgroupTaskConfigReceipt',
      'WorkgroupTaskDecisionReceipt',
      'WorkgroupTaskDeliveryReceipt',
      'WorkgroupTaskJsonDocument',
      'WorkgroupTaskJsonSubmission',
      'WorkgroupTaskMessageReceipt',
      'WorkgroupTaskRef',
      'WorkgroupTaskSubmission',
      'WorkgroupTaskWorkflowReceipt',
    ],
  ],
  [ROOM_CONTRACTS, `${RC}/public/operations`, ['WorkgroupTaskRoomModule']],
  [ROOM_CONTRACTS, `${RC}/public/commands`, ['WorkgroupTaskRoomCommands']],
  [ROOM_CONTRACTS, `${RC}/public/queries`, ['WorkgroupTaskRoomQueries']],
  [`${RC}/domain/resourceKinds`, `${RC}/public/types`, ['PackageResourceKind']],
]

/**
 * Every module specifier a file names — imports, re-exports, `import('…')` (types and calls), `require('…')` and
 * `mock.module('…')` — resolved to a path below `src` without its extension (null when it leaves `src` or is a package).
 */
function resolvedSpecifiers(path: string, text: string): string[] {
  return resolveMigrationSpecifiers(SRC, path, text)
}

/** Names a file offers: `export { … } [from]`, `export type { … } [from]` and `export` declarations. */
function offeredNames(path: string, text: string): string[] {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
  return source.statements
    .flatMap((statement) => {
      if (
        ts.isExportDeclaration(statement) &&
        statement.exportClause !== undefined &&
        ts.isNamedExports(statement.exportClause)
      )
        return statement.exportClause.elements.map((element) => element.name.text)
      const exported =
        ts.canHaveModifiers(statement) &&
        (ts
          .getModifiers(statement)
          ?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) ??
          false)
      if (!exported) return []
      if (ts.isVariableStatement(statement))
        return statement.declarationList.declarations.flatMap((declaration) =>
          ts.isIdentifier(declaration.name) ? [declaration.name.text] : [],
        )
      return (ts.isFunctionDeclaration(statement) ||
        ts.isClassDeclaration(statement) ||
        ts.isInterfaceDeclaration(statement) ||
        ts.isTypeAliasDeclaration(statement)) &&
        statement.name !== undefined
        ? [statement.name.text]
        : []
    })
    .sort()
}

/** Module imports of a binding of module `owner` (a path below `src`) that break ②, as `<specifier> (<why>)`. */
function bindingLeaks(
  owner: string,
  allowedOtherPublic: readonly string[],
  path: string,
  text: string,
): string[] {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
  const out: string[] = []
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier))
      continue
    const specifier = statement.moduleSpecifier.text
    if (/^@\/(?:platform\/persistence\/sqlite|services)(?:\/|$)/.test(specifier)) {
      out.push(`${specifier} (legacy data or service layer)`)
      continue
    }
    if (specifier.startsWith('.')) {
      const target = slash(relative(SRC, resolve(dirname(join(SRC, path)), specifier)))
      // RFC-670: the binding's sibling `operationRefs` (its owner's operation ids) is part of the binding.
      if (
        target !== slash(join(dirname(path), 'operationRefs')) &&
        !target.startsWith(`modules/${owner}/application/`) &&
        !target.startsWith(`modules/${owner}/domain/`) &&
        !target.startsWith(`modules/${owner}/public/`)
      )
        out.push(
          `${specifier} (relative import outside this module's application / domain / public)`,
        )
      continue
    }
    if (
      specifier.startsWith('@/modules/') &&
      !specifier.startsWith(`@/modules/${owner}/public/`) &&
      !allowedOtherPublic.includes(specifier)
    )
      out.push(`${specifier} (an unlisted module entry, or this module outside public)`)
  }
  return out
}

describe('RFC-580 —— 三个绑定离开 routes/', () => {
  test('旧路径不存在，新路径存在，挂载函数还在', () => {
    for (const [old, next, , mount] of MOVED) {
      expect([old, existsSync(join(SRC, `${old}.ts`))]).toEqual([old, false])
      expect([next, existsSync(join(SRC, `${next}.ts`))]).toEqual([next, true])
      expect([
        next,
        offeredNames(`${next}.ts`, readFileSync(join(SRC, `${next}.ts`), 'utf8')).includes(mount),
      ]).toEqual([next, true])
    }
  })

  // RFC-624: this rule's full-corpus scan is registered in architecture/rfc624-migration-reference-guard.test.ts.

  test('负对照：别名、相对路径、带扩展名、动态 import、mock.module 与 import 类型都会被认出；新路径与别的路由不算', () => {
    expect(
      resolvedSpecifiers(
        join(SRC, 'main.ts'),
        "import { mountWorkflowRoutes } from '@/routes/workflows'\n" +
          "export { mountWorkgroupTaskRoutes } from './routes/workgroupTasks.ts'\n" +
          "const packages = await import('./routes/resourcePackages')\n" +
          "mock.module('@/routes/workflows', () => ({}))\n" +
          "type Room = typeof import('./routes/workgroupTasks')\n" +
          "import { mountWorkflowRoutes as next } from './modules/resource-catalog/inbound/http/workflowRoutes'\n" +
          "import { mountWorkgroupRoutes } from './routes/workgroups'\n",
      ).filter((target) => OLD.has(target)),
    ).toEqual([
      'routes/workflows',
      'routes/workgroupTasks',
      'routes/resourcePackages',
      'routes/workflows',
      'routes/workgroupTasks',
    ])
    expect(
      resolvedSpecifiers(
        join(BACKEND, 'tests', 'helpers', 'probe.ts'),
        "import { resolveMentions } from '../../src/routes/workgroupTasks'\n",
      ).filter((target) => OLD.has(target)),
    ).toEqual(['routes/workgroupTasks'])
  })
})

describe('RFC-580 —— 绑定只取本模块与登记过的别的模块 public', () => {
  test('三个绑定对模块的 import 只取本模块与登记过的入口', () => {
    for (const [, next, owner, , allowed] of MOVED)
      expect([
        next,
        bindingLeaks(owner, allowed, `${next}.ts`, readFileSync(join(SRC, `${next}.ts`), 'utf8')),
      ]).toEqual([next, []])
  })

  test('登记过的别的模块入口确实被取用（登记表不是空转）', () => {
    for (const [, next, , , allowed] of MOVED) {
      const text = readFileSync(join(SRC, `${next}.ts`), 'utf8')
      for (const specifier of allowed)
        expect([next, text.includes(`from '${specifier}'`)]).toEqual([next, true])
    }
  })

  test('负对照：未登记的别的模块、本模块 infrastructure 或 composition、legacy 数据层与越出本模块的相对路径都会被认出', () => {
    expect(
      bindingLeaks(
        'resource-catalog',
        ['@/modules/identity-access/public/participants'],
        'modules/resource-catalog/inbound/http/probe.ts',
        "import type { WorkflowOperationDescriptors } from '../../application/workflows/operationContracts'\n" +
          "import type { PackageResourceKind } from '../../domain/resourceKinds'\n" +
          "import type { WorkflowQueries } from '@/modules/resource-catalog/public/queries'\n" +
          "import type { DirectAuthorityBinding } from '@/modules/identity-access/public/participants'\n" +
          "import type { WorkgroupRouteTaskLaunchOperations } from '@/modules/task-execution/public/commands'\n" +
          "import { compose } from '@/modules/resource-catalog/composition'\n" +
          "import type { Store } from '../../infrastructure/workgroupRepository'\n" +
          "import { listWorkflows } from '@/services/workflow'\n" +
          "import { openDb } from '@/platform/persistence/sqlite/databaseClient'\n",
      ),
    ).toEqual([
      '@/modules/task-execution/public/commands (an unlisted module entry, or this module outside public)',
      '@/modules/resource-catalog/composition (an unlisted module entry, or this module outside public)',
      "../../infrastructure/workgroupRepository (relative import outside this module's application / domain / public)",
      '@/services/workflow (legacy data or service layer)',
      '@/platform/persistence/sqlite/databaseClient (legacy data or service layer)',
    ])
  })
})

describe('RFC-580 —— public 面、落位与装配根', () => {
  test('四个 public 文件不再导出这 22 个名字，落位文件声明了它们', () => {
    let listed = 0
    for (const [home, publicFile, names] of RELOCATED) {
      const offered = offeredNames(
        `${publicFile}.ts`,
        readFileSync(join(SRC, `${publicFile}.ts`), 'utf8'),
      )
      const declared = offeredNames(`${home}.ts`, readFileSync(join(SRC, `${home}.ts`), 'utf8'))
      expect([publicFile, offered.length > 0]).toEqual([publicFile, true])
      for (const name of names) {
        listed += 1
        expect([publicFile, name, offered.includes(name)]).toEqual([publicFile, name, false])
        expect([home, name, declared.includes(name)]).toEqual([home, name, true])
      }
    }
    expect(listed).toBe(22)
  })

  test('负对照：转出、type 转出、带 type 修饰的转出与声明都会被认出', () => {
    expect(
      offeredNames(
        'probe.ts',
        "export { type WorkgroupTaskRef } from '../application/workgroups/taskRoomContracts'\n" +
          "export type { PackageResourceKind } from '../domain/resourceKinds'\n" +
          'export interface WorkflowOperationDescriptors { readonly list: unknown }\n' +
          'interface NotOffered { readonly id: string }\n',
      ),
    ).toEqual(['PackageResourceKind', 'WorkflowOperationDescriptors', 'WorkgroupTaskRef'])
  })

  test('bootstrap/httpRoutes.ts 从 composition 取三个挂载函数，不再取 @/routes/ 下的这三个文件', () => {
    const text = readFileSync(join(SRC, 'bootstrap/httpRoutes.ts'), 'utf8')
    const source = ts.createSourceFile('httpRoutes.ts', text, ts.ScriptTarget.Latest, true)
    const found: string[] = []
    for (const statement of source.statements) {
      if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier))
        continue
      const specifier = statement.moduleSpecifier.text
      expect([specifier, OLD.has(specifier.replace(/^@\//, ''))]).toEqual([specifier, false])
      const bindings = statement.importClause?.namedBindings
      for (const [, , owner, mount] of MOVED)
        if (
          specifier === `@/modules/${owner}/composition` &&
          bindings !== undefined &&
          ts.isNamedImports(bindings) &&
          bindings.elements.some((element) => element.name.text === mount)
        )
          found.push(mount)
    }
    expect(found.sort()).toEqual(MOVED.map(([, , , mount]) => mount).sort())
  })
})
