// RFC-648 — public 面余下两处事务句柄由提供方绑定（RFC-294 S14 第十一步）。
//
// 为什么存在：public 面偏差的最后两条，都是 platform 的事务句柄 `PersistenceTx` 出现在 public 合同里——
//   - resource-catalog 技能工件 owner 的 `commitInTransaction`（intent 只携带这个 owner，在事务里调它的只有 resource-catalog 自己）；
//   - source-control 经 public 转出的事实读取器与 owner 工厂（memory 拿它们自己铸 scope 授权 participant）。
// 现在技能工件合同按事务类型泛型，由实现与装配处绑定；source-control 的 composition 构造 participant，bootstrap 经 memory 的目录绑定
// 交入。public 面偏差 2 → 0；检测器同时补上类型参数的约束与默认值（此前是盲区，`<Transaction = PersistenceTx>` 不记债）。
//
// 锁四件事：
// ① 声明：三个合同各有且只有一个裸类型参数 `Transaction`（无约束、无默认值），提交方法的首参就是它；两个文件不取 platform 的持久化类型。
// ② 装配：source-control 的 public 撤回三个名字；memory 的全部生产文件对 source-control 只以类型取、只取 public；owner 工厂在生产代码里
//    只被 source-control 的 composition 调用一次；bootstrap 把它交给 memory 的目录绑定；铸出的是 owner 工厂登记过的冻结对象。
// ③ 检测器两边都认得：类型参数不记债；`PersistenceTx` 记债——写在成员上、约束上、默认值上、方法自己的类型参数上都记。
// ④ 负对照：① ② 的判据在伪造源码上认得出每种违例。
//
// 行为对拍不在这里：participant 的存在与可管理判定由 `rfc359-w4-d4-adapters.test.ts` 在双引擎夹具上经同一个装配函数覆盖，记忆目录的
// 结局由既有的目录用例覆盖（类型检查强制每个调用方交入 participant）。
//
// 覆盖范围（C12）：② 的 memory 扫描覆盖 `modules/memory` 全部生产文件，owner 工厂的调用扫描覆盖整棵 `src`；① 只读具名文件。
import { describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import ts from 'typescript'
import { publicSurfaceViolations, sourceUnits } from './architecture/rfc294Gates'
import * as sourceControlParticipants from '@/modules/source-control/public/participants'
import { composeRepositoryScopeAuthorization } from '@/modules/source-control/composition/repositoryScopeAuthorization'
import { isTrustedRepositoryScopeAuthorization } from '@/modules/source-control/application/repositoryScopeAuthorization'

const SRC = resolve(import.meta.dir, '..', 'src')
const ARTIFACT_OWNERS = 'modules/resource-catalog/application/intent/artifactOwners.ts'
const RC_PUBLIC = 'modules/resource-catalog/public/participants.ts'
const SC_PUBLIC = 'modules/source-control/public/participants.ts'
const FACTORY_FILE = 'modules/source-control/application/repositoryScopeAuthorization'
const FACTORY = 'createRepositoryScopeAuthorizationInTx'

const srcRelative = (path: string) => relative(SRC, path).split('\\').join('/')
const read = (path: string) => readFileSync(join(SRC, path), 'utf8')
const parse = (path: string, text = read(path)) =>
  ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)

function walk(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return walk(path)
    return /\.tsx?$/.test(name) && !/\.(?:test|spec)\.tsx?$/.test(name) ? [path] : []
  })
}

/** Resolves a module specifier to a path below `src` (without extension), or returns it unchanged. */
function targetOf(fromPath: string, specifier: string): string {
  if (specifier.startsWith('@/')) return specifier.slice(2)
  if (specifier.startsWith('.'))
    return srcRelative(resolve(dirname(join(SRC, fromPath)), specifier))
  return specifier
}

