// RFC-682 (RFC-294 S15 batch 4b) — the task route read projections, the factory and the rest of the route file.
//
// `infrastructure/taskRouteOperations.ts` held the read projections (list / summary with their single-flight merge,
// detail, node runs, events, stdout), the access gates, the multipart launch, the diff and the factory, with the node-run
// projection reading collaboration's `doc_versions` directly. RFC-682 moves the factory and the read use cases to
// `application/taskRoutes/` (`taskRouteOperations.ts`, `taskRouteQueries.ts`), the statements and row mappings verbatim
// to the read adapter `infrastructure/taskRouteReads.ts` behind `application/ports/taskRouteReads.ts`, the assembly to
// `composition/taskRouteOperations.ts`, and the `doc_versions` read to collaboration's `TaskNodeRunClarifyNavPort`
// (`reviewDocumentVersions`). The route file is deleted without a forwarding module. This guard locks:
// ① placement: the route file is gone and nothing takes it; each moved name is declared once in task-execution, in its
//    file; the factory is the application's and the composition only exports its three assemblies and the dependency type;
// ② layering: the application files and the port take no infrastructure, inbound, composition (except the type-only
//    required ports), drizzle / hono / bun:sqlite, persistence, HTTP, content or archive module, and name none of the
//    infrastructure types the read adapter keeps;
// ③ statements: none outside the read adapter (application, port, composition); the adapter builds no error and throws
//    nothing; its single-statement members hand back the query or call itself;
// ④ `doc_versions`: no task-execution file names the table and the ledger has no entry for it; collaboration's method is
//    not async and is HEAD's statement verbatim, the collaboration adapter hands it through; the node-run projection's
//    `Promise.all` keeps HEAD's element order;
// ⑤ the composition assembles only (no branch, loop, try, throw, error or check call);
// ⑥ the read-side error construction sites per function (RFC-662: HEAD's 14), the access gate order, the single-flight key.
// Behaviour on both engines: the moved statement equals the inlined HEAD statement (SQL, bound values, rows); the node-run
// projection's review fields equal the oracle computed from the inlined HEAD rows; the review documents are read right
// after the clarify rounds, as in HEAD. Only production files are read (this guard never walks the test tree); every source
// judgement has a negative control on altered text.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { describe, expect, test } from 'bun:test'
import ts from 'typescript'
import { eq } from 'drizzle-orm'
import {
  SYSTEM_DECIDER,
  clarifyNavKindForRoundStatus,
  isHumanReviewConclusion,
  selectCurrentReviewRound,
} from '@agent-workflow/shared'
import moduleDebt from './fixtures/rfc395-module-table-ownership-debt.json'
import { referencedPersistenceTables } from './architecture/tableOwnership'
import { sourceUnit } from './architecture/census'
import { persistenceSchema } from '@/bootstrap/persistenceSchema'
import { describeEachProvider } from './helpers/eachProvider'
import { o2Ports } from './helpers/o2Closure'
import { nodeRunFixture, taskFixture } from './helpers/model'
import { taskRouteReadsFor } from './helpers/taskRouteReads'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import { legacyContentRef } from '@/platform/content/contentRef'
import { contentRowColumns } from '@/platform/content/infrastructure/contentStore'
import { createTaskNodeRunClarifyNav } from '@/modules/collaboration/infrastructure/taskCollaborationReads'
import { taskNodeRunsProjection } from '@/modules/task-execution/application/taskRoutes/taskRouteQueries'
import { deriveReviewRoundTiming } from '@/modules/task-execution/application/reviewRoundTiming'
import { composeTaskMemorySnapshotPort } from '@/modules/memory/composition'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'

const BACKEND = resolve(import.meta.dir, '..')
const SRC = join(BACKEND, 'src')
const TE = 'modules/task-execution/'
const CO = 'modules/collaboration/'
const OLD = `${TE}infrastructure/taskRouteOperations`
const FACTORY = `${TE}application/taskRoutes/taskRouteOperations`
const QUERIES = `${TE}application/taskRoutes/taskRouteQueries`
const PORT = `${TE}application/ports/taskRouteReads`
const ADAPTER = `${TE}infrastructure/taskRouteReads`
const ASSEMBLY = `${TE}composition/taskRouteOperations`
const REQUIRED = `${TE}composition/required-ports`
const PROVIDER = `${TE}composition/providerRuntime`
const CO_READS = `${CO}infrastructure/taskCollaborationReads`
const CO_ADAPTER = `${CO}application/adapters/task-execution-adapter`
const CO_PORT = `${CO}application/ports/taskCollaborationReads`
const APPLICATION = [FACTORY, QUERIES, PORT]
const CORPUS_TIMEOUT = 60_000

