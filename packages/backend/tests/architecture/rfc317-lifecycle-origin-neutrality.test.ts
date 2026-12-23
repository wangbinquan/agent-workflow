// RFC-317 T28（LC-04）—— 通用任务状态写点必须**不点名任何集成来源**。
//
// 背景：任务状态写点是 commons-manifest 里 `core: true` 的内核（`task-status-cas-writer`；开账时是
// `services/lifecycle.ts` 的 `setTaskStatus`），全部 ~25 个状态转移调用点都从它走。LC-04 抓到的
// 形态不是 if/switch——注入本身是对的——而是**半次反转**：策略被搬出去了、词汇表没搬。
// port 返回裸 `boolean`，于是「这次回收叫什么名字」只能由 kernel 自己铸
// （`workspacePruneCause: 'webhook-terminal' as const`），第二个来源要表达自己的原因，
// 唯一办法就是回来改这个通用写点。
//
// 本守卫钉住反转后的两个事实：
//   ① kernel 里**一个** `workspace_prune_cause` 取值都不出现（取值域从 schema 派生，不手抄）；
//   ② port 的入参属性集**逐字**等于中立集合——加一列集成归属就红。
//
// 判据一律走 AST：注释里写 'webhook-terminal'、字符串里提到 webhookTriggerId 都不算违规，
// 否则守卫会被散文满足（dev-gotchas 已记过这一类）。

import { persistenceSchema } from '@/bootstrap/persistenceSchema'
import type { TableDefinition } from '@/platform/persistence/schema/contribution'
import { column as c, defineContribution, retention } from '@/platform/persistence/schema/dsl'
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import ts from 'typescript'

import { mintedVocabulary, sourceUnit, type SourceUnit } from './census'

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..', '..')

const unitOf = (rel: string): SourceUnit =>
  sourceUnit(rel, readFileSync(resolve(REPO_ROOT, rel), 'utf8'))

// RFC-359 AC-1（命名债收尾 §5hj）：**本守卫读两处**，因为它钉的是两件事。
//
// 策略端口（`TerminalWorkspacePrunePolicy` / 它的中立入参与闭合返回）已从
// `sqlite/taskLifecycle.ts` 拆到中立的 `terminalWorkspacePrune.ts`——那段代码的注释自己就写着
// 「Provider-neutral policy evaluation shared by …」，而住在 `sqlite/` 目录里会让按路径判
// provider 的账本把引用它的共用实现误判成 SQLite 适配器（`rfc359-w8` 实撞，凭空多出 2 对
// 没有对拍的假适配器对）。
//
//   · `KERNEL` —— 通用状态写点本体。「kernel 不许自己铸回收原因」钉的是**它**。RFC-733 之前这里读的是
//     `taskLifecycle.ts` 里那份生产已不再调用的旧写点；现在读生产写点的三个文件：入口（读行、过闸、问策略、开事务）、
//     写序列、写那一行的 CAS。每个文件都要认得出回收认领这一段，证明确实解析到了那台 kernel。
//   · `PORT` —— 策略端口的**形状**（入参中立、返回闭合联合）。端口搬家，判据跟着端口走。
//
// RFC-569：端口从函数类型别名改成只有一个方法的闭合接口（`TerminalWorkspacePrunePolicy.decide(row, to)`，入参是具名的
// `TerminalWorkspacePruneCandidate`）。两条形状判据随之改读这个方法：入参属性集取第一个参数的类型（内联的字面量类型，或同一
// 文件里声明的接口 / 字面量别名），返回类型取方法的返回类型。端口不是“带这个方法的接口”时两个读法都回 null，不假绿。
const KERNEL = [
  'packages/backend/src/modules/task-execution/infrastructure/taskRuntimeLifecyclePersistence.ts',
  'packages/backend/src/modules/task-execution/infrastructure/taskLifecycleWriteSequence.ts',
  'packages/backend/src/modules/task-execution/infrastructure/taskDefinitionWriteParticipant.ts',
] as const
const PORT = 'packages/backend/src/modules/task-execution/domain/terminalWorkspacePrune.ts'

/** Read the compiled column domain; new values automatically join the kernel vocabulary check. */
export function columnEnumValues(tables: readonly TableDefinition[], column: string): string[] {
  return [
    ...new Set(
      tables.flatMap((table) =>
        Object.values(table.columns)
          .filter((entry) => entry.name === column)
          .flatMap((entry) => entry.enumValues ?? []),
      ),
    ),
  ].sort()
}

/** The port's one method: `export interface X { <method>(row: …, …): R }`, or null when the port has another shape. */
function portMethod(
  unit: SourceUnit,
  typeName: string,
  methodName: string,
): ts.MethodSignature | null {
  const port = unit.source.statements.find(
    (statement): statement is ts.InterfaceDeclaration =>
      ts.isInterfaceDeclaration(statement) && statement.name.text === typeName,
  )
  const method = port?.members.find(
    (member): member is ts.MethodSignature =>
      ts.isMethodSignature(member) &&
      ts.isIdentifier(member.name) &&
      member.name.text === methodName,
  )
  return method ?? null
}