function interfaceOf(path: string, name: string, text?: string) {
  const source = parse(path, text)
  const declaration = source.statements.find(
    (statement): statement is ts.InterfaceDeclaration =>
      ts.isInterfaceDeclaration(statement) && statement.name.text === name,
  )
  if (declaration === undefined) throw new Error(`${path}#${name} missing`)
  return { source, declaration }
}

/** ① predicate: exactly one bare type parameter named `Transaction` (no constraint, no default). */
function bareTransactionParameter(path: string, name: string, text?: string): string[] {
  const { source, declaration } = interfaceOf(path, name, text)
  const parameters = declaration.typeParameters ?? []
  const problems: string[] = []
  if (parameters.length !== 1) problems.push(`${name}: ${parameters.length} type parameters`)
  for (const parameter of parameters) {
    if (parameter.name.text !== 'Transaction')
      problems.push(`${name}: parameter ${parameter.name.text}`)
    if (parameter.constraint !== undefined)
      problems.push(`${name}: constraint ${parameter.constraint.getText(source)}`)
    if (parameter.default !== undefined)
      problems.push(`${name}: default ${parameter.default.getText(source)}`)
  }
  return problems
}

/** Every module edge of a file: imports, re-exports, `import()` calls and `import('…')` types, with a type-only flag. */
function edges(path: string, text: string): { target: string; typeOnly: boolean }[] {
  const out: { target: string; typeOnly: boolean }[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause
      const bindings = clause?.namedBindings
      const typeOnly =
        clause !== undefined &&
        (clause.isTypeOnly ||
          (clause.name === undefined &&
            bindings !== undefined &&
            ts.isNamedImports(bindings) &&
            bindings.elements.length > 0 &&
            bindings.elements.every((element) => element.isTypeOnly)))
      out.push({ target: targetOf(path, node.moduleSpecifier.text), typeOnly })
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      out.push({ target: targetOf(path, node.moduleSpecifier.text), typeOnly: node.isTypeOnly })
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const argument = node.arguments[0]
      if (argument !== undefined && ts.isStringLiteralLike(argument))
        out.push({ target: targetOf(path, argument.text), typeOnly: false })
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    ) {
      out.push({ target: targetOf(path, node.argument.literal.text), typeOnly: true })
    }
    node.forEachChild(visit)
  }
  visit(parse(path, text))
  return out
}

const toSourceControl = (path: string, text: string) =>
  edges(path, text).filter((edge) => edge.target.startsWith('modules/source-control/'))

/** ② predicate: calls of the owner factory, through named, aliased and namespace imports. */
function factoryCalls(path: string, text: string): number {
  const source = parse(path, text)
  const names = new Set<string>(path.replace(/\.ts$/, '') === FACTORY_FILE ? [FACTORY] : [])
  const namespaces = new Set<string>()
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier))
      continue
    const target = targetOf(path, statement.moduleSpecifier.text)
    if (target !== FACTORY_FILE && target !== SC_PUBLIC.replace(/\.ts$/, '')) continue
    const bindings = statement.importClause?.namedBindings
    if (bindings !== undefined && ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text)
    if (bindings !== undefined && ts.isNamedImports(bindings))
      for (const element of bindings.elements)
        if ((element.propertyName ?? element.name).text === FACTORY) names.add(element.name.text)
  }
  let calls = 0
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression
      if (ts.isIdentifier(callee) && names.has(callee.text)) calls++
      if (
        ts.isPropertyAccessExpression(callee) &&
        ts.isIdentifier(callee.expression) &&
        namespaces.has(callee.expression.text) &&
        callee.name.text === FACTORY
      )
        calls++
    }
    node.forEachChild(visit)
  }
  visit(source)
  return calls
}