/** Where each moved (or new) name is declared now (top-level declarations). */
const PLACED: Readonly<Record<string, readonly string[]>> = {
  [FACTORY]: ['TaskRouteOperationsPorts', 'createTaskRouteOperations'],
  [QUERIES]: [
    'TASK_DIFF_MAX_BYTES',
    'TaskRouteMultipartParser',
    'parseJson',
    'builtinCandidateWorkflow',
    'taskAccessRow',
    'assertTaskVisibleProjection',
    'requireTaskOperatorProjection',
    'taskMembersProjection',
    'replaceTaskMembersProjection',
    'TaskRouteMultipartLaunchDependencies',
    'launchMultipartTask',
    'commitPush',
    'taskNodeRunsProjection',
    'assertNodeRunOwner',
    'nodeRunEventsProjection',
    'nodeRunStdoutProjection',
    'taskDiffProjection',
  ],
  [PORT]: [
    'TaskRouteWorkflowCatalogIdentity',
    'TaskRouteAccessRow',
    'TaskRouteNodeRunOutputRow',
    'TaskRouteReads',
  ],
  [ASSEMBLY]: [
    'TaskRouteOperationsDependencies',
    'composeTaskRouteCommandReads',
    'composeTaskRouteCommandStore',
    'composeTaskRouteOperations',
  ],
}
/** The read adapter's exports (HEAD's projections verbatim, the port factories and their dependency type). */
const ADAPTER_EXPORTS = [
  'STDOUT_OMITTED_MARKER',
  'STDOUT_TAIL_BUDGET_BYTES',
  'STDOUT_TAIL_ROW_CAP',
  'TaskReadProjectionDependencies',
  'TaskRouteReadsDependencies',
  'createTaskDetailReads',
  'createTaskRouteReads',
  'listItems',
  'loadTask',
  'loadTaskProjection',
  'nodeRunEventsPage',
  'nodeRunStdoutTail',
  'taskListItemsProjection',
  'taskListSummariesProjection',
]
/** Unrelated task-execution declarations that share a placed name (they predate RFC-682), pinned one by one. */
const HOMONYMS: Readonly<Record<string, readonly string[]>> = {
  parseJson: [
    `${TE}application/taskRoutes/taskRouteGates`,
    `${TE}infrastructure/taskRouteReads`,
    `${TE}infrastructure/workgroupTurnsPersistence`,
  ],
}

const slash = (path: string) => path.split('\\').join('/')
const parse = (path: string, text: string) =>
  ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
const read = (rel: string) => readFileSync(join(SRC, `${rel}.ts`), 'utf8')
const flat = (text: string) => text.replace(/\s+/g, ' ')
/** The code without its comments (printed from the syntax tree; strings kept), on one line. */
const code = (path: string, text: string) =>
  flat(ts.createPrinter({ removeComments: true }).printFile(parse(path, text)))
const count = (body: string, marker: string) => body.split(marker).length - 1
function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : walk(path)
    return /\.[cm]?tsx?$/.test(entry.name) ? [path] : []
  })
}
const srcPath = (abs: string) => slash(relative(SRC, abs)).replace(/\.[cm]?tsx?$/, '')

/** Top-level declared names (function, class, interface, type alias, enum, const / let). */
function declaredNames(path: string, text: string): string[] {
  const names: string[] = []
  for (const statement of parse(path, text).statements) {
    if (
      (ts.isFunctionDeclaration(statement) ||
        ts.isClassDeclaration(statement) ||
        ts.isInterfaceDeclaration(statement) ||
        ts.isTypeAliasDeclaration(statement) ||
        ts.isEnumDeclaration(statement)) &&
      statement.name
    )
      names.push(statement.name.text)
    if (ts.isVariableStatement(statement))
      for (const declaration of statement.declarationList.declarations)
        if (ts.isIdentifier(declaration.name)) names.push(declaration.name.text)
  }
  return names
}
/** Exported names (declarations with `export`, `export { … }` lists; `*` for `export *`). */
function exportedNames(path: string, text: string): string[] {
  const names: string[] = []
  for (const statement of parse(path, text).statements) {
    const exported =
      ts.canHaveModifiers(statement) &&
      (ts.getModifiers(statement)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false)
    if (exported) names.push(...declaredNames(path, statement.getFullText()))
    if (ts.isExportDeclaration(statement)) {
      if (statement.exportClause === undefined) names.push('*')
      else if (ts.isNamedExports(statement.exportClause))
        for (const element of statement.exportClause.elements) names.push(element.name.text)
    }
  }
  return names.sort()
}
/** Static and dynamic module specifiers (and `import()` types) as src-relative paths, with their kind. */
function edges(abs: string, text: string): { target: string; typeOnly: boolean }[] {
  const out: { target: string; typeOnly: boolean }[] = []
  const add = (specifier: string, typeOnly: boolean) =>
    out.push({
      target: specifier.startsWith('.')
        ? slash(relative(SRC, resolve(dirname(abs), specifier)))
        : specifier.startsWith('@/')
          ? specifier.slice(2)
          : specifier,
      typeOnly,
    })
  const visit = (node: ts.Node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const typeOnly = ts.isImportDeclaration(node)
        ? node.importClause?.isTypeOnly === true ||
          (node.importClause?.namedBindings !== undefined &&
            ts.isNamedImports(node.importClause.namedBindings) &&
            node.importClause.name === undefined &&
            node.importClause.namedBindings.elements.every((element) => element.isTypeOnly))
        : node.isTypeOnly
      add(node.moduleSpecifier.text, typeOnly)
    }
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments[0] !== undefined &&
      ts.isStringLiteral(node.arguments[0])
    )
      add(node.arguments[0].text, false)
    if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    )
      add(node.argument.literal.text, true)
    ts.forEachChild(node, visit)
  }
  visit(parse(abs, text))
  return out
}

