// RFC-730 (RFC-294 W4-E5 step one) — workspace-insight consumes the participants given for its purpose, not task rows,
// host paths or process / model handles.
//
// Why this guard exists: before RFC-730 workspace-insight read a task through four shapes (the code-workspace queries, the
// worktree locator, the call-graph read model and the whole task DTO its route read), resolved the narrative's runtime
// through a bootstrap closure, ran the narrative on task execution's system agent run family (process / model handles,
// retained contents, workspace scopes) and handed a host path (`capabilities.indexRoot`) through its application layer to
// the SCIP indexer. RFC-294 design §3.4 keeps exactly these out of the context. Locks:
// ① no workspace-insight file imports the retired shapes (`SystemAgentRunFamily`, the four task reads, the wrapper
//    progress decode); its task-execution imports are the purpose participants only (the insight snapshot, the narrative
//    run, the timeline comparator, the operator gate) — an import declaration, a re-export, an `import('…')` type or call
//    and a relative path all count; its route takes the operator gate only and never reads the task DTO;
// ② workspace-insight's runtime-management imports come only from `public/participants`, and there is at least one (the
//    WI → RM edge RFC-294 drew is used — the system runtime snapshot);
// ③ no backend file names `indexRoot`; source-control's content capabilities offer the opaque `WorkspaceIndexTarget`
//    beside `indexing` and nothing else, and workspace-insight's deep port takes that target and the content's snapshot
//    identity, both branded;
// ④ workspace-insight's own ports (`application/ports/`) declare exactly the listed names, and their bare strings go by
//    listed names: a host path or a process handle comes back as a new member (`workingDirectory?: string`), a new port
//    or a copied participant shape, and none of those imports anything ①–③ look at (RFC-294 review 2026-12-22, F62);
// ⑤ negative controls feed forged sources.
// The guard reads sources only; the behaviour (the snapshot, the runtime freeze, the run and the call-graph refresh) is in
// `rfc730-workspace-insight-snapshot-participants.test.ts`.
import { describe, expect, test } from 'bun:test'
import { posix, resolve } from 'node:path'
import ts from 'typescript'
import { backendUnits, sourceUnit, type SourceUnit } from './census'

const REPO = resolve(import.meta.dir, '../../../..')
const SRC = 'packages/backend/src/'
const WI = SRC + 'modules/workspace-insight/'
const ROUTES = WI + 'inbound/http/taskWorkspaceInsightRoutes.ts'
const SC_PORT = SRC + 'modules/source-control/application/ports/repositoryRevisionContent.ts'
const DEEP_PORT = WI + 'application/ports/structuralDeepIndexing.ts'
const TE_PUBLIC = '@/modules/task-execution/public/'
const RM_PREFIX = '@/modules/runtime-management/'
const RM_PARTICIPANTS = '@/modules/runtime-management/public/participants'

/** What workspace-insight may take from each task-execution public entry. */
const TASK_EXECUTION_ALLOWED: Readonly<Record<string, readonly string[]>> = {
  participants: [
    'ChangeNarrativeRunParticipant',
    'ChangeNarrativeRunRequest',
    'ChangeNarrativeRunResult',
  ],
  types: [
    'TaskInsightNarrativeSubject',
    'TaskInsightNodeIntent',
    'TaskInsightNodeRun',
    'TaskInsightRepository',
    'TaskInsightSnapshot',
    'TaskInsightSnapshotInclude',
    'TaskInsightSnapshotQuery',
    'TaskRepositoryCheckpoint',
  ],
  queries: ['compareNodeRunsForTimeline'],
  // the operator gate the narrative trigger and cancel run first (`requireOperator`)
  commands: ['TaskRouteOperations'],
}

/** The shapes RFC-730 retired from workspace-insight: the family, the four task reads and the stored-form decode. */
const RETIRED = [
  'SystemAgentRunFamily',
  'TaskCodeWorkspaceQueries',
  'CodeWorkspaceTask',
  'CodeNodeRunSnapshot',
  'TaskWorktreeLocator',
  'TaskWorktreeLocation',
  'TaskCallGraphWorkspaceReadModel',
  'TaskCallGraphWorkspace',
  'readWrapperGitBaseline',
  'workspaceRefFromStored',
] as const