describe('RFC-648 ① 声明', () => {
  test('两个技能合同与托管意图资源各有一个裸类型参数 Transaction', () => {
    for (const [path, name] of [
      [ARTIFACT_OWNERS, 'IntentSkillPublication'],
      [ARTIFACT_OWNERS, 'IntentSkillArtifactOwner'],
      [RC_PUBLIC, 'HostedIntentResourceArtifacts'],
    ] as const)
      expect([name, bareTransactionParameter(path, name)]).toEqual([name, []])
  })

  test('提交方法的首参是 Transaction；计划方法与托管技能 owner 按它绑定', () => {
    const publication = interfaceOf(ARTIFACT_OWNERS, 'IntentSkillPublication')
    const commit = publication.declaration.members.find(
      (member): member is ts.MethodSignature =>
        ts.isMethodSignature(member) &&
        member.name.getText(publication.source) === 'commitInTransaction',
    )
    expect(commit?.parameters[0]?.type?.getText(publication.source)).toBe('Transaction')
    const owner = interfaceOf(ARTIFACT_OWNERS, 'IntentSkillArtifactOwner')
    const plans = owner.declaration.members.filter(ts.isMethodSignature)
    expect(plans.map((member) => member.name.getText(owner.source))).toEqual([
      'planCreate',
      'planUpdate',
    ])
    for (const plan of plans)
      expect(plan.type?.getText(owner.source)).toBe(
        'Promise<IntentArtifactStage<IntentSkillPublication<Transaction>>>',
      )
    const hosted = interfaceOf(RC_PUBLIC, 'HostedIntentResourceArtifacts')
    const skills = hosted.declaration.members.find(
      (member): member is ts.PropertySignature =>
        ts.isPropertySignature(member) && member.name.getText(hosted.source) === 'skillArtifacts',
    )
    expect(skills?.type?.getText(hosted.source)).toBe('HostedIntentSkillArtifactOwner<Transaction>')
  })

  test('两个文件不取 platform 的持久化类型', () => {
    for (const path of [ARTIFACT_OWNERS, RC_PUBLIC])
      expect([
        path,
        edges(path, read(path)).filter((edge) => edge.target.startsWith('platform/persistence')),
      ]).toEqual([path, []])
  })
})