/** What the application files and the port may not take (the required ports: type-only). */
function layeringFindings(rel: string, text: string): string[] {
  return edges(join(SRC, `${rel}.ts`), text)
    .filter(
      ({ target, typeOnly }) =>
        /^modules\/[^/]+\/(?:infrastructure|inbound)(?:\/|$)/.test(target) ||
        (/(?:^|\/)composition(?:\/|\.ts$|$)/.test(target) && !(typeOnly && target === REQUIRED)) ||
        /^db(?:\/|$)/.test(target) ||
        /^(?:drizzle-orm|hono|bun:sqlite)(?:\/|$)/.test(target) ||
        /^(?:node:)?(?:fs|fs\/promises|child_process)$/.test(target) ||
        /^platform\/(?:persistence|http|events\/committed\/runtime|execution|background|configuration)(?:\/|$)/.test(
          target,
        ) ||
        /^platform\/[^/]+\/infrastructure(?:\/|$)/.test(target),
    )
    .map(({ target }) => `${rel} -> ${target}`)
}
/** Infrastructure types the read adapter keeps: named nowhere in application. */
const ADAPTER_TYPES = [
  'TasksListRealtimeTopic',
  'WorkflowNameExpression',
  'TaskMembershipSubquery',
  'WorkflowExecutionQueriesFactory',
  'TaskReadRow',
  'WorkflowReadSource',
  'PersistenceDb',
]
const typeMentions = (rel: string, text: string) =>
  ADAPTER_TYPES.filter((name) => new RegExp(`\\b${name}\\b`).test(code(rel, text)))

/** Statement builders (comments removed). */
const STATEMENT_MARKERS = [
  'tablesOf(',
  'insertOne(',
  '.select(',
  '.update(',
  '.insert(',
  '.delete(',
  '.execute(',
  'sql`',
  'createNodeRunQueries(',
  'createTaskAuthorizationQueries(',
  'databaseContentText(',
  'readArchivedEvents(',
  'DrizzleBranchTraceSnapshotReader',
  'loadTaskFailureCodes(',
]
const statementMarkers = (rel: string, text: string) => {
  const stripped = code(rel, text)
  return STATEMENT_MARKERS.flatMap((marker) =>
    stripped.includes(marker) ? [`${rel}: ${marker}`] : [],
  )
}
/** What in a file decides: an error import or construction, a `throw`. */
function decisions(rel: string, text: string): string[] {
  const findings: string[] = []
  const visit = (node: ts.Node) => {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      /errors\//.test(node.moduleSpecifier.text)
    )
      findings.push(`import ${node.moduleSpecifier.text}`)
    if (ts.isThrowStatement(node)) findings.push('throw')
    if (ts.isNewExpression(node) && /Error$/.test(node.expression.getText()))
      findings.push(`new ${node.expression.getText()}`)
    ts.forEachChild(node, visit)
  }
  visit(parse(rel, text))
  return findings
}
/** Composition: no branch, loop, try, throw, error construction or `require…(` check call. */
function controlFlow(rel: string, text: string): string[] {
  const findings: string[] = []
  const visit = (node: ts.Node) => {
    if (
      ts.isIfStatement(node) ||
      ts.isForStatement(node) ||
      ts.isForOfStatement(node) ||
      ts.isForInStatement(node) ||
      ts.isWhileStatement(node) ||
      ts.isDoStatement(node) ||
      ts.isSwitchStatement(node) ||
      ts.isTryStatement(node) ||
      ts.isThrowStatement(node)
    )
      findings.push(ts.SyntaxKind[node.kind]!)
    if (ts.isNewExpression(node) && /Error$/.test(node.expression.getText()))
      findings.push(`new ${node.expression.getText()}`)
    if (ts.isCallExpression(node) && /^(?:require|select)[A-Z]\w*$/.test(node.expression.getText()))
      findings.push(`${node.expression.getText()}()`)
    ts.forEachChild(node, visit)
  }
  visit(parse(rel, text))
  return findings
}
/** A top-level function's code (comments removed), or the empty string. */
function functionCode(rel: string, text: string, name: string): string {
  const sf = parse(rel, text)
  for (const statement of sf.statements)
    if (ts.isFunctionDeclaration(statement) && statement.name?.text === name)
      return code(`${rel}#${name}`, statement.getText(sf))
  return ''
}
/** `new <X>Error(` sites in a function body (RFC-662 counts construction sites). */
const errorSites = (body: string) => body.match(/\bnew \w*Error\(/g)?.length ?? 0

/** The members of the object literal a top-level function returns (through `Object.freeze`). */
function memberTexts(rel: string, text: string, fn: string): Map<string, string> {
  const sf = parse(rel, text)
  const out = new Map<string, string>()
  const factory = sf.statements.find(
    (s): s is ts.FunctionDeclaration => ts.isFunctionDeclaration(s) && s.name?.text === fn,
  )
  const visit = (node: ts.Node) => {
    if (ts.isObjectLiteralExpression(node)) {
      for (const property of node.properties)
        out.set(
          property.name?.getText(sf) ?? '...',
          flat(property.getText(sf))
            .replace(/,\s*([)}])/g, ' $1')
            .replace(/\(\s+/g, '(')
            .replace(/\s+\)/g, ')'),
        )
      return
    }
    ts.forEachChild(node, visit)
  }
  if (factory?.body !== undefined) ts.forEachChild(factory.body, visit)
  return out
}

/** HEAD 48971783's `doc_versions` statement in the node-run projection (whitespace flattened). */
const HEAD_DOC_VERSIONS =
  'db .select({ reviewNodeRunId: docVersions.reviewNodeRunId, createdAt: docVersions.createdAt, versionIndex: docVersions.versionIndex, decision: docVersions.decision, decidedAt: docVersions.decidedAt, decidedBy: docVersions.decidedBy, itemIndex: docVersions.itemIndex, roundGeneration: docVersions.roundGeneration, reviewIteration: docVersions.reviewIteration, }) .from(docVersions) .where(eq(docVersions.taskId, taskId))'