const PORTS = WI + 'application/ports/'
/** What each port file exports. A new port is listed here, with a purpose that is not a task row, a path or a process. */
const PORT_EXPORTS: Readonly<Record<string, readonly string[]>> = {
  'actor.ts': ['Actor'],
  'changeNarrativeRecords.ts': ['ChangeNarrativeClaim', 'ChangeNarrativeRecords'],
  'codeReviewArtifacts.ts': ['CodeReviewArtifactStore', 'StructuralDiffArtifactKey'],
  'codeReviewTaskExistence.ts': ['CodeReviewTaskExistence'],
  'structuralDeepIndexing.ts': [
    'DeepDeps',
    'IndexAnswer',
    'ScipIndexAnswers',
    'StructuralDeepIndexing',
  ],
  'taskWorkspaceInsight.ts': [
    'ChangeNarrativeGenerating',
    'ChangeNarrativeRuntimeSelection',
    'CodeIntelQuery',
    'FileContentResult',
    'FileSymbolsQuery',
    'StructuralDiffOptions',
    'TaskFileContentQuery',
    'TaskWorkspaceInsight',
  ],
}
/** The names the ports' bare strings go by (`name=>`: what a method of that name returns), and what each is. */
const PORT_STRINGS: Readonly<Record<string, string>> = {
  taskId: 'an id',
  nodeRunId: 'an id',
  attemptId: 'the identity of one narrative generation',
  ids: 'task ids',
  'existingTaskIds=>': 'task ids',
  generation: "the task's terminal generation",
  path: 'a file, relative to its repository',
  basePath: 'a file, relative to its repository (its name before a rename)',
  repo: "a repository's wire key within the task ('.' is the root)",
  repoKey: "a repository's wire key within the task ('.' is the root)",
  content: "a file's text",
  name: 'the clicked identifier',
  methodRef: "a call-graph method's reference",
  reason: 'why the indexer did not answer',
  runtimeName: 'a runtime profile name',
  defaultRuntime: 'a runtime profile name',
}

const flat = (text: string) => text.replace(/\s+/g, '')
const short = (path: string) => path.slice(SRC.length)

function walk(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node)
  node.forEachChild((child) => walk(child, visit))
}

/** The name an `import('…')` type takes from its module (`*`: the whole module). */
function importTypeName(qualifier: ts.EntityName | undefined): string {
  let name = qualifier
  while (name !== undefined && ts.isQualifiedName(name)) name = name.left
  return name === undefined ? '*' : name.text
}

/** Everything a unit imports or re-exports, by declaration, `import('…')` type or call: the module and the names (a
 *  relative specifier is spelled from `@/`). */
function namedImports(unit: SourceUnit): { specifier: string; names: string[] }[] {
  const out: { specifier: string; names: string[] }[] = []
  walk(unit.source, (node) => {
    if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteralLike(node.argument.literal)
    )
      out.push({
        specifier: node.argument.literal.text,
        names: [importTypeName(node.qualifier)],
      })
    else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments[0] !== undefined &&
      ts.isStringLiteralLike(node.arguments[0])
    )
      out.push({ specifier: node.arguments[0].text, names: ['*'] })
  })
  for (const statement of unit.source.statements) {
    if (
      (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) &&
      statement.moduleSpecifier !== undefined &&
      ts.isStringLiteralLike(statement.moduleSpecifier)
    ) {
      const names: string[] = []
      const bindings = ts.isImportDeclaration(statement)
        ? statement.importClause?.namedBindings
        : statement.exportClause
      if (bindings !== undefined && (ts.isNamedImports(bindings) || ts.isNamedExports(bindings)))
        for (const element of bindings.elements)
          names.push((element.propertyName ?? element.name).text)
      else names.push('*')
      out.push({ specifier: statement.moduleSpecifier.text, names })
    }
  }
  return out.map(({ specifier, names }) => ({
    specifier: specifier.startsWith('.')
      ? '@/' + posix.join(posix.dirname(short(unit.path)), specifier)
      : specifier,
    names,
  }))
}

