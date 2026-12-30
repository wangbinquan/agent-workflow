// RFC-359 W47: intent and package artifacts share their existing SKILL.md serializer.
// Only document generation moves; both filesystem writers retain their original bodies.
// RFC-401 T5（design §2.3）：共享的序列化器就是普通编辑也用的唯一字节合同；旧的两份渲染式（PostgreSQL 与 legacy）写下的存量
// 字节与新内容解析等价时原样保留。
import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { stringify as stringifyYaml } from 'yaml'
import ts from 'typescript'

import { renderResourcePackageSkillMarkdown } from '../src/modules/resource-catalog/infrastructure/resourcePackageSkillDocument'

type Payload = Parameters<typeof renderResourcePackageSkillMarkdown>[0]

// Original production renderers, including the optional-extra fallback on the async owner.
function originalPostgresqlMarkdown(payload: Payload): string {
  return `---\n${stringifyYaml(
    {
      name: payload.name,
      description: payload.description,
      ...(payload.frontmatterExtra ?? {}),
    },
    { lineWidth: 0 },
  )}---\n\n${payload.bodyMd}\n`
}

function originalLegacyMarkdown(payload: Payload): string {
  return `---\n${stringifyYaml(
    {
      name: payload.name,
      description: payload.description,
      ...payload.frontmatterExtra,
    },
    { lineWidth: 0 },
  )}---\n\n${payload.bodyMd}\n`
}

const originals = [originalPostgresqlMarkdown, originalLegacyMarkdown]

// The single byte contract (design §2.3), written independently of the implementation under test.
function contractMarkdown(payload: Payload): string {
  const yaml = stringifyYaml(
    {
      name: payload.name,
      description: payload.description,
      ...payload.frontmatterExtra,
    },
    { lineWidth: 0 },
  )
  const body = payload.bodyMd
  return `---\n${yaml.slice(0, -1)}\n---\n${body}`
}
const payloads: readonly Payload[] = [
  { name: 'simple', description: '', bodyMd: 'Body' },
  { name: '', description: '', frontmatterExtra: {}, bodyMd: '' },
  {
    name: '多语言 🪶',
    description: 'first line\nsecond: line',
    frontmatterExtra: { labels: ['alpha', 'β'], settings: { count: 2, enabled: true }, note: null },
    bodyMd: '# Title\r\n\nBody 😀\n',
  },
  {
    name: 'long-document',
    description: 'ordinary text '.repeat(20),
    frontmatterExtra: { zeta: 'last value', alpha: 'first value' },
    bodyMd: 'Trailing spaces  \n\n',
  },
  {
    name: 'initial-name',
    description: 'initial-description',
    frontmatterExtra: { name: 'final-name', description: 'final-description' },
    bodyMd: 'literal --- and : stay in the body',
  },
]

test('intent document bytes follow the single contract; stored bytes of both original renderers are kept', () => {
  expect(renderResourcePackageSkillMarkdown(payloads[0]!)).toBe(
    '---\nname: simple\ndescription: ""\n---\nBody',
  )
  for (const payload of payloads) {
    const before = JSON.stringify(payload)
    expect(Buffer.from(renderResourcePackageSkillMarkdown(payload))).toEqual(
      Buffer.from(contractMarkdown(payload)),
    )
    for (const original of originals) {
      const stored = original(payload)
      expect(renderResourcePackageSkillMarkdown(payload, stored)).toBe(stored)
    }
    expect(JSON.stringify(payload)).toBe(before)
  }
})

function observedPayload(trace: string[], fault?: string, sentinel?: Error): Payload {
  const read = (field: string) => {
    trace.push(field)
    if (field === fault) throw sentinel
  }
  return {
    get name() {
      read('name')
      return 'observed-name'
    },
    get description() {
      read('description')
      return 'observed-description'
    },
    get frontmatterExtra() {
      read('frontmatterExtra')
      return {
        get label() {
          read('extra.label')
          return 'label'
        },
      }
    },
    get bodyMd() {
      read('bodyMd')
      return 'observed-body'
    },
  }
}

function thrownBy(operation: () => unknown): unknown {
  try {
    operation()
  } catch (error) {
    return error
  }
  throw new Error('Expected the original property-read error')
}

test('shared intent rendering preserves field-read order and immediate error identity', () => {
  const fields = ['name', 'description', 'frontmatterExtra', 'extra.label', 'bodyMd']
  for (const original of [contractMarkdown]) {
    const before: string[] = []
    const after: string[] = []
    expect(renderResourcePackageSkillMarkdown(observedPayload(after))).toBe(
      original(observedPayload(before)),
    )
    expect(after).toEqual(before)
    expect(after).toEqual(fields)
    for (const field of fields) {
      const sentinel = new Error(field)
      const oldTrace: string[] = []
      const newTrace: string[] = []
      expect(thrownBy(() => original(observedPayload(oldTrace, field, sentinel)))).toBe(sentinel)
      expect(
        thrownBy(() =>
          renderResourcePackageSkillMarkdown(observedPayload(newTrace, field, sentinel)),
        ),
      ).toBe(sentinel)
      expect(newTrace).toEqual(oldTrace)
    }
  }
})

// RFC-359 —— 写方从两个变成一个：`legacyIntentApplyResourceParticipants` 随两台 apply 引擎
// 合一一起退役。判据不变——**唯一那个写方仍然消费共享序列化器**，而不是在本文件里重抄一份。
test('the actual intent artifact writer calls the existing shared serializer', () => {
  const owners = [['fileIntentApplyArtifactOwners', 'skillMarkdown']] as const
  for (const [owner, local] of owners) {
    const source = ts.createSourceFile(
      `${owner}.ts`,
      readFileSync(
        new URL(
          `../src/modules/resource-catalog/infrastructure/local/${owner}.ts`,
          import.meta.url,
        ),
        'utf8',
      ),
      ts.ScriptTarget.Latest,
      true,
    )
    const imports = source.statements.flatMap((node) => {
      if (
        !ts.isImportDeclaration(node) ||
        !node.importClause?.namedBindings ||
        !ts.isNamedImports(node.importClause.namedBindings)
      )
        return []
      return node.importClause.namedBindings.elements
        .filter(
          (item) =>
            (item.propertyName?.text ?? item.name.text) === 'renderResourcePackageSkillMarkdown',
        )
        .map((item) => [node.moduleSpecifier.getText(source), item.name.text])
    })
    expect(imports).toEqual([["'../resourcePackageSkillDocument'", local]])
    expect(
      source.statements.some(
        (node) => ts.isFunctionDeclaration(node) && node.name?.text === 'skillMarkdown',
      ),
    ).toBe(false)
    const writer = source.statements.find(
      (node): node is ts.FunctionDeclaration =>
        ts.isFunctionDeclaration(node) && node.name?.text === 'createSkillStage',
    )
    if (writer?.body === undefined) throw new Error('Actual intent artifact writer missing')
    const calls: string[] = []
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && node.expression.getText(source) === local)
        calls.push(node.getText(source))
      ts.forEachChild(node, visit)
    }
    visit(writer.body)
    // RFC-401 T5：第二个实参是当前版本的 SKILL.md（解析等价时保留原字节）。
    // RFC-746 E：写文件归共用的 `writeUpdatedSkill`，暂存那一步只交出怎样写 SKILL.md。
    expect(calls).toEqual([`${local}(input.payload, previous)`])
  }
})