/** Collaboration's `reviewDocumentVersions`: not async, one `tablesOf` destructure, then HEAD's statement returned. */
function docVersionsMethodFindings(rel: string, text: string): string[] {
  const sf = parse(rel, text)
  const factory = sf.statements.find(
    (s): s is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(s) && s.name?.text === 'createTaskNodeRunClarifyNav',
  )
  const methods: ts.MethodDeclaration[] = []
  const visit = (node: ts.Node) => {
    if (ts.isMethodDeclaration(node) && node.name.getText(sf) === 'reviewDocumentVersions')
      methods.push(node)
    if (
      ts.isPropertyAssignment(node) &&
      node.name.getText(sf) === 'reviewDocumentVersions' &&
      !ts.isMethodDeclaration(node)
    )
      methods.push(node as unknown as ts.MethodDeclaration)
    ts.forEachChild(node, visit)
  }
  if (factory?.body !== undefined) visit(factory.body)
  if (methods.length !== 1) return [`methods: ${methods.length}`]
  const method = methods[0]!
  if (!ts.isMethodDeclaration(method) || method.body === undefined) return ['not a method']
  const findings: string[] = []
  if (ts.getModifiers(method)?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword))
    findings.push('async')
  const statements = method.body.statements.map((s) => flat(s.getText(sf)))
  if (statements.length !== 2) findings.push(`statements: ${statements.length}`)
  if (statements[0] !== 'const { docVersions } = tablesOf(db)')
    findings.push(`first: ${statements[0]}`)
  if (statements[1] !== `return ${HEAD_DOC_VERSIONS}`) findings.push(`return: ${statements[1]}`)
  if (/\bawait\b|\.then\(/.test(flat(method.body.getText(sf)))) findings.push('awaited')
  return findings
}

/** The node-run projection's `Promise.all` elements (in order), as written. */
function projectionReads(text: string): string[] {
  const sf = parse(QUERIES, text)
  const fn = sf.statements.find(
    (s): s is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(s) && s.name?.text === 'taskNodeRunsProjection',
  )
  const out: string[] = []
  const visit = (node: ts.Node) => {
    if (
      out.length === 0 &&
      ts.isCallExpression(node) &&
      node.expression.getText(sf) === 'Promise.all' &&
      node.arguments[0] !== undefined &&
      ts.isArrayLiteralExpression(node.arguments[0])
    )
      for (const element of node.arguments[0].elements) out.push(flat(element.getText(sf)))
    ts.forEachChild(node, visit)
  }
  if (fn?.body !== undefined) visit(fn.body)
  return out
}

describe('RFC-682 ① placement', () => {
  test(
    'the route file is gone and no production file takes it',
    () => {
      expect(existsSync(join(SRC, `${OLD}.ts`))).toBe(false)
      const sources = walk(SRC)
      expect(sources.length).toBeGreaterThanOrEqual(3000)
      const takers = sources.flatMap((abs) =>
        edges(abs, readFileSync(abs, 'utf8'))
          .filter(({ target }) => target === OLD || target === `${OLD}.ts`)
          .map(({ target }) => `${srcPath(abs)} -> ${target}`),
      )
      expect(takers).toEqual([])
      // Negative control: a forged import of the old file is found.
      expect(
        edges(
          join(SRC, `${TE}composition/forged.ts`),
          `import { loadTask } from '../infrastructure/taskRouteOperations'`,
        ).map(({ target }) => target),
      ).toEqual([OLD])
    },
    CORPUS_TIMEOUT,
  )

  test(
    'each placed name is declared once in task-execution, in its file (homonyms pinned)',
    () => {
      const files = walk(join(SRC, TE)).map((abs) => ({ abs, text: readFileSync(abs, 'utf8') }))
      expect(files.length).toBeGreaterThanOrEqual(800)
      const names = Object.values(PLACED).flat()
      const found: Record<string, string[]> = Object.fromEntries(names.map((n) => [n, []]))
      for (const file of files) {
        if (!names.some((name) => file.text.includes(name))) continue
        for (const name of declaredNames(file.abs, file.text))
          if (name in found) found[name]!.push(srcPath(file.abs))
      }
      const expected = Object.fromEntries(
        names.map((name) => [
          name,
          [
            ...Object.entries(PLACED)
              .filter(([, list]) => list.includes(name))
              .map(([file]) => file),
            ...(HOMONYMS[name] ?? []),
          ].sort(),
        ]),
      )
      for (const name of names) found[name]!.sort()
      expect(found).toEqual(expected)
      for (const [rel, list] of Object.entries(PLACED))
        expect([rel, declaredNames(rel, read(rel)).filter((n) => !list.includes(n))]).toEqual([
          rel,
          [],
        ])
      // Negative control: the read adapter declaring the factory again is reported.
      const forged = `${read(ADAPTER)}\nexport function createTaskRouteOperations() {}\n`
      expect(declaredNames(ADAPTER, forged)).toContain('createTaskRouteOperations')
    },
    CORPUS_TIMEOUT,
  )

  test('the read adapter exports HEAD projections and the port factories only; the composition its assemblies', () => {
    expect(exportedNames(ADAPTER, read(ADAPTER))).toEqual([...ADAPTER_EXPORTS].sort())
    expect(exportedNames(ASSEMBLY, read(ASSEMBLY))).toEqual([...PLACED[ASSEMBLY]!].sort())
    // No forwarding module: nothing re-exports another file's names.
    for (const rel of [ADAPTER, ASSEMBLY, FACTORY, QUERIES])
      expect(
        parse(rel, read(rel)).statements.filter(
          (s) => ts.isExportDeclaration(s) && s.moduleSpecifier !== undefined,
        ),
      ).toEqual([])
    // Negative control: a forwarding re-export is found.
    expect(
      exportedNames(
        ADAPTER,
        `${read(ADAPTER)}\nexport { createTaskRouteOperations } from '../application/taskRoutes/taskRouteOperations'\n`,
      ),
    ).toContain('createTaskRouteOperations')
    // The provider runtime composes the route operations (it no longer builds them from infrastructure).
    const provider = code(PROVIDER, read(PROVIDER))
    expect(count(provider, 'composeTaskRouteOperations({')).toBe(1)
    expect(provider).not.toContain('createTaskRouteOperations')
  })
})