/** The members of an object type literal (by name), or of each union branch that is one. */
function typeMembers(node: ts.TypeNode, source: ts.SourceFile): Map<string, string>[] {
  if (ts.isUnionTypeNode(node)) return node.types.flatMap((branch) => typeMembers(branch, source))
  if (!ts.isTypeLiteralNode(node)) return []
  const members = new Map<string, string>()
  for (const member of node.members)
    if (ts.isPropertySignature(member) && member.type !== undefined)
      members.set(member.name.getText(source), flat(member.type.getText(source)))
  return [members]
}

export function snapshotParticipantFindings(units: readonly SourceUnit[]): string[] {
  const findings = new Set<string>()
  const unitOf = (path: string) => {
    const unit = units.find((candidate) => candidate.path === path)
    if (unit === undefined) findings.add('missing source: ' + short(path))
    return unit
  }
  // ① / ② workspace-insight's imports.
  let runtimeParticipants = 0
  for (const unit of units) {
    if (!unit.path.startsWith(WI)) continue
    for (const { specifier, names } of namedImports(unit)) {
      for (const name of names)
        if ((RETIRED as readonly string[]).includes(name))
          findings.add(`retired shape: ${short(unit.path)}: ${name}`)
      if (specifier.startsWith(TE_PUBLIC)) {
        const entry = specifier.slice(TE_PUBLIC.length)
        for (const name of names)
          if (!(TASK_EXECUTION_ALLOWED[entry] ?? []).includes(name))
            findings.add(
              `task-execution read outside the participants: ${short(unit.path)}: ${entry}.${name}`,
            )
      } else if (specifier.startsWith('@/modules/task-execution/'))
        findings.add(`task-execution internal import: ${short(unit.path)}: ${specifier}`)
      if (specifier.startsWith(RM_PREFIX)) {
        if (specifier === RM_PARTICIPANTS) runtimeParticipants += 1
        else
          findings.add(
            `runtime-management outside its participants: ${short(unit.path)}: ${specifier}`,
          )
      }
    }
  }
  if (runtimeParticipants === 0) findings.add('no runtime-management participant consumed')
  const routes = unitOf(ROUTES)
  if (routes !== undefined) {
    const gates = new Set<ts.Node>()
    walk(routes.source, (node) => {
      if (
        ts.isPropertyAccessExpression(node) &&
        node.name.text === 'get' &&
        flat(node.expression.getText(routes.source)).split('.').at(-1) === 'operations'
      )
        findings.add('the narrative route reads the task DTO')
      if (!ts.isTypeReferenceNode(node)) return
      const name = node.typeName.getText(routes.source)
      const [picked, members] = node.typeArguments ?? []
      if (
        name === 'Pick' &&
        picked !== undefined &&
        flat(members?.getText(routes.source) ?? '') === "'requireOperator'"
      )
        gates.add(picked)
      if (name === 'TaskRouteOperations' && !gates.has(node))
        findings.add('the narrative route takes more than the operator gate')
    })
  }
  // ③ no host path capability; the opaque target and the branded snapshot identity.
  for (const unit of units) {
    if (!unit.path.startsWith(SRC)) continue
    walk(unit.source, (node) => {
      if (ts.isIdentifier(node) && node.text === 'indexRoot')
        findings.add(`host path capability: ${short(unit.path)}`)
    })
  }
  const port = unitOf(SC_PORT)
  if (port !== undefined) {
    let shaped = false
    for (const statement of port.source.statements)
      if (
        ts.isTypeAliasDeclaration(statement) &&
        statement.name.text === 'RevisionContentCapabilities'
      ) {
        const branches = typeMembers(statement.type, port.source)
        const indexing = branches.find((members) => members.get('indexing') === 'true')
        shaped =
          indexing !== undefined &&
          [...indexing.keys()].sort().join() === 'indexTarget,indexing' &&
          indexing.get('indexTarget') === 'WorkspaceIndexTarget' &&
          branches.every((members) => members.size <= 2)
      }
    if (!shaped) findings.add('content capabilities: not the opaque indexer target')
  }
  const deep = unitOf(DEEP_PORT)
  if (deep !== undefined) {
    const wanted = new Map([
      ['computeDeepStructuralDiff', { indexTarget: 'WorkspaceIndexTarget' }],
      ['get', { indexTarget: 'WorkspaceIndexTarget', snapshot: 'WorkspaceContentSnapshotRef' }],
    ])
    for (const [method, members] of wanted) {
      let seen = false
      walk(deep.source, (node) => {
        if (
          ts.isMethodSignature(node) &&
          node.name.getText(deep.source) === method &&
          node.parameters[0]?.type !== undefined
        ) {
          const found = typeMembers(node.parameters[0].type, deep.source)[0]
          seen =
            found !== undefined &&
            Object.entries(members).every(([name, type]) => found.get(name) === type)
        }
      })
      if (!seen) findings.add(`deep port ${method}: not the branded target / snapshot identity`)
    }
  }
  return [...findings].sort()
}

