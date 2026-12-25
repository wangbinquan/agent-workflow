// RFC-376 G11: lock the target DAG and public contexts to the approved design, without inventories.
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { assemblyFindings } from './assemblyRules'
import { inboundBoundaryEdges, sourceUnit, type SourceUnit } from './census'
import { moduleWorkFindings, programFindings } from './programRules'
import { MODULE_LAYERS, TARGET_CONTEXT_EDGES, TARGET_PUBLIC_CONTEXTS } from './rfc294Target'
import { isWiringFile } from './wiringFiles'
const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..', '..')
const DESIGN = readFileSync(
  resolve(REPO_ROOT, 'design/RFC-294-backend-layered-target-architecture/design.md'),
  'utf8',
)
function designEdges(design: string): Array<{
  fromContext: string
  toContext: string
  role: string
  contract: string
}> {
  const mermaid = /```mermaid\nflowchart LR\n([\s\S]*?)\n```/.exec(design)?.[1]
  if (mermaid === undefined) throw new Error('RFC-294 context Mermaid block not found')
  const aliases = new Map<string, string>()
  for (const match of mermaid.matchAll(/\b([A-Z]+)\["([a-z0-9-]+)"\]/g))
    aliases.set(match[1]!, match[2]!)
  const edges: Array<{ fromContext: string; toContext: string; role: string; contract: string }> =
    []
  for (const line of mermaid.split('\n')) {
    const required =
      /^\s*([A-Z]+)(?:\[[^\]]+\])?\s+-\.\s+"implements ([^"]+)"\s+\.->\s+([A-Z]+)/.exec(line)
    if (required !== null) {
      edges.push({
        fromContext: aliases.get(required[1]!) ?? required[1]!,
        toContext: aliases.get(required[3]!) ?? required[3]!,
        role: 'required-implementation',
        contract: required[2]!,
      })
      continue
    }
    const offered = /^\s*([A-Z]+)(?:\[[^\]]+\])?\s+-->\s+([A-Z]+)/.exec(line)
    if (offered !== null) {
      edges.push({
        fromContext: aliases.get(offered[1]!) ?? offered[1]!,
        toContext: aliases.get(offered[2]!) ?? offered[2]!,
        role: 'offered-consumption',
        contract: 'exact-public-entrypoint',
      })
    }
  }
  const matrixLine = design
    .split('\n')
    .find((line) => line.startsWith('| IA `public/types` type-only'))
  if (matrixLine === undefined) throw new Error('RFC-294 authority type-only matrix not found')
  const contexts = [...matrixLine.matchAll(/`([a-z][a-z0-9-]+)`/g)]
    .map((match) => match[1]!)
    .filter((value) => value !== 'public' && value !== 'types')
  for (const fromContext of contexts) {
    edges.push({
      fromContext,
      toContext: 'identity-access',
      role: 'authority-type-only',
      contract: 'identity-access/public/types:AuthorizationSubjectRef+opaque-authority',
    })
  }
  return edges.sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)))
}

function designPublicContexts(design: string): string[] {
  const table = /### 3\.4 各模块最小 public surface\n[\s\S]*?\n\| 模块[\s\S]*?\n(.*?)\n\n/s.exec(
    design,
  )?.[1]
  if (table === undefined) throw new Error('RFC-294 §3.4 public-surface table not found')
  const excluded = new Set(['resource 子模块', 'resource-catalog/package', 'platform/contracts'])
  return [
    ...new Set(
      table
        .split('\n')
        .map((line) => /^\|\s*([^|]+?)\s*\|/.exec(line)?.[1]?.replaceAll('`', '').trim())
        .filter(
          (value): value is string =>
            value !== undefined && !/^:?-{3,}:?$/.test(value) && !excluded.has(value),
        )
        .map((value) => (value === 'resource-catalog/core' ? 'resource-catalog' : value)),
    ),
  ].sort()
}

/**
 * What each module layer may take of its own module, as the matrix of design §3 says it: the names between backticks that
 * follow `本模块`, up to the first `；`; behind `类型另可取` stand the places only a type may come from.
 */