describe('RFC-682 ② layering', () => {
  test('the application files and the port take no infrastructure, persistence, HTTP or effect module', () => {
    for (const rel of APPLICATION) {
      expect(layeringFindings(rel, read(rel))).toEqual([])
      expect([rel, typeMentions(rel, read(rel))]).toEqual([rel, []])
    }
    // Negative controls: the multipart parser, an infrastructure type, a value import of the required ports, the
    // archive reader.
    expect(
      layeringFindings(
        QUERIES,
        [
          `import { parseMultipartLaunch } from '@/platform/http/multipartLaunch'`,
          `import type { TaskReadRow } from '../../infrastructure/taskRepositorySql'`,
          `import { x } from '../../composition/required-ports'`,
          `import { readArchivedEvents } from '@/platform/background/eventsArchiveReader'`,
          `import type { PersistenceDb } from '@/platform/persistence/persistenceDb'`,
        ].join('\n'),
      ),
    ).toEqual([
      `${QUERIES} -> platform/http/multipartLaunch`,
      `${QUERIES} -> ${TE}infrastructure/taskRepositorySql`,
      `${QUERIES} -> ${REQUIRED}`,
      `${QUERIES} -> platform/background/eventsArchiveReader`,
      `${QUERIES} -> platform/persistence/persistenceDb`,
    ])
    expect(typeMentions(QUERIES, 'type X = WorkflowNameExpression')).toEqual([
      'WorkflowNameExpression',
    ])
  })
})

