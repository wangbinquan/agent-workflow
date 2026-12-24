// RFC-643 — 各出口的脱敏（RFC-294 S14 第六步）。锁两件事：
// ① 接线：HTTP 绑定、WebSocket 重放与 MCP 错误文本各经哪一个出口函数离开；② 行为：每一类出口对每条通道给出什么。带负对照（伪造源码）。
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { dirname, join, normalize, resolve } from 'node:path'
import {
  maskWorkflowScriptEnv,
  privilegedNodeLensFor,
  redactPrivilegedNodes,
  REDACTED,
  redactMcpRecord,
  redactWorkflowDefinitionFor,
  shouldRedactFor,
  workflowReadLensFor,
  type Permission,
  type PrivilegedNodeLens,
  type Task,
} from '@agent-workflow/shared'
import { redactSensitiveString } from '@/platform/contracts/redact'
import {
  serializeMcpFor,
  serializePluginFor,
  serializeWorkflowFor,
  serializeWorkflowReceiptFor,
} from '@/modules/resource-catalog/domain/tokenReadRedaction'
import {
  redactEventPayload,
  redactStdout,
  serializeTaskFor,
} from '@/modules/task-execution/domain/tokenReadRedaction'
import ts from 'typescript'
import { sourceUnit } from './architecture/census'

const BACKEND = resolve(import.meta.dir, '..')
const SRC = join(BACKEND, 'src')
const RC_HOME = 'modules/resource-catalog/domain/tokenReadRedaction.ts'
const TE_HOME = 'modules/task-execution/domain/tokenReadRedaction.ts'

const parse = (path: string, text: string) => sourceUnit(path, text).source

const read = (srcRelative: string) => readFileSync(join(SRC, srcRelative), 'utf8')

/** The module a file takes `name` from (resolved below `src` for relative and `@/` specifiers), or null. */
function importSourceOf(fileSrcRelative: string, text: string, name: string): string | null {
  for (const statement of parse(fileSrcRelative, text).statements) {
    if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) continue
    const specifier = statement.moduleSpecifier
    if (specifier === undefined || !ts.isStringLiteral(specifier)) continue
    const elements = ts.isImportDeclaration(statement)
      ? statement.importClause?.namedBindings !== undefined &&
        ts.isNamedImports(statement.importClause.namedBindings)
        ? statement.importClause.namedBindings.elements
        : []
      : statement.exportClause !== undefined && ts.isNamedExports(statement.exportClause)
        ? statement.exportClause.elements
        : []
    if (!elements.some((element) => element.name.text === name)) continue
    const raw = specifier.text
    if (raw.startsWith('@/')) return raw.slice(2)
    if (raw.startsWith('.'))
      return normalize(join(dirname(fileSrcRelative), raw)).replaceAll('\\', '/')
    return raw
  }
  return null
}

// The retired implementation (HEAD `159f65f44` `auth/tokenRedaction.ts` with identity-access's `redactMcpRecord`),
// logic verbatim, kept as the oracle for ④. It composes the same shared walkers and the platform string redactor,
// which did not move.
const legacy = (() => {
  const marker = '***'
  type Source = 'session' | 'pat' | 'daemon'
  interface Lens {
    source: Source
    privileged: PrivilegedNodeLens
  }
  const isPlainObject = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v)
  const maskValues = (value: unknown): unknown =>
    isPlainObject(value)
      ? Object.fromEntries(Object.keys(value).map((key) => [key, marker]))
      : value
  function redactMcp<T>(record: T): T {
    if (!isPlainObject(record)) return record
    const config = record.config
    if (!isPlainObject(config)) return record
    const nextConfig: Record<string, unknown> = { ...config }
    if ('env' in nextConfig) nextConfig.env = maskValues(nextConfig.env)
    if ('headers' in nextConfig) nextConfig.headers = maskValues(nextConfig.headers)
    if (isPlainObject(nextConfig.oauth) && 'clientSecret' in nextConfig.oauth)
      nextConfig.oauth = { ...nextConfig.oauth, clientSecret: marker }
    return { ...record, config: nextConfig } as T
  }
  const shouldRedact = (source: Source) => source === 'pat'
  const lensFor = (actor: { source: Source; permissions: ReadonlySet<Permission> }): Lens => ({
    source: actor.source,
    privileged: privilegedNodeLensFor(actor),
  })
  function definitionShaped<T>(value: T, lens: Lens): T {
    const channelMasked = shouldRedact(lens.source) ? maskWorkflowScriptEnv(value, marker) : value
    return redactPrivilegedNodes(channelMasked, lens.privileged, marker)
  }
  return {
    lensFor,
    mcp: <T>(record: T, source: Source): T => (shouldRedact(source) ? redactMcp(record) : record),
    workflow<T extends { definition: unknown }>(record: T, lens: Lens): T {
      const masked = definitionShaped(record.definition, lens)
      return masked === record.definition ? record : ({ ...record, definition: masked } as T)
    },
    receipt<T extends { snapshot: { definition: unknown } }>(receipt: T, lens: Lens): T {
      const current = receipt.snapshot.definition
      const masked = definitionShaped(current, lens)
      return masked === current
        ? receipt
        : ({ ...receipt, snapshot: { ...receipt.snapshot, definition: masked } } as T)
    },
    task<T extends Task>(task: T, lens: Lens): T {
      const masked = definitionShaped(task.workflowSnapshot, lens)
      return masked === task.workflowSnapshot ? task : ({ ...task, workflowSnapshot: masked } as T)
    },
    plugin<T>(record: T, source: Source): T {
      if (!shouldRedact(source) || !isPlainObject(record)) return record
      const spec = record.spec
      if (typeof spec !== 'string') return record
      return { ...record, spec: redactSensitiveString(spec) } as T
    },
    event(payload: unknown, source: Source): unknown {
      if (!shouldRedact(source)) return payload
      if (typeof payload === 'string') return redactSensitiveString(payload)
      try {
        return JSON.parse(redactSensitiveString(JSON.stringify(payload))) as unknown
      } catch {
        return payload
      }
    },
    stdout: (text: string) => redactSensitiveString(text),
  }
})()