function designLayers(design: string): Record<string, { any: string[]; types: string[] }> {
  const matrix = /## 3\. 层次与禁止依赖矩阵\n([\s\S]*?)\n常驻规则：/.exec(design)?.[1]
  if (matrix === undefined) throw new Error('RFC-294 §3 layer matrix not found')
  const names = (text: string): string[] =>
    [...text.replaceAll(/（[^）]*）/g, '').matchAll(/`([^`]+)`/g)].map((match) => match[1]!).sort()
  const rows: Record<string, { any: string[]; types: string[] }> = {}
  for (const line of matrix.split('\n')) {
    const row = /^\| module `([a-z]+)`[^|]*\| 本模块 ([^|；]+)/.exec(line)
    if (row === null) continue
    const [any = '', types = ''] = row[2]!.split('类型另可取')
    rows[row[1]!] = { any: names(any), types: names(types) }
  }
  return rows
}

/**
 * What the bootstrap row forbids, phrase by phrase: a piece of code, and the rule that refuses it in a file that puts parts
 * together and in one of the daemon's program. A phrase nobody can point to a rule for is a wish, not a rule.
 */
const BOOTSTRAP_FORBIDS: Readonly<
  Record<string, { readonly sample: string; readonly assembly: string; readonly program: string }>
> = {
  '模块 infrastructure 深引用': {
    sample: "import { a } from '@/modules/task-execution/infrastructure/a'",
    assembly: 'R1-inbound-module-internals',
    program: 'R1-inbound-module-internals',
  },
  '业务 if / switch': {
    sample:
      "import { createA } from '@/modules/task-execution/composition'\nexport const composeA = () => createA({ run: (request: any) => (request.id === 1 ? 1 : 2) })",
    assembly: 'branch',
    program: 'decides-for-a-module',
  },
  'DB 查询': {
    sample: "const rows = db.query('SELECT id FROM tasks')",
    assembly: 'sql',
    program: 'sql',
  },
  状态迁移: {
    sample: "const { tasks } = tablesOf(db)\nvoid db.update(tasks).set({ status: 'done' })",
    assembly: 'call:tablesOf',
    program: 'call:tablesOf',
  },
  编解码: {
    sample: 'const read = (text: string) => JSON.parse(text)',
    assembly: 'codec',
    program: 'codec',
  },
  领域错误: {
    sample: "import { NotFoundError } from '@/platform/errors/domainErrors'",
    assembly: 'domain-error',
    program: 'domain-error',
  },
  权限点: {
    sample: "const may = (actor: any) => actor.permissions.has('tasks:read')",
    assembly: 'permissions',
    program: 'permissions',
  },
}

function designBootstrapForbids(design: string): string[] {
  const cell = /^\| bootstrap +\|[^|\n]*\|([^|\n]*)\|/m.exec(design)?.[1]
  if (cell === undefined) throw new Error('RFC-294 §3 bootstrap row not found')
  return cell
    .split('、')
    .map((phrase) => phrase.trim())
    .sort()
}

function parityErrors(design: string): string[] {
  const expected = TARGET_CONTEXT_EDGES.map(({ fromContext, toContext, role, contract }) => ({
    fromContext,
    toContext,
    role,
    contract,
  })).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
  const errors: string[] = []
  try {
    if (JSON.stringify(designEdges(design)) !== JSON.stringify(expected))
      errors.push('target edge mismatch')
    if (
      JSON.stringify(designPublicContexts(design)) !==
      JSON.stringify([...TARGET_PUBLIC_CONTEXTS].sort())
    )
      errors.push('public context mismatch')
    const layers = designLayers(design)
    for (const layer of new Set([...Object.keys(MODULE_LAYERS), ...Object.keys(layers)])) {
      const target = Object.entries(MODULE_LAYERS).find(([name]) => name === layer)?.[1]
      if (
        target === undefined ||
        !Bun.deepEquals(layers[layer], {
          any: [...target.any].sort(),
          types: [...target.types].sort(),
        })
      )
        errors.push(`layer mismatch: ${layer}`)
    }
    if (!Bun.deepEquals(designBootstrapForbids(design), Object.keys(BOOTSTRAP_FORBIDS).sort()))
      errors.push('bootstrap row mismatch')
  } catch (error) {
    errors.push(String(error))
  }
  return errors
}
describe('RFC-376 G11 design parity', () => {
  test('design DAG, public contexts and module layers equal the independent target constants', () => {
    expect(parityErrors(DESIGN)).toEqual([])
  })
  test('design corpus has the complete offered, required and authority denominator', () => {
    // RFC-395 O adds 4 SC, 8 O2 closure and 1 Doctor required-SPI edges; RFC-488 adds the local MCP diagnostic
    // execution required-SPI edge (99 -> 100); RFC-489 adds the four run-family binding edges bootstrap now binds
    // (smoke into runtime management, native providers, task agent material references, workspace contents) (-> 104);
    // RFC-491 adds runtime-management's in-flight inventory read bound to Task Execution's port (-> 105); RFC-555 adds
    // Development Automation's integration adapter implementing the code-host event continuation (-> 106); RFC-556 adds
    // Task Execution's webhook participant and Resource Catalog's runtime profile usage reader (-> 108); RFC-557 adds
    // Resource Catalog's workgroup launch resources (-> 109); RFC-560 adds Task Execution's fusion engine task operations
    // (-> 110); RFC-562 adds Task Execution's hosted restore normalization participant for System Operations (-> 111).
    // RFC-724 replaces Task Execution's two workspace-GC ports for Source Control (the task facts and the prune CAS) with
    // the one anchor query Source Control's scratch / orphan phases still need (-> 110). RFC-732 adds Development
    // Automation's capability-template package owner for Resource Catalog (-> 111).
    expect(designEdges(DESIGN)).toHaveLength(111)
    expect(designPublicContexts(DESIGN)).toHaveLength(18)
  })
  test('in-memory design mutations add and remove edges, rename a context, or delete the IA row', () => {
    const fixture = `
\`\`\`mermaid
flowchart LR
 A["task-execution"] --> B["identity-access"]
\`\`\`
| IA \`public/types\` type-only | \`task-execution\` |
### 3.4 各模块最小 public surface
| 模块 | surface |
| --- | --- |
| task-execution | types |

`
    expect(designEdges(fixture)).toHaveLength(2)
    expect(designEdges(fixture.replace(' A[', ' B --> A\n A['))).toHaveLength(3)
    expect(designEdges(fixture.replace(/ A.* --> B.*\n/, '\n'))).toHaveLength(1)
    expect(designEdges(fixture.replace('task-execution', 'renamed-context'))[0]?.fromContext).toBe(
      'renamed-context',
    )
    expect(() => designEdges(fixture.replace(/\| IA[^\n]*\n/, ''))).toThrow(
      'authority type-only matrix',
    )
    const mutateDiagram = (mutate: (diagram: string) => string): string =>
      DESIGN.replace(/```mermaid\nflowchart LR\n[\s\S]*?\n```/, mutate)
    const mutations = [
      mutateDiagram((diagram) => diagram.replace('flowchart LR', 'flowchart LR\n  TE --> IA')),
      mutateDiagram((diagram) => diagram.replace(/^.* --> .*\n/m, '')),
      mutateDiagram((diagram) => diagram.replace('["task-execution"]', '["renamed-context"]')),
      DESIGN.replace(/^\| IA[^\n]*\n/m, ''),
    ]
    mutations.forEach((changed, index) =>
      expect(parityErrors(changed).length, `design mutation ${index}`).toBeGreaterThan(0),
    )
  })
  // RFC-737: the guard judges by the table in rfc294Target.ts, people read the matrix; neither changes alone.
  test('a layer row that says more, says less, is renamed or is missing fails, and names the layer', () => {
    expect(Object.keys(designLayers(DESIGN)).sort()).toEqual(Object.keys(MODULE_LAYERS).sort())
    const mismatches = (mutate: (design: string) => string): string[] => {
      const changed = mutate(DESIGN)
      expect(changed).not.toBe(DESIGN)
      return parityErrors(changed)
    }
    const domain = '| 本模块 `domain`；'
    expect(mismatches((text) => text.replace(domain, '| 本模块 `domain`、`public`；'))).toEqual([
      'layer mismatch: domain',
    ])
    const adapters = '本模块 `domain`、`application`、`infrastructure`，类型另可取 `public`、'
    expect(
      mismatches((text) => text.replace(adapters, adapters.replace('，类型另可取 ', '、'))),
    ).toEqual(['layer mismatch: infrastructure'])
    expect(mismatches((text) => text.replace('`public`、`inbound`；', '`public`；'))).toEqual([
      'layer mismatch: inbound',
    ])
    expect(mismatches((text) => text.replace('| module `public` ', '| module `offer` '))).toEqual([
      'layer mismatch: public',
      'layer mismatch: offer',
    ])
    expect(mismatches((text) => text.replace(/^\| module `engine`[^\n]*\n/m, ''))).toEqual([
      'layer mismatch: engine',
    ])
  })
  // RFC-739: until 2026-12-24 nothing held `bootstrap/` to this row outside `daemonModules/`.
  test('each thing the bootstrap row forbids is refused in both kinds of file there', () => {
    const bootstrap = (file: string) => `packages/backend/src/bootstrap/${file}`
    for (const [phrase, { sample, assembly, program }] of Object.entries(BOOTSTRAP_FORBIDS)) {
      const parts = sourceUnit(bootstrap('daemonApplication.ts'), sample)
      const start = sourceUnit(bootstrap('daemonStart.ts'), sample)
      expect([isWiringFile(parts.path), isWiringFile(start.path)]).toEqual([true, false])
      const refused = (
        unit: SourceUnit,
        own: (source: SourceUnit['source']) => { rule: string }[],
      ) =>
        [...own(unit.source), ...moduleWorkFindings(unit.source), ...inboundBoundaryEdges([unit])]
          .map(({ rule }) => rule)
          .filter((rule) => rule === assembly || rule === program)
      expect(refused(parts, assemblyFindings), phrase).toEqual([assembly])
      expect(refused(start, programFindings), phrase).toEqual([program])
    }
  })
  test('a bootstrap row that forbids more, less or is missing fails', () => {
    const errors = (mutate: (design: string) => string): string[] => {
      const changed = mutate(DESIGN)
      expect(changed).not.toBe(DESIGN)
      return parityErrors(changed)
    }
    expect(errors((text) => text.replace('、领域错误、权限点', '、权限点'))).toEqual([
      'bootstrap row mismatch',
    ])
    expect(
      errors((text) => text.replace('、领域错误、权限点', '、领域错误、网络、权限点')),
    ).toEqual(['bootstrap row mismatch'])
    expect(errors((text) => text.replace(/^\| bootstrap [^\n]*\n/m, ''))).toEqual([
      'Error: RFC-294 §3 bootstrap row not found',
    ])
  })
  test('malformed design blocks cannot produce an empty green result', () => {
    expect(() => designLayers('export const fixture = {};')).toThrow('layer matrix')
    expect(() => designEdges('export const fixture = {};')).toThrow('Mermaid block')
    expect(() => designPublicContexts('export const fixture = {};')).toThrow('public-surface table')
  })
})