/** The names a file exports: its own declarations and what it re-exports (`*`: a whole module). */
function exportedNames(source: ts.SourceFile): string[] {
  const names: string[] = []
  for (const statement of source.statements) {
    if (ts.isExportDeclaration(statement)) {
      if (statement.exportClause !== undefined && ts.isNamedExports(statement.exportClause))
        names.push(...statement.exportClause.elements.map((element) => element.name.text))
      else names.push('*')
      continue
    }
    const exported = ts.canHaveModifiers(statement)
      ? ts.getModifiers(statement)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
      : false
    if (exported !== true) continue
    if (ts.isVariableStatement(statement))
      names.push(...statement.declarationList.declarations.map((d) => d.name.getText(source)))
    else names.push((statement as ts.DeclarationStatement).name?.getText(source) ?? 'default')
  }
  return names
}

/** The member a `string` in a type belongs to: a property, a parameter, a method's result (`name=>`) or an alias. */
function stringMember(keyword: ts.Node, source: ts.SourceFile): string {
  for (let at: ts.Node | undefined = keyword.parent; at !== undefined; at = at.parent) {
    if (ts.isPropertySignature(at) || ts.isParameter(at) || ts.isTypeAliasDeclaration(at))
      return at.name.getText(source)
    if (ts.isMethodSignature(at) || ts.isFunctionDeclaration(at) || ts.isVariableDeclaration(at))
      return `${at.name?.getText(source) ?? 'default'}=>`
  }
  return '?'
}

/** ④ workspace-insight's ports: the listed exports only, bare strings under the listed names only. */
export function portSurfaceFindings(
  units: readonly SourceUnit[],
  expected: Readonly<Record<string, readonly string[]>> = PORT_EXPORTS,
  strings: Readonly<Record<string, string>> = PORT_STRINGS,
): string[] {
  const findings = new Set<string>()
  const files = new Map<string, SourceUnit>()
  for (const unit of units)
    if (unit.path.startsWith(PORTS)) files.set(unit.path.slice(PORTS.length), unit)
  const used = new Set<string>()
  for (const [file, unit] of files) {
    for (const name of exportedNames(unit.source))
      if (!(expected[file] ?? []).includes(name)) findings.add(`unlisted port: ${file}: ${name}`)
    walk(unit.source, (node) => {
      if (node.kind !== ts.SyntaxKind.StringKeyword) return
      const name = stringMember(node, unit.source)
      used.add(name)
      if (!(name in strings)) findings.add(`bare string under a new name: ${file}: ${name}`)
    })
  }
  for (const [file, names] of Object.entries(expected)) {
    const unit = files.get(file)
    const exported = unit === undefined ? [] : exportedNames(unit.source)
    for (const name of names)
      if (!exported.includes(name)) findings.add(`stale port: ${file}: ${name}`)
  }
  for (const name of Object.keys(strings))
    if (!used.has(name)) findings.add(`stale string name: ${name}`)
  return [...findings].sort()
}