describe('RFC-648 ② 装配', () => {
  test('source-control 的 public 撤回读取器、工厂与读取器类型', () => {
    expect(FACTORY in sourceControlParticipants).toBe(false)
    expect('repositoryScopeExistenceReads' in sourceControlParticipants).toBe(false)
    const exported = parse(SC_PUBLIC)
      .statements.filter(ts.isExportDeclaration)
      .flatMap((statement) =>
        statement.exportClause !== undefined && ts.isNamedExports(statement.exportClause)
          ? statement.exportClause.elements.map((element) => element.name.text)
          : [],
      )
    expect(exported.length).toBeGreaterThan(0)
    for (const name of [FACTORY, 'repositoryScopeExistenceReads', 'RepositoryScopeExistenceReads'])
      expect([name, exported.includes(name)]).toEqual([name, false])
  })

  test('memory 的全部生产文件对 source-control 只以类型取、只取 public', () => {
    const files = walk(join(SRC, 'modules/memory'))
    expect(files.length).toBeGreaterThan(40)
    const found = files.flatMap((file) =>
      toSourceControl(srcRelative(file), readFileSync(file, 'utf8')).map((edge) => ({
        file: srcRelative(file),
        ...edge,
      })),
    )
    expect(found.filter((edge) => !edge.typeOnly)).toEqual([])
    expect(
      found.filter((edge) => !edge.target.startsWith('modules/source-control/public/')),
    ).toEqual([])
    // Witness: the catalog and its binding do take the participant's contract type, so the scan is not empty.
    expect(found.map((edge) => edge.file)).toEqual(
      expect.arrayContaining([
        'modules/memory/composition.ts',
        'modules/memory/infrastructure/memoryCatalogOperations.ts',
      ]),
    )
  })

  test('owner 工厂在生产代码里只被 source-control 的 composition 调用一次', () => {
    const files = walk(SRC)
    expect(files.length).toBeGreaterThan(3000)
    // A call (direct, aliased or through a namespace) and a named re-export all spell the factory's name in the file, so
    // only the files that contain it are parsed (parsing all 3,000+ twice overran the 15 s budget on a loaded CI runner).
    const candidates = files
      .map((file) => ({ file, text: readFileSync(file, 'utf8') }))
      .filter(({ text }) => text.includes(FACTORY))
    expect(candidates.length).toBeGreaterThan(0)
    const sites = candidates.flatMap(({ file, text }) => {
      const calls = factoryCalls(srcRelative(file), text)
      return calls > 0 ? [`${srcRelative(file)}:${calls}`] : []
    })
    expect(sites).toEqual(['modules/source-control/composition/repositoryScopeAuthorization.ts:1'])
    // The call count follows the factory file and source-control's public; no other file may re-export the factory, so a
    // call through a re-export cannot exist.
    const reExports = candidates
      .map(({ file }) => file)
      .filter((file) =>
        parse(srcRelative(file), readFileSync(file, 'utf8')).statements.some(
          (statement) =>
            ts.isExportDeclaration(statement) &&
            statement.exportClause !== undefined &&
            ts.isNamedExports(statement.exportClause) &&
            statement.exportClause.elements.some(
              (element) => (element.propertyName ?? element.name).text === FACTORY,
            ),
        ),
      )
    expect(reExports.map(srcRelative)).toEqual([])
  })

  test('bootstrap 把 composeRepositoryScopeAuthorization() 交给目录绑定；铸出的是登记过的冻结对象', () => {
    const path = 'bootstrap/daemonModules/memory.ts'
    const source = parse(path)
    let found = 0
    const visit = (node: ts.Node): void => {
      if (
        ts.isPropertyAssignment(node) &&
        node.name.getText(source) === 'catalogBinding' &&
        ts.isObjectLiteralExpression(node.initializer)
      )
        for (const property of node.initializer.properties)
          if (
            ts.isPropertyAssignment(property) &&
            property.name.getText(source) === 'repositoryScopes' &&
            property.initializer.getText(source) === 'composeRepositoryScopeAuthorization()'
          )
            found++
      node.forEachChild(visit)
    }
    visit(source)
    expect(found).toBe(1)
    const participant = composeRepositoryScopeAuthorization()
    expect(Object.isFrozen(participant)).toBe(true)
    expect(isTrustedRepositoryScopeAuthorization(participant)).toBe(true)
  })
})