/** The members of a parameter type: an inline type literal, or an interface / literal alias declared in the same file. */
function subjectMembers(unit: SourceUnit, type: ts.TypeNode): readonly ts.TypeElement[] | null {
  if (ts.isTypeLiteralNode(type)) return type.members
  if (!ts.isTypeReferenceNode(type) || !ts.isIdentifier(type.typeName)) return null
  const name = type.typeName.text
  for (const statement of unit.source.statements) {
    if (ts.isInterfaceDeclaration(statement) && statement.name.text === name)
      return statement.heritageClauses === undefined ? statement.members : null
    if (
      ts.isTypeAliasDeclaration(statement) &&
      statement.name.text === name &&
      ts.isTypeLiteralNode(statement.type)
    )
      return statement.type.members
  }
  return null
}

/** 端口方法（`X.<method>(row, …)`）第一个参数的属性名集合。 */
export function portSubjectProperties(
  unit: SourceUnit,
  typeName: string,
  methodName: string,
): string[] | null {
  const first = portMethod(unit, typeName, methodName)?.parameters[0]
  if (first?.type === undefined) return null
  const members = subjectMembers(unit, first.type)
  if (members === null) return null
  return members
    .filter((member): member is ts.PropertySignature => ts.isPropertySignature(member))
    .flatMap((member) => (ts.isIdentifier(member.name) ? [member.name.text] : []))
    .sort()
}

/** 同一个端口方法的返回类型写成了什么（用类型名判断，不看结构）。 */
export function portReturnTypeName(
  unit: SourceUnit,
  typeName: string,
  methodName: string,
): string | null {
  return portMethod(unit, typeName, methodName)?.type?.getText(unit.source) ?? null
}

const kernelUnits = KERNEL.map(unitOf)
const portUnit = unitOf(PORT)
const PRUNE_CAUSES = columnEnumValues(persistenceSchema.tables, 'workspace_prune_cause')

/**
 * port 允许出现的入参属性。**中立**的判据是：这些名字对任何来源都成立——任务 id、
 * 空间种类、以及回收墓碑三列（它们是 kernel 自己 CAS 条件的一部分）。
 * 任何一个「只有某个集成才有」的列出现在这里，就是本守卫要抓的东西。
 */
const NEUTRAL_SUBJECT = [
  'spaceKind',
  'taskId',
  'workspacePruneCause',
  'workspacePrunedAt',
  'workspacePruningAt',
]

describe('RFC-317 T28（LC-04）—— 通用状态写点的来源中立性', () => {
  test('语料非空：取值域派生得到、kernel 解析得到（任一为空则本守卫零预言力）', () => {
    expect(
      PRUNE_CAUSES.length,
      'workspace_prune_cause 的 enum 没派生出取值——列被改名或换了声明形态，' +
        '此时下面那条「kernel 不铸这些字面量」会因为词汇表为空而必然绿',
    ).toBeGreaterThanOrEqual(1)
    expect(
      kernelUnits
        .filter((unit) => !unit.text.includes('workspacePruneDecision'))
        .map((u) => u.path),
      '写点的这一段里看不到回收认领——文件被拆走或改名，下面那条会在错误的语料上必然绿',
    ).toEqual([])
  })

  test('kernel 里不出现任何 workspace_prune_cause 取值（词汇表属于注入方）', () => {
    expect(
      kernelUnits.flatMap((unit) => mintedVocabulary(unit, PRUNE_CAUSES)),
      '通用状态写点自己铸了回收原因。原因属于**决定回收的那个来源**，' +
        'kernel 只负责把 port 给的 cause 原样写下去；一旦 kernel 认识某个原因，' +
        '第二个来源就只能回来改这个所有任务都要走的写点',
    ).toEqual([])
  })

  test('port 入参逐字等于中立集合（加一列集成归属就红）', () => {
    expect(
      portSubjectProperties(portUnit, 'TerminalWorkspacePrunePolicy', 'decide'),
      'port 的入参里出现了只有某个集成才有的列。kernel 为了喂它就得在自己的 SELECT 里' +
        '选那一列——于是这个通用写点的类型签名与查询双双点名该集成，再也无法脱离它被抽取',
    ).toEqual(NEUTRAL_SUBJECT)
  })

  test('port 返回闭合联合而不是裸 boolean（退回 boolean 就红）', () => {
    expect(
      portReturnTypeName(portUnit, 'TerminalWorkspacePrunePolicy', 'decide'),
      '返回 boolean 意味着「要不要回收」外置了、「叫什么名字」没外置——半次反转，' +
        'cause 只能由 kernel 自己铸',
    ).toBe('Promise<TerminalWorkspacePruneDecision>')
  })
})