describe('RFC-730 ①–④ workspace-insight reads its purpose participants only', () => {
  test('real corpus: no retired shape, participants only, the RM edge used, no host path, branded target and identity', () => {
    const units = backendUnits(REPO)
    expect(units.length).toBeGreaterThanOrEqual(3000)
    expect(snapshotParticipantFindings(units)).toEqual([])
    expect(portSurfaceFindings(units)).toEqual([])
  }, 60_000)
})

// ---------------------------------------------------------------------------------------------------------------------
// ⑤ negative controls
// ---------------------------------------------------------------------------------------------------------------------

const FORGED: Readonly<Record<string, string>> = {
  [WI + 'application/changeNarrative.ts']: [
    "import type { ChangeNarrativeRunParticipant } from '@/modules/task-execution/public/participants'",
    "import type { TaskInsightSnapshot } from '@/modules/task-execution/public/types'",
    "import type { SystemRuntimeSnapshotParticipant } from '@/modules/runtime-management/public/participants'",
  ].join('\n'),
  [WI + 'application/structuralDiff/nodeScope.ts']:
    "import { compareNodeRunsForTimeline } from '@/modules/task-execution/public/queries'\n",
  [ROUTES]: [
    "import type { TaskRouteOperations } from '@/modules/task-execution/public/commands'",
    "export interface Deps { readonly operations: Pick<TaskRouteOperations, 'requireOperator'> }",
    'export async function trigger(operations, id) { await operations.requireOperator(id) }',
  ].join('\n'),
  [SC_PORT]: [
    'export type RevisionContentCapabilities =',
    '  | { readonly indexing: false }',
    '  | { readonly indexing: true; readonly indexTarget: WorkspaceIndexTarget }',
  ].join('\n'),
  [DEEP_PORT]: [
    'export interface ScipIndexAnswers {',
    '  get(q: { taskId: string; snapshot: WorkspaceContentSnapshotRef; indexTarget: WorkspaceIndexTarget }): Promise<IndexAnswer>',
    '}',
    'export interface StructuralDeepIndexing {',
    '  computeDeepStructuralDiff(args: { baseline: StructuralDiff; indexTarget: WorkspaceIndexTarget; deps: DeepDeps }): Promise<StructuralDiff>',
    '}',
  ].join('\n'),
}
const forged = (
  edits: Readonly<Record<string, readonly [string, string]>> = {},
  extra: SourceUnit[] = [],
) => [
  ...Object.entries(FORGED).map(([path, text]) => {
    const edit = edits[path]
    if (edit === undefined) return sourceUnit(path, text)
    if (!text.includes(edit[0])) throw new Error(`forged ${path} has no ${edit[0]}`)
    return sourceUnit(path, text.replace(edit[0], edit[1]))
  }),
  ...extra,
]