describe('RFC-648 ③ 检测器两边都认得', () => {
  const violationsOf = (body: string) =>
    publicSurfaceViolations(
      sourceUnits({ 'packages/backend/src/modules/alpha/public/types.ts': body }),
    ).map((line) => line.replace(/^modules\/alpha\/public\/types\.ts#/, ''))
  const TX = "import type { PersistenceTx } from '@/platform/persistence/persistenceDb'\n"
  const debtOf = (name: string) =>
    `${name}: forbidden type import @/platform/persistence/persistenceDb#PersistenceTx`

  test('裸类型参数不记债', () => {
    expect(
      violationsOf('export interface P<Transaction> { commit(tx: Transaction): Promise<void> }'),
    ).toEqual([])
  })

  test('PersistenceTx 写在成员、约束、默认值、方法类型参数上都记债', () => {
    // One body per branch of `typeParameterTypeNodes` (declaration kinds and member kinds), plus the member type itself.
    for (const [name, body] of [
      ['P', 'export interface P { commit(tx: PersistenceTx): Promise<void> }'],
      [
        'P',
        'export interface P<Transaction = PersistenceTx> { commit(tx: Transaction): Promise<void> }',
      ],
      [
        'P',
        'export interface P<Transaction extends PersistenceTx> { commit(tx: Transaction): Promise<void> }',
      ],
      ['P', 'export interface P { commit<T = PersistenceTx>(tx: T): Promise<void> }'],
      ['P', 'export interface P { <T = PersistenceTx>(tx: T): void }'],
      ['P', 'export interface P { new <T = PersistenceTx>(tx: T): P }'],
      ['P', 'export type P<Transaction = PersistenceTx> = { readonly tx: Transaction }'],
      ['P', 'export class P<T = PersistenceTx> {}'],
      ['P', 'export class P { m<T = PersistenceTx>(tx: T): void {} }'],
      ['p', 'export function p<T extends PersistenceTx>(tx: T): void {}'],
    ] as const)
      expect([body, violationsOf(TX + body)]).toEqual([body, [debtOf(name)]])
  })

  test('约束与默认值上的开放类型同样记债', () => {
    expect(violationsOf('export interface P<T = unknown> { take(value: T): void }')).toEqual([
      'P: unsafe/open type UnknownKeyword',
    ])
    expect(violationsOf('export interface P<T extends object> { take(value: T): void }')).toEqual([
      'P: unsafe/open type ObjectKeyword',
    ])
  })
})

describe('RFC-648 ④ 负对照', () => {
  test('① 的判据认得出默认值、约束、改名与缺参', () => {
    const path = 'modules/alpha/public/types.ts'
    const TX = "import type { PersistenceTx } from '@/platform/persistence/persistenceDb'\n"
    expect(
      bareTransactionParameter(
        path,
        'P',
        `${TX}export interface P<Transaction = PersistenceTx> {}`,
      ),
    ).toEqual(['P: default PersistenceTx'])
    expect(
      bareTransactionParameter(
        path,
        'P',
        `${TX}export interface P<Transaction extends PersistenceTx> {}`,
      ),
    ).toEqual(['P: constraint PersistenceTx'])
    expect(bareTransactionParameter(path, 'P', 'export interface P<Tx> {}')).toEqual([
      'P: parameter Tx',
    ])
    expect(bareTransactionParameter(path, 'P', 'export interface P {}')).toEqual([
      'P: 0 type parameters',
    ])
  })

  test('② 的判据认得出值级 import、混合 import、re-export、动态 import 与副作用 import，只以类型取的不算', () => {
    const path = 'modules/memory/infrastructure/probe.ts'
    const valueEdges = (text: string) =>
      toSourceControl(path, text).filter((edge) => !edge.typeOnly)
    for (const text of [
      `import { ${FACTORY} } from '@/modules/source-control/public/participants'`,
      "import { type A, b } from '../../source-control/public/participants'",
      "export { b } from '@/modules/source-control/composition'",
      "const load = () => import('@/modules/source-control/composition')",
      "import '@/modules/source-control/composition'",
    ])
      expect([text, valueEdges(text).length]).toEqual([text, 1])
    expect(
      valueEdges(
        [
          "import type { A } from '@/modules/source-control/public/participants'",
          "import { type B } from '../../source-control/public/participants'",
          "type C = import('@/modules/source-control/public/participants').X",
        ].join('\n'),
      ),
    ).toEqual([])
    expect(
      toSourceControl(
        path,
        "import type { X } from '@/modules/source-control/application/repositoryScopeAuthorization'",
      ).map((edge) => edge.target),
    ).toEqual(['modules/source-control/application/repositoryScopeAuthorization'])
  })

  test('② 的调用计数认得出别名与命名空间调用，注释与字符串不算', () => {
    const path = 'modules/memory/infrastructure/probe.ts'
    expect(
      factoryCalls(
        path,
        `import { ${FACTORY} as mint } from '@/modules/source-control/application/repositoryScopeAuthorization'\nmint(reads)`,
      ),
    ).toBe(1)
    expect(
      factoryCalls(
        path,
        `import * as owner from '../../source-control/application/repositoryScopeAuthorization'\nowner.${FACTORY}(reads)`,
      ),
    ).toBe(1)
    expect(factoryCalls(path, `// ${FACTORY}(reads)\nconst text = '${FACTORY}(reads)'`)).toBe(0)
  })
})
