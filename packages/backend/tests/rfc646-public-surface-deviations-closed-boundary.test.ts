// RFC-646 — public 面偏差收口：五条按 RFC-604～606 的既有规则收口（RFC-294 S14 第九步）。
//
// 为什么存在：架构报告的 `public-surface-deviations` 有 8 条；本步收五条，形状都是“类型更精确，运行期不变”：
//   - identity-access 的两个认证参与者，请求入参里的 `header` 从函数型成员改成方法签名（RFC-604 规则，RFC-569 的写法）；
//   - resource-catalog 托管意图资源的 `publishSkill` / `discardSkill` 从 `Promise<unknown>` 收成 `Promise<void>`（唯一的消费方只等待）；
//   - system-operations 执行权端口的 `unavailableGroups` 从 `Partial<Record<…>>` 改成键集闭合的映射类型（RFC-606 规则三），
//     `onLost` 返回的取消函数从匿名函数类型改成具名可调用接口 `ExecutionAuthorityUnsubscribe`（RFC-402 `TaskExecutionPermitRelease`
//     的写法；运行期仍是函数）。
// 余下三条（WebSocket 凭据句柄、两处事务句柄）归 RFC-647。
//
// 锁四件事：
// ① 全仓 public 面的偏差恰好是余下三条（与 preflight 的 `PUBLIC_SURFACE_DEBT` 同一语料）；五条已收的不再出现。
// ② 每处的新形状（语法树判定）。
// ③ 检测器对每种形状两边都认得：旧形状记债、新形状不记。
// ④ 负对照：③ 本身就是伪造源码上的正反判定。
//
// 覆盖范围（C12）：① 扫 `packages/backend/src/modules`、`packages/shared/src` 与 `packages/backend/src/platform` 全部源文件；②③ 只读具名文件
// 与伪造源码。
import { describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import ts from 'typescript'
import { sourceUnit, type SourceUnit } from './architecture/census'
import { publicSurfaceViolations, sourceUnits } from './architecture/rfc294Gates'

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..')
const SRC = resolve(import.meta.dir, '..', 'src')

function unitsUnder(root: string): SourceUnit[] {
  const out: SourceUnit[] = []
  const visit = (dir: string): void => {
    if (!existsSync(dir)) return
    for (const name of readdirSync(dir)) {
      const path = join(dir, name)
      if (statSync(path).isDirectory()) visit(path)
      else if (/\.tsx?$/.test(name) && !/\.(?:test|spec)\.tsx?$/.test(name))
        out.push(
          sourceUnit(relative(REPO_ROOT, path).replaceAll('\\', '/'), readFileSync(path, 'utf8')),
        )
    }
  }
  visit(root)
  return out
}

const parse = (path: string) =>
  ts.createSourceFile(path, readFileSync(join(SRC, path), 'utf8'), ts.ScriptTarget.Latest, true)

function interfaceOf(path: string, name: string): ts.InterfaceDeclaration {
  const found = parse(path).statements.find(
    (statement): statement is ts.InterfaceDeclaration =>
      ts.isInterfaceDeclaration(statement) && statement.name.text === name,
  )
  if (found === undefined) throw new Error(`${path}: interface ${name} not found`)
  return found
}

function member(owner: ts.InterfaceDeclaration, name: string): ts.TypeElement {
  const found = owner.members.find((candidate) => candidate.name?.getText() === name)
  if (found === undefined) throw new Error(`${owner.name.text}.${name} not found`)
  return found
}

const SETTLED = [
  'modules/identity-access/public/participants.ts#HttpAuthenticationParticipant: unsafe/open type FunctionType',
  'modules/identity-access/public/participants.ts#WebSocketAuthenticationParticipant: unsafe/open type FunctionType',
  'modules/resource-catalog/public/participants.ts#HostedIntentResourceArtifacts: unsafe/open type UnknownKeyword',
  'modules/system-operations/application/ports/executionAuthority.ts#ExecutionAuthorityPort: forbidden type Partial',
  'modules/system-operations/application/ports/executionAuthority.ts#ExecutionAuthorityPort: unsafe/open type FunctionType',
]
const REMAINING_FOR_RFC647 = [
  'modules/identity-access/public/participants.ts#WebSocketCredential: unsafe/open type ObjectKeyword',
  'modules/resource-catalog/application/intent/artifactOwners.ts#IntentSkillArtifactOwner: forbidden type import @/platform/persistence/persistenceDb#PersistenceTx',
  'modules/source-control/infrastructure/repositoryScopeAuthorization.ts#repositoryScopeExistenceReads: forbidden type import @/platform/persistence/persistenceDb#PersistenceTx',
]

describe('RFC-646 ① —— 全仓 public 面', () => {
  test('偏差恰好是留给 RFC-647 的三条，五条已收的不再出现', () => {
    // Each root is floored on its own, so moving one of them away fails here instead of shrinking the scan.
    const modules = unitsUnder(join(SRC, 'modules'))
    const shared = unitsUnder(resolve(REPO_ROOT, 'packages', 'shared', 'src'))
    const platform = unitsUnder(join(SRC, 'platform'))
    expect(modules.length).toBeGreaterThan(2500)
    expect(shared.length).toBeGreaterThan(100)
    expect(platform.length).toBeGreaterThan(100)
    const corpus = [...modules, ...shared, ...platform]
    const found = publicSurfaceViolations(corpus)
    expect(found.filter((line) => SETTLED.includes(line))).toEqual([])
    expect([...found].sort()).toEqual([...REMAINING_FOR_RFC647].sort())
  }, 120_000)
})

describe('RFC-646 ② —— 新形状', () => {
  test('两个认证参与者的 header 是方法签名', () => {
    const participants = 'modules/identity-access/public/participants.ts'
    const headers: ts.Node[] = []
    const visit = (node: ts.Node): void => {
      if (
        (ts.isMethodSignature(node) || ts.isPropertySignature(node)) &&
        node.name.getText() === 'header'
      )
        headers.push(node)
      node.forEachChild(visit)
    }
    for (const name of ['HttpAuthenticationParticipant', 'WebSocketAuthenticationParticipant'])
      visit(interfaceOf(participants, name))
    expect(headers.length).toBe(2)
    expect(headers.every((node) => ts.isMethodSignature(node))).toBe(true)
  })

  test('托管技能的发布与丢弃解析为 void', () => {
    const owner = interfaceOf(
      'modules/resource-catalog/public/participants.ts',
      'HostedIntentResourceArtifacts',
    )
    for (const name of ['publishSkill', 'discardSkill'])
      expect([name, (member(owner, name) as ts.MethodSignature).type?.getText()]).toEqual([
        name,
        'Promise<void>',
      ])
  })

  test('执行权端口：闭合映射类型与具名可调用接口', () => {
    const path = 'modules/system-operations/application/ports/executionAuthority.ts'
    const port = interfaceOf(path, 'ExecutionAuthorityPort')
    const partials: string[] = []
    const visit = (node: ts.Node): void => {
      if (ts.isTypeReferenceNode(node) && node.typeName.getText() === 'Partial')
        partials.push(node.getText())
      node.forEachChild(visit)
    }
    visit(port)
    expect(partials).toEqual([])
    const groups = member(port, 'unavailableGroups') as ts.PropertySignature
    expect(groups.type !== undefined && ts.isMappedTypeNode(groups.type)).toBe(true)
    const onLost = member(port, 'onLost') as ts.MethodSignature
    expect(onLost.type?.getText()).toBe('ExecutionAuthorityUnsubscribe')
    const unsubscribe = interfaceOf(path, 'ExecutionAuthorityUnsubscribe')
    expect(unsubscribe.members.map((signature) => signature.getText())).toEqual(['(): void'])
  })
})

describe('RFC-646 ③④ —— 检测器两边都认得', () => {
  const violationsOf = (body: string) =>
    publicSurfaceViolations(
      sourceUnits({ 'packages/backend/src/modules/alpha/public/types.ts': body }),
    ).map((line) => line.replace(/^modules\/alpha\/public\/types\.ts#/, ''))

  test('函数型成员记债，方法签名不记', () => {
    expect(
      violationsOf(
        'export interface Port { run(request: { readonly header: (name: string) => string | null }): void }',
      ),
    ).toEqual(['Port: unsafe/open type FunctionType'])
    expect(
      violationsOf(
        'export interface Port { run(request: { header(name: string): string | null }): void }',
      ),
    ).toEqual([])
  })

  test('Promise<unknown> 记债，Promise<void> 不记', () => {
    expect(violationsOf('export interface Port { done(): Promise<unknown> }')).toEqual([
      'Port: unsafe/open type UnknownKeyword',
    ])
    expect(violationsOf('export interface Port { done(): Promise<void> }')).toEqual([])
  })

  test('Partial 记债，闭合映射类型不记', () => {
    const groups = "type Group = 'a' | 'b'"
    expect(
      violationsOf(
        `${groups}\nexport interface Port { readonly groups?: Partial<Record<Group, string>> }`,
      ),
    ).toEqual(['Port: forbidden type Partial'])
    expect(
      violationsOf(
        `${groups}\nexport interface Port { readonly groups?: { readonly [G in Group]?: string } }`,
      ),
    ).toEqual([])
  })

  test('匿名函数返回记债，具名可调用接口不记', () => {
    expect(
      violationsOf('export interface Port { onLost(listener: () => void): () => void }'),
    ).toEqual(['Port: unsafe/open type FunctionType'])
    expect(
      violationsOf(
        'export interface Unsubscribe { (): void }\nexport interface Port { onLost(listener: () => void): Unsubscribe }',
      ),
    ).toEqual([])
  })
})