describe('RFC-643 ③ —— 接线', () => {
  test('三个 resource-catalog 绑定与任务绑定从本模块 domain 取出口函数', () => {
    for (const [file, name, home] of [
      ['modules/resource-catalog/inbound/http/mcpRoutes.ts', 'serializeMcpFor', RC_HOME],
      ['modules/resource-catalog/inbound/http/pluginRoutes.ts', 'serializePluginFor', RC_HOME],
      ['modules/resource-catalog/inbound/http/workflowRoutes.ts', 'serializeWorkflowFor', RC_HOME],
      [
        'modules/resource-catalog/inbound/http/workflowRoutes.ts',
        'serializeWorkflowReceiptFor',
        RC_HOME,
      ],
      ['modules/task-execution/inbound/http/taskRoutes.ts', 'serializeTaskFor', TE_HOME],
      ['modules/task-execution/inbound/http/taskRoutes.ts', 'redactEventPayload', TE_HOME],
      ['modules/task-execution/inbound/http/taskRoutes.ts', 'redactStdout', TE_HOME],
    ] as const)
      expect([file, name, importSourceOf(file, read(file), name)]).toEqual([
        file,
        name,
        home.replace(/\.ts$/, ''),
      ])
  })

  test('WebSocket 重放与任务路由取同一个事件脱敏：模块根转出 domain 的函数，bootstrap 交给 WS 层', () => {
    expect(
      importSourceOf(
        'modules/task-execution/composition.ts',
        read('modules/task-execution/composition.ts'),
        'redactEventPayload',
      ),
    ).toBe(TE_HOME.replace(/\.ts$/, ''))
    const daemon = read('bootstrap/daemonApplication.ts')
    expect(importSourceOf('bootstrap/daemonApplication.ts', daemon, 'redactEventPayload')).toBe(
      'modules/task-execution/composition',
    )
    expect(daemon).toContain('redactTaskEventPayload: redactEventPayload,')
  })

  test('MCP 的错误文本经 platform 的字符串脱敏离开', () => {
    // RFC-644: the MCP surface moved into platform/mcp.
    const server = read('platform/mcp/server.ts')
    expect(importSourceOf('platform/mcp/server.ts', server, 'redactSensitiveString')).toBe(
      'platform/contracts/redact',
    )
    expect(server).toContain("content: [{ type: 'text', text: redactSensitiveString(text) }]")
  })
})