describe('RFC-730 ⑤ negative controls', () => {
  test('a host path member, a process port, a copied participant or a stale entry in the ports', () => {
    expect(
      portSurfaceFindings(
        [
          sourceUnit(
            PORTS + 'deep.ts',
            [
              'export interface Deep {',
              '  /** the checkout the indexer runs in */',
              '  index(taskId: string, workingDirectory?: string): Promise<string | null>',
              "  readonly mode: 'deep' | 'baseline'",
              '}',
              'interface Local { readonly host: ReadonlyMap<string, number> }',
            ].join('\n'),
          ),
          sourceUnit(
            PORTS + 'narrativeProcess.ts',
            [
              'export interface NarrativeProcess { readonly pid: number; kill(): void }',
              "export type { ChangeNarrativeRunParticipant } from '@/modules/task-execution/public/participants'",
              "export * from './deep'",
            ].join('\n'),
          ),
        ],
        { 'deep.ts': ['Deep', 'Retired'], 'gone.ts': ['Gone'] },
        { taskId: 'an id', repo: 'a wire key' },
      ),
    ).toEqual([
      'bare string under a new name: deep.ts: host',
      'bare string under a new name: deep.ts: index=>',
      'bare string under a new name: deep.ts: workingDirectory',
      'stale port: deep.ts: Retired',
      'stale port: gone.ts: Gone',
      'stale string name: repo',
      'unlisted port: narrativeProcess.ts: *',
      'unlisted port: narrativeProcess.ts: ChangeNarrativeRunParticipant',
      'unlisted port: narrativeProcess.ts: NarrativeProcess',
    ])
  })

  test('the forged corpus with the participants only has no finding', () => {
    expect(snapshotParticipantFindings(forged())).toEqual([])
  })

  test('the system agent run family, a retired task read or a stored decode comes back', () => {
    expect(
      snapshotParticipantFindings(
        forged({}, [
          sourceUnit(
            WI + 'application/forged.ts',
            [
              "import type { SystemAgentRunFamily } from '@/modules/task-execution/public/participants'",
              "import type { TaskCodeWorkspaceQueries } from '@/modules/task-execution/public/types'",
              "import type { TaskWorktreeLocator } from '@/modules/task-execution/public/queries'",
              "import { workspaceRefFromStored } from '@/modules/source-control/public/types'",
            ].join('\n'),
          ),
        ]),
      ),
    ).toEqual([
      'retired shape: modules/workspace-insight/application/forged.ts: SystemAgentRunFamily',
      'retired shape: modules/workspace-insight/application/forged.ts: TaskCodeWorkspaceQueries',
      'retired shape: modules/workspace-insight/application/forged.ts: TaskWorktreeLocator',
      'retired shape: modules/workspace-insight/application/forged.ts: workspaceRefFromStored',
      'task-execution read outside the participants: modules/workspace-insight/application/forged.ts: participants.SystemAgentRunFamily',
      'task-execution read outside the participants: modules/workspace-insight/application/forged.ts: queries.TaskWorktreeLocator',
      'task-execution read outside the participants: modules/workspace-insight/application/forged.ts: types.TaskCodeWorkspaceQueries',
    ])
  })

  test('another task-execution read, an internal import or the task DTO read in the route', () => {
    expect(
      snapshotParticipantFindings(
        forged(
          {
            [ROUTES]: [
              "Pick<TaskRouteOperations, 'requireOperator'>",
              "Pick<TaskRouteOperations, 'requireOperator' | 'get'>",
            ],
          },
          [
            sourceUnit(
              WI + 'infrastructure/forged.ts',
              [
                "import type { TaskExecutionReadModels } from '@/modules/task-execution/public/types'",
                "import { createTaskInsightSnapshotQuery } from '@/modules/task-execution/infrastructure/taskInsightSnapshotQuery'",
              ].join('\n'),
            ),
          ],
        ),
      ),
    ).toEqual([
      'task-execution internal import: modules/workspace-insight/infrastructure/forged.ts: @/modules/task-execution/infrastructure/taskInsightSnapshotQuery',
      'task-execution read outside the participants: modules/workspace-insight/infrastructure/forged.ts: types.TaskExecutionReadModels',
      'the narrative route takes more than the operator gate',
    ])
    expect(
      snapshotParticipantFindings(
        forged({
          [ROUTES]: [
            'await operations.requireOperator(id)',
            'await operations.requireOperator(id); await operations.get(id)',
          ],
        }),
      ),
    ).toEqual(['the narrative route reads the task DTO'])
    // The whole operations type held under another name (the implementation gate's M27): both locks see it.
    expect(
      snapshotParticipantFindings(
        forged({
          [ROUTES]: [
            "readonly operations: Pick<TaskRouteOperations, 'requireOperator'> }",
            'readonly operations: TaskRouteOperations }\nexport const read = (deps: Deps, id: string) => deps.operations.get(id)',
          ],
        }),
      ),
    ).toEqual([
      'the narrative route reads the task DTO',
      'the narrative route takes more than the operator gate',
    ])
  })

  test('an import type, a dynamic import or a relative path is an import too', () => {
    expect(
      snapshotParticipantFindings(
        forged({}, [
          sourceUnit(
            WI + 'application/forged.ts',
            [
              "export type Family = import('@/modules/task-execution/public/participants').SystemAgentRunFamily",
              "export type Whole = typeof import('@/modules/runtime-management/public/queries')",
              "export const load = () => import('@/modules/task-execution/public/queries')",
              "import type { TaskInsightSnapshot } from '../../task-execution/public/types'",
              "import { createTaskInsightSnapshotQuery } from '../../task-execution/infrastructure/taskInsightSnapshotQuery'",
            ].join('\n'),
          ),
        ]),
      ),
    ).toEqual([
      'retired shape: modules/workspace-insight/application/forged.ts: SystemAgentRunFamily',
      'runtime-management outside its participants: modules/workspace-insight/application/forged.ts: @/modules/runtime-management/public/queries',
      'task-execution internal import: modules/workspace-insight/application/forged.ts: @/modules/task-execution/infrastructure/taskInsightSnapshotQuery',
      'task-execution read outside the participants: modules/workspace-insight/application/forged.ts: participants.SystemAgentRunFamily',
      'task-execution read outside the participants: modules/workspace-insight/application/forged.ts: queries.*',
    ])
  })

  test('runtime-management through anything but its participants, or not at all', () => {
    expect(
      snapshotParticipantFindings(
        forged({}, [
          sourceUnit(
            WI + 'composition/forged.ts',
            "import type { RuntimeExecutionQueries } from '@/modules/runtime-management/public/queries'\n",
          ),
        ]),
      ),
    ).toEqual([
      'runtime-management outside its participants: modules/workspace-insight/composition/forged.ts: @/modules/runtime-management/public/queries',
    ])
    expect(
      snapshotParticipantFindings(
        forged({
          [WI + 'application/changeNarrative.ts']: [
            "import type { SystemRuntimeSnapshotParticipant } from '@/modules/runtime-management/public/participants'",
            '',
          ],
        }),
      ),
    ).toEqual(['no runtime-management participant consumed'])
  })

  test('a host path capability, a plain-string target or an unbranded deep port', () => {
    expect(
      snapshotParticipantFindings(
        forged(
          {
            [SC_PORT]: [
              'readonly indexTarget: WorkspaceIndexTarget',
              'readonly indexTarget: WorkspaceIndexTarget; readonly indexRoot: string',
            ],
          },
          [
            sourceUnit(
              WI + 'application/codeIntel/forged.ts',
              'export const root = (content) => content.capabilities.indexRoot\n',
            ),
          ],
        ),
      ),
    ).toEqual([
      'content capabilities: not the opaque indexer target',
      'host path capability: modules/source-control/application/ports/repositoryRevisionContent.ts',
      'host path capability: modules/workspace-insight/application/codeIntel/forged.ts',
    ])
    expect(
      snapshotParticipantFindings(
        forged({
          [SC_PORT]: ['readonly indexTarget: WorkspaceIndexTarget', 'readonly indexTarget: string'],
          [DEEP_PORT]: ['snapshot: WorkspaceContentSnapshotRef', 'snapshotDigest: string'],
        }),
      ),
    ).toEqual([
      'content capabilities: not the opaque indexer target',
      'deep port get: not the branded target / snapshot identity',
    ])
    expect(
      snapshotParticipantFindings(
        forged({
          [DEEP_PORT]: [
            'baseline: StructuralDiff; indexTarget: WorkspaceIndexTarget',
            'baseline: StructuralDiff; worktreePath: string',
          ],
        }),
      ),
    ).toEqual(['deep port computeDeepStructuralDiff: not the branded target / snapshot identity'])
  })
})
