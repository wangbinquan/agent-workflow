// RFC-359 W5 —— **函数体逐字相同**的 provider 孪生：必须为零。
//
// # 这条守卫抓的是最廉价、也最容易再犯的一种重复
//
// 不是「两套实现慢慢漂」，而是「同一台机器抄了两遍名字」：
//
//     export function composeSqliteX(input: { db: DbClient; … }) { …body… }
//     export function composePostgresqlX(input: { db: PostgresqlDatabaseClient; … }) { …同一段 body… }
//
// 两个函数体**逐字节相同**，唯一的差别是形参上那个 `db` 的声明类型——而它们转交给的下游本来就
// 收 `PersistenceDb`。这类东西通常是某次「先把名字占住、bootstrap 收敛后再删」留下的，
// 而那句注释一挂就是几个波次没人回来收。
//
// 2026-09-13 这条判据第一次跑时扫出 **14 对**（plan §5ds），全部在同一天还清：八对直接指向已有的
// 中立实现，六对的相同函数体是**内联**的，先提成一份中立实现再收。归零之后这条守卫留下来，
// 任何人再写出一对当场红。
//
// # 判据（纯语法，逐条可复跑）
//
//   · 函数名匹配 `(compose|create|make|build)(Sqlite|LegacySqlite|Postgresql)(Base)`；
//   · 同一个 `Base` 下，一侧 sqlite 一侧 postgresql；
//   · 两侧函数体 `replace(/\s+/g, ' ').trim()` 后**全等**。
//
// 它**挑不出**「函数体不同但语义相同」的那些——那类靠 `rfc359-w5-provider-pair-conformance`
// 的成对账本与各自的双引擎对拍。但它挑出来的每一条都是**无可争辩**的纯名字重复：
// 两段相同的源码，没有任何「机制差异」可以为它辩护。

import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import ts from 'typescript'

const SRC = resolve(import.meta.dir, '..', '..', 'src')
const PROVIDER_FUNCTION = /^(compose|create|make|build)(LegacySqlite|Sqlite|Postgresql)(.+)$/

interface ProviderFunction {
  readonly file: string
  readonly name: string
  readonly base: string
  readonly side: 'sqlite' | 'postgresql'
  readonly body: string
}

function sourceFiles(): string[] {
  const out: string[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(join(SRC, dir), { withFileTypes: true })) {
      const rel = dir === '' ? entry.name : `${dir}/${entry.name}`
      if (entry.isDirectory()) walk(rel)
      else if (entry.name.endsWith('.ts')) out.push(rel)
    }
  }
  walk('')
  return out
}

/** 判据本体：纯函数（输入是「路径 → 源码」），供真实树与内存 fixture 共用。 */
export function providerFunctions(
  files: readonly { readonly path: string; readonly text: string }[],
): ProviderFunction[] {
  const out: ProviderFunction[] = []
  for (const file of files) {
    // Without such a name, or an escape that may hide one, a file has no provider function and is not parsed.
    if (!/(?:compose|create|make|build)(?:LegacySqlite|Sqlite|Postgresql)|\\/.test(file.text))
      continue
    const src = ts.createSourceFile(file.path, file.text, ts.ScriptTarget.Latest, true)
    for (const statement of src.statements) {
      if (!ts.isFunctionDeclaration(statement)) continue
      if (statement.name === undefined || statement.body === undefined) continue
      const matched = PROVIDER_FUNCTION.exec(statement.name.text)
      if (matched === null) continue
      out.push({
        file: file.path,
        name: statement.name.text,
        base: `${matched[1]!}:${matched[3]!}`,
        side: matched[2]!.toLowerCase().includes('postgresql') ? 'postgresql' : 'sqlite',
        body: statement.body.getText(src).replace(/\s+/g, ' ').trim(),
      })
    }
  }
  return out
}