describe('RFC-682 ③ statements only in the read adapter', () => {
  test('no statement builder in the application files, the port or the composition', () => {
    expect([...APPLICATION, ASSEMBLY].flatMap((rel) => statementMarkers(rel, read(rel)))).toEqual(
      [],
    )
    expect(
      statementMarkers(QUERIES, `const { tasks } = tablesOf(db); await db.select().from(tasks)`),
    ).toEqual([`${QUERIES}: tablesOf(`, `${QUERIES}: .select(`])
    // The read adapter does hold them (the list, the access row, the outputs, the run owner, the events).
    expect(statementMarkers(ADAPTER, read(ADAPTER)).length).toBeGreaterThanOrEqual(8)
  })

  test('the read adapter decides nothing; its single-statement members hand back the query or call', () => {
    expect(decisions(ADAPTER, read(ADAPTER))).toEqual([])
    expect(
      decisions(ADAPTER, `${read(ADAPTER)}\nfunction x() { throw new NotFoundError('x', 'y') }\n`),
    ).toEqual(['throw', 'new NotFoundError'])
    const members = memberTexts(ADAPTER, read(ADAPTER), 'createTaskRouteReads')
    expect([...members.keys()].sort()).toEqual(
      [
        '...',
        'listSummaries',
        'listItems',
        'findTaskAccessRow',
        'canViewTask',
        'nodeRunHistory',
        'nodeRunOutputRows',
        'branchTraceReader',
        'outputText',
        'findNodeRunOwner',
        'nodeRunEventsPage',
        'nodeRunStdoutTail',
      ].sort(),
    )
    for (const [name, member] of members) {
      expect([name, /\basync\b|\bawait\b|\.then\(|\.catch\(/.test(member)]).toEqual([name, false])
    }
    for (const name of ['findTaskAccessRow', 'findNodeRunOwner', 'nodeRunOutputRows'])
      expect([name, /return db \.select\(/.test(members.get(name)!)]).toEqual([name, true])
    expect(members.get('nodeRunHistory')).toBe(
      'nodeRunHistory: (taskId) => createNodeRunQueries(db).listHistory({ taskId })',
    )
    expect(members.get('outputText')).toBe('outputText: (row) => databaseContentText(db, row)')
    expect(members.get('branchTraceReader')).toBe(
      'branchTraceReader: () => new DrizzleBranchTraceSnapshotReader(db)',
    )
    expect(members.get('...')).toBe('...createTaskDetailReads(dependencies)')
  })
})

describe('RFC-682 ④ the doc_versions crossing', () => {
  test(
    'no task-execution file names `doc_versions`; the ledger has no entry for it',
    () => {
      const units = walk(join(SRC, TE)).map((abs) =>
        sourceUnit(slash(relative(resolve(BACKEND, '..', '..'), abs)), readFileSync(abs, 'utf8')),
      )
      expect(units.length).toBeGreaterThanOrEqual(800)
      const naming = units
        .filter((unit) =>
          referencedPersistenceTables(unit, persistenceSchema.tables).includes('docVersions'),
        )
        .map((unit) => unit.path)
      expect(naming).toEqual([])
      // RFC-683: typed — the cleared ledger's empty JSON array would infer `never[]`.
      const ledger: readonly { readonly table: string }[] = moduleDebt.entries
      expect(ledger.filter((entry) => entry.table === 'docVersions')).toEqual([])
      // Negative control: HEAD's read in a task-execution file names the table again.
      const forged = sourceUnit(
        `packages/backend/src/${QUERIES}.ts`,
        `import { tablesOf } from '@/platform/persistence/sessionTables'\nconst { docVersions } = tablesOf(db)\n${HEAD_DOC_VERSIONS}\n`,
      )
      expect(referencedPersistenceTables(forged, persistenceSchema.tables)).toContain('docVersions')
    },
    CORPUS_TIMEOUT,
  )

  test("collaboration's method is not async and is HEAD's statement; its adapter hands it through", () => {
    expect(docVersionsMethodFindings(CO_READS, read(CO_READS))).toEqual([])
    const asyncForged = read(CO_READS).replace(
      '    reviewDocumentVersions(taskId) {',
      '    async reviewDocumentVersions(taskId) {',
    )
    expect(docVersionsMethodFindings(CO_READS, asyncForged)).toEqual(['async'])
    const columnDropped = read(CO_READS).replace(
      '          reviewIteration: docVersions.reviewIteration,\n        })\n        .from(docVersions)',
      '        })\n        .from(docVersions)',
    )
    expect(docVersionsMethodFindings(CO_READS, columnDropped)).toHaveLength(1)
    const adapter = code(CO_ADAPTER, read(CO_ADAPTER))
    expect(adapter).toContain(
      'reviewDocumentVersions: (taskId) => source.reviewDocumentVersions(taskId)',
    )
    expect(adapter).not.toMatch(
      /reviewDocumentVersions: async|reviewDocumentVersions\(taskId\)\.then/,
    )
    for (const rel of [REQUIRED, CO_PORT])
      expect(code(rel, read(rel))).toMatch(
        /reviewDocumentVersions\(taskId: string\): PromiseLike<readonly \w+\[\]>/,
      )
  })

  test("the node-run projection's reads keep HEAD's element order", () => {
    const reads = projectionReads(read(QUERIES))
    expect(reads).toEqual([
      'dependencies.reads.nodeRunHistory(taskId)',
      'dependencies.clarifyNav.reviewDocumentVersions(taskId)',
      'dependencies.clarifyNav.latestRoundStatusByRun(taskId)',
    ])
    const swapped = read(QUERIES).replace(
      '    dependencies.clarifyNav.reviewDocumentVersions(taskId),\n    dependencies.clarifyNav.latestRoundStatusByRun(taskId),',
      '    dependencies.clarifyNav.latestRoundStatusByRun(taskId),\n    dependencies.clarifyNav.reviewDocumentVersions(taskId),',
    )
    expect(projectionReads(swapped)).not.toEqual(reads)
  })
})

describe('RFC-682 ⑤ composition assembles only', () => {
  test('the composition file has no branch, loop, try, throw, error or check call', () => {
    expect(controlFlow(ASSEMBLY, read(ASSEMBLY))).toEqual([])
    expect(
      controlFlow(
        ASSEMBLY,
        `${read(ASSEMBLY)}\nexport function f(x?: object) { if (x === undefined) throw new Error('x'); requireNodeRunPromptOperations(x) }\n`,
      ),
    ).toEqual(['IfStatement', 'ThrowStatement', 'new Error', 'requireNodeRunPromptOperations()'])
    const assembly = code(ASSEMBLY, read(ASSEMBLY))
    for (const binding of [
      // The read adapter's fields one by one (HEAD gave the event page and the stdout tail no archive directory).
      'reads: createTaskRouteReads({ db: dependencies.db, archivedEvents: dependencies.archivedEvents, ' +
        'createWorkflowExecutionQueries: dependencies.createWorkflowExecutionQueries, workflowName: ' +
        'dependencies.workflowName, memberTaskIds: dependencies.memberTaskIds, owners: dependencies.owners',
      'commands: composeTaskRouteCommandStore(dependencies)',
      'repairStore: createTaskRepairStore(dependencies.db)',
      'parseMultipart: parseMultipartLaunch',
      'appHome: dependencies.appHome ?? Paths.root',
      'workflowIdentity: (workflowId) => builtinCandidateWorkflow(detail, workflowId)',
    ])
      expect([binding, assembly.includes(binding)]).toEqual([binding, true])
    expect(assembly.includes('logsDir')).toBe(false)
  })
})

describe('RFC-682 ⑥ error sites, gate order, single-flight', () => {
  /** HEAD 48971783's read-side construction sites, per function (14; RFC-662 counts them per code). */
  const ERRORS: Readonly<Record<string, readonly [string, number]>> = {
    taskAccessRow: [QUERIES, 1],
    assertTaskVisibleProjection: [QUERIES, 1],
    launchMultipartTask: [QUERIES, 4],
    taskNodeRunsProjection: [QUERIES, 1],
    assertNodeRunOwner: [QUERIES, 1],
    taskDiffProjection: [QUERIES, 5],
    createTaskRouteOperations: [FACTORY, 1],
  }
  test('the 14 read-side error construction sites stay per function; no other file of the move builds one', () => {
    const observed = Object.fromEntries(
      Object.entries(ERRORS).map(([name, [rel]]) => [
        name,
        errorSites(functionCode(rel, read(rel), name)),
      ]),
    )
    expect(observed).toEqual(Object.fromEntries(Object.entries(ERRORS).map(([n, [, c]]) => [n, c])))
    expect(errorSites(code(QUERIES, read(QUERIES)))).toBe(13)
    expect(errorSites(code(FACTORY, read(FACTORY)))).toBe(1)
    for (const rel of [ADAPTER, ASSEMBLY, PORT])
      expect([rel, errorSites(code(rel, read(rel)))]).toEqual([rel, 0])
    const diff = functionCode(QUERIES, read(QUERIES), 'taskDiffProjection')
    expect(errorSites(`${diff} throw new ConflictError('x', 'y')`)).toBe(6)
  })

  test('the gates read before they decide; the diff reports 409 before 410; the multipart checks keep their order', () => {
    const visible = functionCode(QUERIES, read(QUERIES), 'assertTaskVisibleProjection')
    const order = (body: string, anchors: readonly string[]) =>
      anchors.map((anchor) => body.indexOf(anchor))
    const ascending = (positions: number[]) =>
      positions.every((p, i) => p >= 0 && (i === 0 || p > positions[i - 1]!))
    expect(
      ascending(
        order(visible, [
          "actor.permissions.has('tasks:read:all')",
          'await taskAccessRow(reads, taskId)',
          'await membership.canViewTask(actor, task)',
          "new NotFoundError('task-not-found'",
        ]),
      ),
    ).toBe(true)
    const diff = functionCode(QUERIES, read(QUERIES), 'taskDiffProjection')
    const diffAnchors = [
      'await dependencies.reads.loadTask(taskId)',
      "'task-no-base-commit'",
      'await workspaceReads.isGitWorkTree(task.worktreePath)',
      "'task-worktree-missing'",
    ]
    expect(ascending(order(diff, diffAnchors))).toBe(true)
    const multipart = functionCode(QUERIES, read(QUERIES), 'launchMultipartTask')
    const multipartAnchors = [
      'await dependencies.parseMultipart(request)',
      "'assignments-removed'",
      'rejectRetiredStartTaskKeys(payload)',
      'StartTaskSchema.safeParse(payload)',
      'await dependencies.reads.canViewTask(',
      'dependencies.launches.launch(',
    ]
    expect(ascending(order(multipart, multipartAnchors))).toBe(true)
    // The run owner gate (404) comes before the event page and the stdout tail are read.
    for (const [name, read_] of [
      ['nodeRunEventsProjection', 'await dependencies.reads.nodeRunEventsPage('],
      ['nodeRunStdoutProjection', 'await dependencies.reads.nodeRunStdoutTail('],
    ] as const) {
      const body = functionCode(QUERIES, read(QUERIES), name)
      expect([
        name,
        ascending(
          order(body, ['await assertNodeRunOwner(dependencies.reads, taskId, nodeRunId)', read_]),
        ),
      ]).toEqual([name, true])
    }
    // Negative control: the 410 moved before the 409.
    const swapped = diff.replace(
      'if (task.baseCommit === null) {',
      'if (!(await workspaceReads.isGitWorkTree(task.worktreePath))) {} if (task.baseCommit === null) {',
    )
    expect(ascending(order(swapped, diffAnchors))).toBe(false)
  })

  test('the single-flight merge stays in the read adapter, keyed by the canonical filters, per handle', () => {
    const adapter = code(ADAPTER, read(ADAPTER))
    expect(
      count(
        adapter,
        'const taskListFlights = new WeakMap<object, InFlightCoalescer<string, readonly TaskSummary[]>>()',
      ),
    ).toBe(1)
    expect(adapter).toContain(
      'return await taskListFlight(db)(taskListFlightKey(filters), async () => (await listSummaries(db, workflowName, memberTaskIds, filters)).map((row) => row.summary))',
    )
    expect(adapter).toContain('for (const key of Object.keys(record).sort())')
    const members = memberTexts(ADAPTER, read(ADAPTER), 'createTaskRouteReads')
    expect(members.get('listSummaries')).toBe(
      'listSummaries: (filters) => taskListSummariesProjection(db, dependencies.workflowName, dependencies.memberTaskIds, filters)',
    )
    const factory = code(FACTORY, read(FACTORY))
    expect(factory).toContain('list: (filters) => dependencies.reads.listSummaries(filters)')
    expect(factory).not.toContain('taskListFlight')
  })
})

// Behaviour (both engines).

const TASK = 'rfc682-task'
async function seed(db: PersistenceDb) {
  await taskFixture(db, {
    id: TASK,
    name: TASK,
    workflowId: 'rfc682-wf',
    workflowSnapshot: JSON.stringify({ $schema_version: 2, inputs: [], nodes: [], edges: [] }),
    repoPath: '/tmp/rfc682',
    worktreePath: '/tmp/rfc682',
    baseBranch: 'main',
    branch: `agent-workflow/${TASK}`,
    status: 'running',
    inputs: '{}',
    executionLineageId: TASK,
    startedAt: 1_000,
  } as never)
  const run = async (id: string, nodeId: string, status: string, startedAt: number) =>
    await nodeRunFixture(db, {
      id,
      taskId: TASK,
      nodeId,
      iteration: 0,
      retryIndex: 0,
      status,
      startedAt,
      finishedAt: null,
    } as never)
  await run('rv-awaiting', 'r1', 'awaiting_review', 1_100)
  await run('rv-decided', 'r2', 'done', 1_200)
  await run('rv-system', 'r3', 'done', 1_300)
  await run('rv-multi', 'r4', 'awaiting_review', 1_400)
  await run('rv-none', 'r5', 'awaiting_review', 1_500)
  const { docVersions } = tablesOf(db)
  const doc = async (id: string, reviewNodeRunId: string, spec: Record<string, unknown>) =>
    await insertOne(db, docVersions, {
      id,
      taskId: TASK,
      reviewNodeId: 'r',
      reviewNodeRunId,
      sourceNodeId: 'a',
      sourcePortName: 'doc',
      versionIndex: 1,
      reviewIteration: 0,
      ...contentRowColumns(legacyContentRef('review-body-path', 'local-file', `r/${id}.md`)),
      decision: 'pending',
      decidedBy: null,
      itemIndex: null,
      roundGeneration: null,
      createdAt: 2_000,
      decidedAt: null,
      ...spec,
    } as never)
  await doc('d1', 'rv-awaiting', { versionIndex: 1, decision: 'superseded', createdAt: 2_010 })
  await doc('d2', 'rv-awaiting', { versionIndex: 2, createdAt: 2_020 })
  await doc('d3', 'rv-decided', {
    decision: 'approved',
    decidedBy: 'someone',
    decidedAt: 2_500,
    createdAt: 2_030,
    reviewIteration: 1,
  })
  await doc('d4', 'rv-system', {
    decision: 'rejected',
    decidedBy: SYSTEM_DECIDER,
    decidedAt: 2_510,
    createdAt: 2_040,
  })
  await doc('d5', 'rv-multi', {
    versionIndex: 1,
    itemIndex: 0,
    roundGeneration: 1,
    createdAt: 2_050,
  })
  await doc('d6', 'rv-multi', {
    versionIndex: 2,
    itemIndex: 1,
    roundGeneration: 1,
    decision: 'iterated',
    decidedBy: 'someone',
    decidedAt: 2_520,
    createdAt: 2_060,
  })
}
/** HEAD 48971783's statement, inlined (the oracle). */
function headDocVersions(db: PersistenceDb, taskId: string) {
  const { docVersions } = tablesOf(db)
  return db
    .select({
      reviewNodeRunId: docVersions.reviewNodeRunId,
      createdAt: docVersions.createdAt,
      versionIndex: docVersions.versionIndex,
      decision: docVersions.decision,
      decidedAt: docVersions.decidedAt,
      decidedBy: docVersions.decidedBy,
      itemIndex: docVersions.itemIndex,
      roundGeneration: docVersions.roundGeneration,
      reviewIteration: docVersions.reviewIteration,
    })
    .from(docVersions)
    .where(eq(docVersions.taskId, taskId))
}
const sortedRows = (rows: readonly unknown[]) => rows.map((row) => JSON.stringify(row)).sort()

describeEachProvider('RFC-682 behaviour: the moved doc_versions read', (harness) => {
  test('the moved statement is the inlined HEAD statement: SQL, bound values and rows', async () => {
    const db = harness.db
    await seed(db)
    const nav = createTaskNodeRunClarifyNav(db, o2Ports(db).taskExecutionParticipants)
    const moved = harness.recordStatements()
    const movedRows = await nav.reviewDocumentVersions(TASK)
    moved.stop()
    const head = harness.recordStatements()
    const headRows = await headDocVersions(db, TASK)
    head.stop()
    expect(moved.dispatched.map((s) => [s.sql, s.values])).toEqual(
      head.dispatched.map((s) => [s.sql, s.values]),
    )
    expect(moved.dispatched).toHaveLength(1)
    expect(sortedRows(movedRows)).toEqual(sortedRows(headRows))
    expect(headRows).toHaveLength(6)
  })

  test("the node-run projection's review fields equal the oracle over HEAD's rows; the versions follow the clarify read", async () => {
    const db = harness.db
    await seed(db)
    const headRows = await headDocVersions(db, TASK)
    const recording = harness.recordStatements()
    const projection = await taskNodeRunsProjection(
      {
        reads: taskRouteReadsFor(db),
        nodeRunPrompts: { read: async () => null, store: async () => ({}) as never },
        memorySnapshots: composeTaskMemorySnapshotPort(),
        clarifyNav: o2Ports(db).collaborationReads.clarifyNav,
      },
      TASK,
    )
    recording.stop()
    const oracle = (runId: string, status: string, startedAt: number) => {
      const versions = headRows.filter((row) => row.reviewNodeRunId === runId)
      const timing = deriveReviewRoundTiming({ startedAt }, versions)
      const current = selectCurrentReviewRound(versions)
      const navKind: 'awaiting' | 'decided' | null =
        current === null
          ? null
          : status === 'awaiting_review' && current.representative.decision === 'pending'
            ? 'awaiting'
            : isHumanReviewConclusion(current.representative)
              ? 'decided'
              : null
      return {
        reviewRoundStartedAt: timing?.roundStartedAt ?? null,
        reviewDecidedAt: timing?.decidedAt ?? null,
        reviewNavKind: navKind,
        clarifyNavKind: clarifyNavKindForRoundStatus(undefined),
      }
    }
    for (const run of projection.runs)
      expect([
        run.id,
        {
          reviewRoundStartedAt: run.reviewRoundStartedAt,
          reviewDecidedAt: run.reviewDecidedAt,
          reviewNavKind: run.reviewNavKind,
          clarifyNavKind: run.clarifyNavKind,
        },
      ]).toEqual([run.id, oracle(run.id, run.status, run.startedAt!)])
    expect(projection.runs.map((run) => String(run.reviewNavKind)).sort()).toEqual([
      'awaiting',
      'awaiting',
      'decided',
      'null',
      'null',
    ])
    // HEAD's start order: the clarify rounds' statement is dispatched first, the review documents' right after it.
    const sqls = recording.dispatched.map((s) => s.sql)
    const clarify = sqls.findIndex((sql) => /from "(?:\w+"\.")?clarify_rounds" where/.test(sql))
    const versions = sqls.findIndex((sql) => /from "(?:\w+"\.")?doc_versions"/.test(sql))
    expect(clarify).toBeGreaterThan(-1)
    expect(versions).toBe(clarify + 1)
  })
})