describe('RFC-643 ④ —— 行为对拍', () => {
  const sources = ['session', 'pat', 'daemon'] as const
  const permissionSets: ReadonlySet<Permission>[] = [
    new Set(),
    new Set(['scripts:author']),
    new Set(['code-host-calls:author']),
    new Set(['scripts:author', 'code-host-calls:author']),
  ]
  const definitions = () => [
    {
      nodes: [
        { id: 'in', kind: 'input', inputKey: 'context' },
        {
          id: 's1',
          kind: 'script',
          language: 'python',
          script: 'print(1)',
          dependencies: ['requests==2.31.0'],
          env: { API_TOKEN: 'sk-live', LOG: 'debug' },
        },
        {
          id: 'c1',
          kind: 'code-host-call',
          provider: 'gitlab',
          action: 'x',
          params: { project: 'p' },
          request: { method: 'GET', path: '/a', body: 'b', query: { q: '1' } },
        },
      ],
      edges: [],
    },
    { nodes: [{ id: 'a', kind: 'agent-single' }] },
    null,
    'not-a-definition',
  ]
  const mcps = [
    { id: 'm1', config: { type: 'local', command: ['x'], env: { K: 'v' } } },
    {
      id: 'm2',
      config: {
        type: 'remote',
        url: 'https://x',
        headers: { Authorization: 'Bearer s' },
        oauth: { clientId: 'i', clientSecret: 's' },
      },
    },
    { id: 'm3' },
    null,
    'text',
  ]
  const plugins = [
    { id: 'p', spec: 'git+https://u:ghp_secret0123456789@github.com/o/r.git' },
    { id: 'p2', spec: 42 },
    null,
  ]
  const payloads: unknown[] = [
    'token=abc https://u:p@h/x',
    { tool: 'bash', nested: { deep: ['password=zz'] } },
    42,
    null,
    { at: new Date(0) },
  ]
  /** Same JSON and the same same-reference answer. */
  const shape = (output: unknown, input: unknown) => [JSON.stringify(output), output === input]

  test('定义类出口（工作流、回执、任务）与镜头', () => {
    let checks = 0
    for (const source of sources)
      for (const permissions of permissionSets) {
        const principal = { source, permissions }
        const oldLens = legacy.lensFor(principal)
        const lens = workflowReadLensFor(principal)
        expect(lens).toEqual(oldLens)
        for (const definition of definitions()) {
          const record = { id: 'w', definition, version: 1 }
          expect(shape(serializeWorkflowFor(record, lens), record)).toEqual(
            shape(legacy.workflow(record, oldLens), record),
          )
          const receipt = { clientMutationId: 'm', snapshot: { name: 'n', definition } }
          expect(shape(serializeWorkflowReceiptFor(receipt, lens), receipt)).toEqual(
            shape(legacy.receipt(receipt, oldLens), receipt),
          )
          const task = { id: 't', workflowSnapshot: definition, status: 'done' } as unknown as Task
          expect(shape(serializeTaskFor(task, lens), task)).toEqual(
            shape(legacy.task(task, oldLens), task),
          )
          expect(shape(redactWorkflowDefinitionFor(definition, lens), definition)).toEqual(
            shape(legacy.workflow({ definition }, oldLens).definition, definition),
          )
          checks += 4
        }
      }
    expect(checks).toBe(3 * 4 * 4 * 4)
  })

  test('MCP、插件、节点事件、stdout 与 MCP 记录遮蔽本身', () => {
    for (const source of sources) {
      expect(shouldRedactFor(source)).toBe(source === 'pat')
      for (const record of mcps)
        expect(shape(serializeMcpFor(record, source), record)).toEqual(
          shape(legacy.mcp(record, source), record),
        )
      for (const record of plugins)
        expect(shape(serializePluginFor(record, source), record)).toEqual(
          shape(legacy.plugin(record, source), record),
        )
      for (const payload of payloads)
        expect(shape(redactEventPayload(payload, source), payload)).toEqual(
          shape(legacy.event(payload, source), payload),
        )
    }
    for (const record of mcps)
      expect(shape(redactMcpRecord(record), record)).toEqual(
        shape(legacy.mcp(record, 'pat'), record),
      )
    const text = 'cloning https://u:ghp_secret0123456789@github.com/x/y.git'
    expect(redactStdout(text)).toBe(legacy.stdout(text))
    expect(REDACTED).toBe('***')
  })
})

describe('RFC-643 ⑤ —— 负对照', () => {
  test('接线判据认得出错误的来源', () => {
    const file = 'modules/task-execution/inbound/http/probe.ts'
    expect(
      importSourceOf(
        file,
        "import { redactEventPayload } from '../../../resource-catalog/domain/tokenReadRedaction'",
        'redactEventPayload',
      ),
    ).toBe('modules/resource-catalog/domain/tokenReadRedaction')
    expect(
      importSourceOf(
        file,
        "import { serializeTaskFor } from '@agent-workflow/shared'",
        'serializeTaskFor',
      ),
    ).toBe('@agent-workflow/shared')
    expect(
      importSourceOf(
        file,
        "import { other } from '../../domain/tokenReadRedaction'",
        'redactStdout',
      ),
    ).toBeNull()
  })
})