/** `<base>: <sqlite 侧名字> == <postgresql 侧名字>`，按 base 字典序。 */
export function identicalTwins(functions: readonly ProviderFunction[]): string[] {
  const grouped = new Map<string, ProviderFunction[]>()
  for (const fn of functions) grouped.set(fn.base, [...(grouped.get(fn.base) ?? []), fn])
  const rows: string[] = []
  for (const [base, group] of grouped) {
    for (const left of group.filter((fn) => fn.side === 'sqlite')) {
      for (const right of group.filter((fn) => fn.side === 'postgresql')) {
        if (left.body !== right.body) continue
        rows.push(`${base}: ${left.name} == ${right.name}`)
      }
    }
  }
  return rows.sort()
}

const REAL_FILES = sourceFiles().map((rel) => ({
  path: rel,
  text: readFileSync(join(SRC, rel), 'utf8'),
}))
const REAL_FUNCTIONS = providerFunctions(REAL_FILES)

describe('RFC-359 W5 —— 函数体逐字相同的 provider 孪生必须为零', () => {
  test('语料非空：provider 命名的函数确实扫到了（扫成 0 = 判据失效，此刻「零孪生」毫无意义）', () => {
    expect(REAL_FILES.length, 'src 扫成空').toBeGreaterThanOrEqual(500)
    // 立判据时有 162 个，合一与改名之后还剩的都是引擎自己的机制：platform/persistence 的会话、方言、迁移，
    // system-operations 的备份与恢复。这个数只会再少；少到门槛以下时，先确认匹配器还咬得动，再调低门槛。
    expect(
      REAL_FUNCTIONS.length,
      'provider 命名的函数一个都没扫到 ⇒ 命名匹配器塌了',
    ).toBeGreaterThanOrEqual(30)
  })

  test('零孪生：没有任何一对 provider 函数的函数体逐字相同', () => {
    expect(
      identicalTwins(REAL_FUNCTIONS),
      '有一对 provider 命名的函数，函数体**逐字节相同**——那不是两台机器，是同一台机器抄了两遍名字。' +
        '把形参放宽到 `PersistenceDb`、收成一份，两个装配根都装它。' +
        '（若函数体相同却确有机制差异，那说明差异根本没写在代码里，更该合。）',
    ).toEqual([])
  })

  test.each([
    // 同一个 base、两侧、函数体逐字相同 ⇒ 必须咬住
    [
      'function composeSqliteFoo(db: A) { return make(db) } function composePostgresqlFoo(db: B) { return make(db) }',
      1,
    ],
    // 空白差异不算差异
    [
      'function composeSqliteFoo(db: A) { return make(db) } function composePostgresqlFoo(db: B) {\n  return make(db)\n}',
      1,
    ],
    // 函数体真的不同 ⇒ 放行（那是「两套实现」，归成对账本管）
    [
      'function composeSqliteFoo(db: A) { return makeOne(db) } function composePostgresqlFoo(db: B) { return makeTwo(db) }',
      0,
    ],
    // 独苗（只有一侧）⇒ 放行
    ['function composeSqliteFoo(db: A) { return make(db) }', 0],
    // base 不同 ⇒ 放行
    [
      'function composeSqliteFoo(db: A) { return make(db) } function composePostgresqlBar(db: B) { return make(db) }',
      0,
    ],
    // 动词不同 ⇒ 不是同一个 base
    [
      'function composeSqliteFoo(db: A) { return make(db) } function createPostgresqlFoo(db: B) { return make(db) }',
      0,
    ],
  ])('自变异 fixture：%s ⇒ %i 对', (text, expected) => {
    expect(identicalTwins(providerFunctions([{ path: 'fixture.ts', text }])).length).toBe(expected)
  })

  test('每种名字单独放在一个文件里也认得，写成转义的也一样：没有这类名字的文件不解析，漏认一种就整份文件漏看', () => {
    for (const verb of ['compose', 'create', 'make', 'build'])
      for (const engine of ['Sqlite', 'LegacySqlite', 'Postgresql']) {
        const name = `${verb}${engine}Foo`
        const escaped = `\\u00${verb.charCodeAt(0).toString(16)}${name.slice(1)}`
        for (const spelling of [name, escaped]) {
          const text = `function ${spelling}(db: A) { return db }`
          expect([
            text,
            providerFunctions([{ path: 'fixture.ts', text }]).map((fn) => fn.name),
          ]).toEqual([text, [name]])
        }
      }
  })
})