describe('RFC-317 T28 自变异 —— 三条判据各配正反 fixture', () => {
  test('派生取值域：认得 enum 数组，认不出就是空（空 ⇒ 上面那条自曝零预言力）', () => {
    const fixture = defineContribution('fixture').table({
      id: 'tasks',
      schemaSymbol: 'tasks',
      retention: retention.business,
      columns: {
        id: c.id('id', { primary: true }),
        cause: c.enum('workspace_prune_cause', ['a-terminal', 'b-terminal']),
      },
    })
    expect(columnEnumValues([fixture], 'workspace_prune_cause')).toEqual([
      'a-terminal',
      'b-terminal',
    ])
    expect(columnEnumValues([fixture], 'other_column')).toEqual([])
    expect(
      columnEnumValues(
        [{ ...fixture, columns: { cause: c.text('workspace_prune_cause') } }],
        'workspace_prune_cause',
      ),
    ).toEqual([])
    expect(
      columnEnumValues(
        [{ ...fixture, columns: { cause: c.enum('workspace_prune_cause', ['c-terminal']) } }],
        'workspace_prune_cause',
      ),
    ).toEqual(['c-terminal'])
  })

  test('铸字面量会被抓到；注释 / 无关字符串不会（AST 判据，不被散文满足）', () => {
    const offending = sourceUnit(
      'probe.ts',
      `const x = { workspacePruneCause: 'webhook-terminal' as const }\n`,
    )
    expect(mintedVocabulary(offending, ['webhook-terminal']).length).toBe(1)

    const innocent = sourceUnit(
      'probe.ts',
      `// 历史上这里写死过 'webhook-terminal'，见 RFC-317 LC-04\n` +
        `function assertNodeRunSourceTerminationAdmission() {}\n` +
        `const scheduler = 1\n`,
    )
    expect(
      mintedVocabulary(innocent, ['webhook-terminal']),
      '注释里提到取值不是违规。finding 原本建议的 /webhook|schedule|mission/i 正则会连' +
        'Ad**mission** 和 scheduler 一起误伤——正是 dev-gotchas 记过的「正则读不懂散文」',
    ).toEqual([])
  })

  test('入参属性集：多一列就不等（这条 fixture 锁住 toEqual 的方向）', () => {
    const neutral = sourceUnit(
      'probe.ts',
      `export interface Row { readonly taskId: string; readonly spaceKind: S }\n` +
        `export interface P { decide(row: Row, to: T): D }\n`,
    )
    expect(portSubjectProperties(neutral, 'P', 'decide')).toEqual(['spaceKind', 'taskId'])

    const leaky = sourceUnit(
      'probe.ts',
      `export interface Row { readonly taskId: string; readonly webhookTriggerId: string | null }\n` +
        `export interface P { decide(row: Row, to: T): D }\n`,
    )
    expect(portSubjectProperties(leaky, 'P', 'decide')).toEqual(['taskId', 'webhookTriggerId'])

    // RFC-569: the three ways a subject can be spelled, and the shapes the reader refuses instead of passing.
    const inline = sourceUnit(
      'probe.ts',
      `export interface P { decide(row: { taskId: string; webhookTriggerId: string }, to: T): D }\n`,
    )
    expect(portSubjectProperties(inline, 'P', 'decide')).toEqual(['taskId', 'webhookTriggerId'])
    const alias = sourceUnit(
      'probe.ts',
      `type Row = { taskId: string }\nexport interface P { decide(row: Row, to: T): D }\n`,
    )
    expect(portSubjectProperties(alias, 'P', 'decide')).toEqual(['taskId'])
    for (const text of [
      // the old function alias, a subject declared elsewhere, an inherited subject, another method name
      `export type P = (row: { taskId: string }, to: T) => D\n`,
      `import type { Row } from './row'\nexport interface P { decide(row: Row, to: T): D }\n`,
      `interface Base { webhookTriggerId: string }\ninterface Row extends Base { taskId: string }\n` +
        `export interface P { decide(row: Row, to: T): D }\n`,
      `export interface P { choose(row: { taskId: string }, to: T): D }\n`,
    ])
      expect([text, portSubjectProperties(sourceUnit('probe.ts', text), 'P', 'decide')]).toEqual([
        text,
        null,
      ])
  })

  test('返回类型读得出；端口不是带这个方法的接口时返回 null 而不是假绿', () => {
    const port = sourceUnit('probe.ts', `export interface P { decide(row: {}, to: T): Decision }\n`)
    expect(portReturnTypeName(port, 'P', 'decide')).toBe('Decision')
    const weak = sourceUnit('probe.ts', `export interface P { decide(row: {}, to: T): boolean }\n`)
    expect(portReturnTypeName(weak, 'P', 'decide')).toBe('boolean')
    for (const text of [
      `export type P = { prune: boolean }\n`,
      `export type P = (row: {}, to: T) => Decision\n`,
      `export interface P { readonly decide: (row: {}, to: T) => Decision }\n`,
    ])
      expect([text, portReturnTypeName(sourceUnit('probe.ts', text), 'P', 'decide')]).toEqual([
        text,
        null,
      ])
  })
})
