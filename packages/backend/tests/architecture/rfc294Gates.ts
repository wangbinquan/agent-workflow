// RFC-376: pure structural gates. Callers choose a working-tree or committed corpus.
import { posix } from 'node:path'
import ts from 'typescript'
import { importEdges, moduleLocation, sourceUnit, type ImportEdge, type SourceUnit } from './census'
import { MODULE_LAYERS, OFFERED_CONTEXT_PAIRS, type ModuleLayer } from './rfc294Target'

function gateModuleLocation(path: string): { context: string; rest: string } | null {
  const resolved = moduleLocation(path)
  if (resolved !== null) return resolved
  const root = /^packages\/backend\/src\/modules\/([a-z0-9-]+)(?:\.[cm]?[jt]sx?)?$/.exec(path)
  return root === null ? null : { context: root[1]!, rest: '' }
}

export const BACKEND_PREFIX = 'packages/backend/src/'
export const ARCHITECTURE_FILES = [
  'commons-manifest.json',
  'guard-manifest.json',
  'counts.json',
  'e2e-capability-ledger.json',
  'e2e-endpoint-coverage.json',
  'e2e-route-coverage.json',
  'module-singleton-exceptions.json',
  'repository-publication-call-sites.json',
] as const
export const BINARY_ENTRIES = [
  'main.ts',
  'platform/persistence/sqlite/backupVacuumWorker.ts',
  'bootstrap/maintenanceWorker.ts',
  'bootstrap/maintenanceWorkerEntry.ts',
  'platform/persistence/sqliteLogicalSourceWorker.ts',
  'platform/execution/local/managedProcessLauncherEntry.ts',
  'platform/execution/local/gitCredentialHelper.ts',
  // RFC-633 D6: the SQLite statistics read Worker.
  'bootstrap/statisticsReadWorker.ts',
].map((path) => BACKEND_PREFIX + path)
/**
 * RFC-733: files another process loads by path, so no import edge leads to them. The runner copies the OpenCode inventory
 * plugin into the run directory (`drivers/opencode/plugin/index.ts`: from the source tree, or from the binary's embedded
 * `PLUGIN_FILES`) and OpenCode imports the copy.
 */
export const PROCESS_LOADED_ASSETS = [
  'modules/runtime-management/infrastructure/drivers/opencode/plugin/aw-inventory-dump.mjs',
].map((path) => BACKEND_PREFIX + path)

/** RFC-735: files a person starts through a script of packages/backend/package.json; rfc376-structural-guards compares both. */
export const COMMAND_ENTRIES = [
  'platform/persistence/migration/legacy/scripts/rfc349-schema-contract.ts',
  'platform/persistence/migration/legacy/scripts/rfc349-postgresql-schema.ts',
].map((path) => BACKEND_PREFIX + path)

export interface ResolvedEdge extends ImportEdge {
  readonly target: string
  readonly workerUrl?: boolean
}
export interface GateCorpus {
  readonly units: readonly SourceUnit[]
  readonly backend: readonly SourceUnit[]
  readonly byPath: ReadonlyMap<string, SourceUnit>
  readonly edges: readonly ResolvedEdge[]
  readonly imports: ReadonlyMap<string, readonly ResolvedEdge[]>
}
export function unique(values: Iterable<string>): string[] {
  return [...new Set(values)].sort()
}
export function walk(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node)
  ts.forEachChild(node, (child) => walk(child, visit))
}
export function unwrap(node: ts.Expression): ts.Expression {
  while (
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isParenthesizedExpression(node)
  )
    node = node.expression
  return node
}
export function literal(node: ts.Node | undefined): string | null {
  if (node === undefined) return null
  if (ts.isStringLiteralLike(node)) return node.text
  if (ts.isLiteralTypeNode(node)) return literal(node.literal)
  return null
}
export function memberName(node: ts.Node): string | null {
  if (ts.isIdentifier(node)) return node.text
  if (ts.isPropertyAccessExpression(node)) return node.name.text
  if (ts.isElementAccessExpression(node)) return literal(node.argumentExpression)
  return null
}
export function calleeName(node: ts.Node): string {
  if (ts.isIdentifier(node)) return node.text
  if (ts.isPropertyAccessExpression(node)) return `${calleeName(node.expression)}.${node.name.text}`
  if (ts.isElementAccessExpression(node))
    return `${calleeName(node.expression)}.${literal(node.argumentExpression) ?? '?'}`
  return '$expression'
}
export function enclosingSymbol(node: ts.Node): string {
  let cursor: ts.Node | undefined = node.parent
  const names: string[] = []
  while (cursor !== undefined && !ts.isSourceFile(cursor)) {
    if (
      (ts.isFunctionDeclaration(cursor) ||
        ts.isMethodDeclaration(cursor) ||
        ts.isClassDeclaration(cursor) ||
        ts.isInterfaceDeclaration(cursor) ||
        ts.isTypeAliasDeclaration(cursor) ||
        ts.isVariableDeclaration(cursor) ||
        ts.isPropertyAssignment(cursor)) &&
      cursor.name !== undefined
    )
      names.unshift(cursor.name.getText())
    cursor = cursor.parent
  }
  return names.join('.') || '$file'
}
export function siteRecorder(file: string): (node: ts.Node, kind: string) => string {
  const ordinals = new Map<string, number>()
  return (node, kind) => {
    const key = `${file}#${enclosingSymbol(node)}#${kind}`
    const ordinal = (ordinals.get(key) ?? 0) + 1
    ordinals.set(key, ordinal)
    return `${key}#${ordinal}`
  }
}

/** Unresolved first-party paths still participate in boundary gates. */
export function resolveImport(
  from: string,
  specifier: string,
  files: ReadonlySet<string>,
  exports: Readonly<Record<string, string>> = {},
): string {
  let candidate: string
  if (specifier.startsWith('@/')) {
    // The importer's own package, for its tests and scripts as well.
    const home = from.includes('/src/') ? from.split('/src/')[0] : from.split('/', 2).join('/')
    candidate = `${home}/src/${specifier.slice(2)}`
  } else if (specifier.startsWith('.'))
    candidate = posix.normalize(posix.join(posix.dirname(from), specifier))
  else if (specifier === '@agent-workflow/shared') candidate = 'packages/shared/src/index'
  else if (specifier.startsWith('@agent-workflow/shared/'))
    candidate = 'packages/shared/src/' + specifier.slice('@agent-workflow/shared/'.length)
  else if (
    specifier === '@agent-workflow/system-mocks' ||
    specifier.startsWith('@agent-workflow/system-mocks/')
  ) {
    const key =
      specifier === '@agent-workflow/system-mocks'
        ? '.'
        : './' + specifier.slice('@agent-workflow/system-mocks/'.length)
    const target = exports[key]
    if (target === undefined) return specifier
    candidate = posix.normalize('packages/system-mocks/' + target)
  } else return specifier
  const stem = candidate.replace(/\.[cm]?jsx?$/, '')
  const attempts = [
    candidate,
    `${candidate}.ts`,
    `${candidate}.tsx`,
    `${candidate}/index.ts`,
    `${stem}.ts`,
    `${stem}.tsx`,
    `${candidate}.mjs`,
  ]
  return attempts.find((path) => files.has(path)) ?? candidate
}
export function createGateCorpus(
  units: readonly SourceUnit[],
  exports: Readonly<Record<string, string>> = {},
): GateCorpus {
  const byPath = new Map(units.map((unit) => [unit.path, unit]))
  const files = new Set(byPath.keys())
  const edges: ResolvedEdge[] = []
  const imports = new Map<string, ResolvedEdge[]>()
  for (const unit of units) {
    const parsed: Array<ImportEdge & { workerUrl?: boolean }> = importEdges(unit)
    // TypeScript import-equals is another require form; census's original parser predates it.
    walk(unit.source, (node) => {
      if (
        ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        node.arguments.length > 1
      ) {
        const specifier = literal(node.arguments[0])
        if (specifier !== null)
          parsed.push({ from: unit, specifier, kind: 'value', syntax: 'dynamic-import' })
      }
      // Empty binding clauses still load a module. RFC-375 includes these edges,
      // even though census's per-binding inventory has no symbol to record.
      if (
        ts.isImportDeclaration(node) &&
        node.importClause?.name === undefined &&
        node.importClause?.namedBindings !== undefined &&
        ts.isNamedImports(node.importClause.namedBindings) &&
        node.importClause.namedBindings.elements.length === 0
      ) {
        const specifier = literal(node.moduleSpecifier)
        if (specifier !== null)
          parsed.push({
            from: unit,
            specifier,
            kind: node.importClause.isTypeOnly ? 'type' : 'value',
            syntax: 'static-import',
          })
      }
      if (
        ts.isExportDeclaration(node) &&
        node.exportClause !== undefined &&
        ts.isNamedExports(node.exportClause) &&
        node.exportClause.elements.length === 0
      ) {
        const specifier = literal(node.moduleSpecifier)
        if (specifier !== null)
          parsed.push({
            from: unit,
            specifier,
            kind: node.isTypeOnly ? 'type' : 'value',
            syntax: 'export',
          })
      }
      if (
        ts.isImportEqualsDeclaration(node) &&
        ts.isExternalModuleReference(node.moduleReference)
      ) {
        const specifier = literal(node.moduleReference.expression)
        if (specifier !== null)
          parsed.push({
            from: unit,
            specifier,
            kind: node.isTypeOnly ? 'type' : 'value',
            syntax: 'require',
          })
      }
      if (
        ts.isNewExpression(node) &&
        calleeName(node.expression) === 'URL' &&
        ts.isNewExpression(node.parent) &&
        ['Worker', 'globalThis.Worker'].includes(calleeName(node.parent.expression)) &&
        node.arguments?.[1]?.getText(unit.source) === 'import.meta.url'
      ) {
        const specifier = literal(node.arguments[0])
        if (specifier !== null)
          parsed.push({
            from: unit,
            specifier,
            kind: 'value',
            syntax: 'dynamic-import',
            workerUrl: true,
          })
      }
    })
    const resolved = parsed.map((edge) => ({
      ...edge,
      target: resolveImport(unit.path, edge.specifier, files, exports),
    }))
    imports.set(unit.path, resolved)
    edges.push(...resolved)
  }
  return {
    units,
    backend: units.filter((unit) => unit.path.startsWith(BACKEND_PREFIX)),
    byPath,
    edges,
    imports,
  }
}
export function stronglyConnected(pairs: readonly (readonly [string, string])[]): string[][] {
  const graph = new Map<string, Set<string>>()
  for (const [from, to] of pairs) {
    if (!graph.has(from)) graph.set(from, new Set())
    if (!graph.has(to)) graph.set(to, new Set())
    graph.get(from)!.add(to)
  }
  let next = 0
  const indices = new Map<string, number>(),
    lows = new Map<string, number>()
  const stack: string[] = [],
    active = new Set<string>(),
    result: string[][] = []
  const visit = (node: string): void => {
    indices.set(node, next)
    lows.set(node, next++)
    stack.push(node)
    active.add(node)
    for (const target of graph.get(node) ?? []) {
      if (!indices.has(target)) {
        visit(target)
        lows.set(node, Math.min(lows.get(node)!, lows.get(target)!))
      } else if (active.has(target)) lows.set(node, Math.min(lows.get(node)!, indices.get(target)!))
    }
    if (lows.get(node) !== indices.get(node)) return
    const component: string[] = []
    let member: string
    do {
      member = stack.pop()!
      active.delete(member)
      component.push(member)
    } while (member !== node)
    if (component.length > 1 || graph.get(node)?.has(node)) result.push(component.sort())
  }
  for (const node of [...graph.keys()].sort()) if (!indices.has(node)) visit(node)
  return result.sort((a, b) => a.join('|').localeCompare(b.join('|')))
}
export function contextValuePairs(corpus: GateCorpus): string[] {
  return unique(
    corpus.edges.flatMap((edge) => {
      const from = gateModuleLocation(edge.from.path),
        to = gateModuleLocation(edge.target)
      return edge.kind === 'value' &&
        edge.workerUrl !== true &&
        from !== null &&
        to !== null &&
        from.context !== to.context
        ? [`${from.context}->${to.context}`]
        : []
    }),
  )
}
export function contextValueSccs(corpus: GateCorpus): string[] {
  return stronglyConnected(
    contextValuePairs(corpus).map((pair) => pair.split('->') as [string, string]),
  ).map((members) => members.join('|'))
}
export function contextPairsOffDag(corpus: GateCorpus): string[] {
  return contextValuePairs(corpus).filter((pair) => !OFFERED_CONTEXT_PAIRS.has(pair))
}
const EXACT_PUBLIC = /^public\/(?:commands|queries|events|participants|operations|types)$/
const REQUIRED_PORTS = /^composition\/required-ports$/
export function crossContextInternalPairs(corpus: GateCorpus): string[] {
  return unique(
    corpus.edges.flatMap((edge) => {
      const from = gateModuleLocation(edge.from.path),
        to = gateModuleLocation(edge.target)
      if (from === null || to === null || from.context === to.context || EXACT_PUBLIC.test(to.rest))
        return []
      if (
        /^application\/adapters\/.*-adapter$/.test(from.rest) &&
        edge.kind === 'type' &&
        REQUIRED_PORTS.test(to.rest)
      )
        return []
      return [`${edge.from.path} -> ${edge.target}`]
    }),
  )
}
// RFC-678: the last exact required-SPI binding (`workgroup-task-room-provider`: resource-catalog's room infrastructure
// importing task-execution's public room participant types) retired with the room, which moved into task-execution. A
// public import across contexts is now offered consumption on the DAG or an off-DAG edge; there is no third class
// (consumer-owned SPI types reach a provider adapter through `composition/required-ports`, `crossContextInternalPairs`).

/** identity-access 的 type-only authority/context 边：所有含 command/query 的 context 都允许。 */
function isAuthorityTypeOnly(toContext: string, entry: string, edgeKind: string): boolean {
  return (
    toContext === 'identity-access' &&
    edgeKind === 'type' &&
    (entry === 'types' || entry === 'participants')
  )
}

export function offDagOfferedPairs(corpus: GateCorpus): string[] {
  const out: string[] = []
  for (const unit of corpus.backend) {
    const from = gateModuleLocation(unit.path)
    if (from === null) continue
    for (const edge of corpus.imports.get(unit.path) ?? []) {
      const to = gateModuleLocation(edge.target)
      if (to === null || to.context === from.context || !EXACT_PUBLIC.test(to.rest)) continue
      if (isAuthorityTypeOnly(to.context, to.rest.slice('public/'.length), edge.kind)) continue
      if (OFFERED_CONTEXT_PAIRS.has(`${from.context}->${to.context}`)) continue
      out.push(`${unit.path} -> ${to.context}`)
    }
  }
  return unique(out)
}
export function platformModulePairs(corpus: GateCorpus): string[] {
  return unique(
    corpus.edges
      .filter(
        (edge) =>
          edge.from.path.startsWith(BACKEND_PREFIX + 'platform/') &&
          gateModuleLocation(edge.target) !== null,
      )
      .map((edge) => `${edge.from.path} -> ${edge.target}`),
  )
}
const EFFECT_IMPORT =
  /^(?:(?:node:)?(?:fs(?:\/promises)?|child_process|net|http|https|http2|dgram|tls|dns(?:\/promises)?|worker_threads|cluster|sqlite)|bun(?::(?:sqlite|ffi))?|drizzle-orm\/bun-(?:sql|sqlite))$/
/** The clients every program has without an import. */
const GLOBAL_CLIENTS = new Set(['fetch', 'WebSocket', 'EventSource'])
const FS_PROCESS = /^(?:node:)?(?:fs(?:\/promises)?|child_process)$/
/**
 * RFC-733: the SQLite client, its transaction entry points and the native SQLite mechanisms beside them. Until then the
 * client was `src/db/`; every rule that named that folder names this one.
 */
export const SQLITE_CLIENT_ROOT = BACKEND_PREFIX + 'platform/persistence/sqlite/'
const DB_IMPORT = /^(?:drizzle-orm(?:\/|$)|bun:sqlite$)/
const databaseImport = (target: string): boolean =>
  DB_IMPORT.test(target) || target.startsWith(SQLITE_CLIENT_ROOT)
/** RFC-661 (RFC-294 S19): `tablesOf` is the table access entry since `src/db/schema` was deleted; a composition file must not
 * take it by value. Composition still re-exports table definitions (`composition/schema`), so only this entry is added. */
const SESSION_TABLES = /^packages\/backend\/src\/platform\/persistence\/sessionTables(?:\.ts)?$/
/**
 * RFC-661 (RFC-294 S19; review-2026-12-06 F32): the persistence surface — the files through which code obtains table
 * objects or their row types, after `src/db/schema` was deleted (RFC-395 II-b, 2026-10-26):
 *   · `platform/persistence/sessionTables` (`tablesOf`, `liveSchemaOf`, the `PersistenceTables` type) and
 *     `platform/persistence/schema/tables` (`PersistenceTables`, `NativeTableSets`, `RuntimeSchemaBinding`);
 *   · the table materializers `platform/persistence/schema/{drizzle,nativeTables}` and `bootstrap/persistenceSchema` (every
 *     table object by name);
 *   · the table definition files `<context>/infrastructure/persistence/<name>Schema` and their `<context>/composition/schema`
 *     exits, modules and platform mechanisms alike.
 * `persistenceTableExports` finds every file that exports or re-exports a table object; the gate test proves each one is
 * matched here. Persistence mechanisms (migration / epoch vocabulary, providers, dialect,
 * the SQLite client, `schema/canonical`, the `PersistenceDb` / `PersistenceTx` handle types) are not the surface.
 */
export const PERSISTENCE_SURFACE =
  /^packages\/backend\/src\/(?:platform\/persistence\/(?:sessionTables|schema\/(?:tables|drizzle|nativeTables))|bootstrap\/persistenceSchema|(?:modules|platform)\/[a-z0-9-]+\/(?:infrastructure\/persistence\/[A-Za-z]*[Ss]chema|composition\/schema))(?:\.ts)?$/
const TABLE_FACTORY = /^(?:materializeDrizzle|materializeTableSets)$/
function exported(statement: ts.VariableStatement): boolean {
  return (ts.getModifiers(statement) ?? []).some(
    (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
  )
}
/** RFC-661: backend files exporting table objects, with the exported table names. */
export function persistenceTableExports(
  corpus: GateCorpus,
): ReadonlyMap<string, ReadonlySet<string>> {
  const names = new Map<string, Set<string>>()
  const add = (path: string, name: string): boolean => {
    const set = names.get(path) ?? new Set<string>()
    names.set(path, set)
    if (set.has(name)) return false
    set.add(name)
    return true
  }
  for (const unit of corpus.backend)
    for (const statement of unit.source.statements) {
      if (!ts.isVariableStatement(statement) || !exported(statement)) continue
      for (const declaration of statement.declarationList.declarations) {
        let table = false
        if (declaration.initializer !== undefined)
          walk(declaration.initializer, (node) => {
            if (
              (ts.isCallExpression(node) && TABLE_FACTORY.test(calleeName(node.expression))) ||
              (ts.isIdentifier(node) && node.text === 'nativeTableSets')
            )
              table = true
          })
        if (!table) continue
        if (ts.isIdentifier(declaration.name)) add(unit.path, declaration.name.text)
        else if (ts.isObjectBindingPattern(declaration.name))
          for (const element of declaration.name.elements)
            if (ts.isIdentifier(element.name)) add(unit.path, element.name.text)
      }
    }
  // Re-exports by name (`export { a as b } from`, `export * from`) until nothing changes.
  const files = new Set(corpus.byPath.keys())
  let changed = true
  while (changed) {
    changed = false
    for (const unit of corpus.backend)
      for (const statement of unit.source.statements) {
        if (!ts.isExportDeclaration(statement) || statement.isTypeOnly) continue
        const specifier = literal(statement.moduleSpecifier)
        if (specifier === null) continue
        const from = names.get(resolveImport(unit.path, specifier, files))
        if (from === undefined || from.size === 0) continue
        if (statement.exportClause === undefined) {
          for (const name of from) changed = add(unit.path, name) || changed
        } else if (ts.isNamedExports(statement.exportClause))
          for (const element of statement.exportClause.elements)
            if (!element.isTypeOnly && from.has((element.propertyName ?? element.name).text))
              changed = add(unit.path, element.name.text) || changed
      }
  }
  return new Map(
    [...names].filter(([, set]) => set.size > 0).sort(([a], [b]) => a.localeCompare(b)),
  )
}
/**
 * RFC-661: sources of the report's `route-to-db` (module inbound adapters, which replaced `routes/`) and
 * `transport-to-db` (`platform/{mcp,websocket,http}` and the two files of the HTTP application, `server.ts` until RFC-734).
 */
export const INBOUND_PERSISTENCE_SOURCE = /^packages\/backend\/src\/modules\/[a-z0-9-]+\/inbound\//
export const TRANSPORT_PERSISTENCE_SOURCE =
  /^packages\/backend\/src\/(?:platform\/(?:mcp|websocket|http)\/|bootstrap\/http(?:Application|Routes)\.ts$)/
/** RFC-661: value edges into the SQLite client's folder and any edge into the persistence surface, as file pairs. */
export function persistencePairs(corpus: GateCorpus, source: RegExp): string[] {
  return unique(
    corpus.edges
      .filter(
        (edge) =>
          source.test(edge.from.path) &&
          ((edge.kind === 'value' && edge.target.startsWith(SQLITE_CLIENT_ROOT)) ||
            PERSISTENCE_SURFACE.test(edge.target)),
      )
      .map((edge) => `${edge.from.path} -> ${edge.target}`),
  )
}
function shadowsGlobal(node: ts.Node, name: string): boolean {
  // Inspect lexical scopes, not similarly named declarations elsewhere in the file.
  let scope: ts.Node | undefined = node.parent
  while (scope !== undefined) {
    if (ts.isFunctionLike(scope) && scope.parameters.some((p) => p.name.getText() === name))
      return true
    if (ts.isBlock(scope) || ts.isSourceFile(scope)) {
      for (const statement of scope.statements) {
        if (
          ts.isVariableStatement(statement) &&
          statement.declarationList.declarations.some((d) => d.name.getText() === name)
        )
          return true
        if (
          (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) &&
          statement.name?.text === name
        )
          return true
        if (ts.isImportDeclaration(statement) && statement.importClause) {
          const clause = statement.importClause
          if (clause.name?.text === name) return true
          const bindings = clause.namedBindings
          if (
            bindings &&
            (ts.isNamespaceImport(bindings)
              ? bindings.name.text === name
              : bindings.elements.some((e) => e.name.text === name))
          )
            return true
        }
      }
    }
    scope = scope.parent
  }
  return false
}
/**
 * Whether this file itself touches files, processes, the network or a database client. Not recognised: a client handed in by
 * the caller (that is how it should be), and one reached through a file of another layer (the layer rules see that import).
 */
function directEffect(corpus: GateCorpus, unit: SourceUnit): boolean {
  if (
    (corpus.imports.get(unit.path) ?? []).some(
      (edge) => edge.kind === 'value' && EFFECT_IMPORT.test(edge.specifier),
    )
  )
    return true
  let found = false
  walk(unit.source, (node) => {
    // `options.fetch ?? fetch`, `const send = fetch`: the client is chosen here and called under another name.
    const isGlobalClient = (side: ts.Node | undefined): boolean =>
      side !== undefined &&
      ts.isIdentifier(side) &&
      GLOBAL_CLIENTS.has(side.text) &&
      !shadowsGlobal(side, side.text)
    if (ts.isBinaryExpression(node) && [node.left, node.right].some(isGlobalClient)) found = true
    // `const { file } = Bun`
    if (
      ts.isVariableDeclaration(node) &&
      (isGlobalClient(node.initializer) ||
        (ts.isObjectBindingPattern(node.name) &&
          node.initializer !== undefined &&
          ts.isIdentifier(node.initializer) &&
          node.initializer.text === 'Bun' &&
          !shadowsGlobal(node, 'Bun')))
    )
      found = true
    if (
      !ts.isCallExpression(node) &&
      !ts.isNewExpression(node) &&
      !ts.isTaggedTemplateExpression(node)
    )
      return
    const target = ts.isTaggedTemplateExpression(node) ? node.tag : node.expression
    const name = calleeName(target)
    if (
      /^Bun\.(?:spawn|spawnSync|\$|file|write|connect|listen|serve|sql|SQL)$/.test(name) &&
      !shadowsGlobal(node, 'Bun')
    )
      found = true
    if (/^process\.(?:kill|exit|chdir)$/.test(name) && !shadowsGlobal(node, 'process')) found = true
    if (
      ts.isCallExpression(node) &&
      (name === 'globalThis.fetch' || (name === 'fetch' && !shadowsGlobal(node, 'fetch')))
    )
      found = true
    if (
      ts.isNewExpression(node) &&
      (name === 'globalThis.WebSocket' ||
        (name === 'WebSocket' && !shadowsGlobal(node, 'WebSocket')) ||
        (name === 'EventSource' && !shadowsGlobal(node, 'EventSource')))
    )
      found = true
  })
  return found
}
/** The files of the four inner layers that touch files, processes, the network or a database client themselves. */
export function innerEffectFiles(corpus: GateCorpus): string[] {
  return corpus.backend
    .filter(
      (unit) =>
        /^(?:domain|application|engine|public)\//.test(gateModuleLocation(unit.path)?.rest ?? '') &&
        directEffect(corpus, unit),
    )
    .map((unit) => unit.path)
    .sort()
}
export type ModuleLayerRule =
  | 'domain-adapter-import'
  | 'infrastructure-import'
  | 'application-composition-import'
  | 'inbound-db-import'
  | 'inbound-context-internal-import'
  | 'own-layer-import'
  | 'unknown-layer'
  | 'public-behaviour'
  | 'persistence-surface-import'
  | 'application-persistence-type-import'
export interface ModuleLayerViolation {
  readonly rule: ModuleLayerRule
  readonly file: string
  readonly specifier: string
  readonly edgeKind: 'type' | 'value'
}
const isModuleLayer = (name: string): name is ModuleLayer => Object.hasOwn(MODULE_LAYERS, name)
/** Whether `layer` may take this file of its own module (RFC-294 design §3; the table is `MODULE_LAYERS`). */
function ownLayerAllows(layer: ModuleLayer, rest: string, kind: 'type' | 'value'): boolean {
  const { any, types } = MODULE_LAYERS[layer]
  const target = rest.split('/')[0]!
  return (
    any.some((allowed) => allowed === target) ||
    (kind === 'type' && types.some((place) => rest === place || rest.startsWith(`${place}/`)))
  )
}
/**
 * `application` and `engine` name each other in the table: one module's engine calls its application, another's is called
 * by it. Where both happen in one module, the imports of the rarer direction are the wrong ones.
 */
function engineCallsBothWays(corpus: GateCorpus): ReadonlySet<ResolvedEdge> {
  const calls = new Map<string, { inwards: ResolvedEdge[]; outwards: ResolvedEdge[] }>()
  for (const edge of corpus.edges) {
    const from = gateModuleLocation(edge.from.path)
    const to = gateModuleLocation(edge.target)
    if (from === null || to === null || from.context !== to.context) continue
    const direction = `${from.rest.split('/')[0]}->${to.rest.split('/')[0]}`
    if (direction !== 'engine->application' && direction !== 'application->engine') continue
    const known = calls.get(from.context) ?? { inwards: [], outwards: [] }
    calls.set(from.context, known)
    known[direction === 'engine->application' ? 'inwards' : 'outwards'].push(edge)
  }
  return new Set(
    [...calls.values()].flatMap(({ inwards, outwards }) => {
      if (inwards.length === 0 || outwards.length === 0) return []
      return inwards.length < outwards.length ? inwards : outwards
    }),
  )
}
/**
 * The functions and classes a file declares itself, and the objects, lists and collections it declares that hold one. A
 * public entry declares none: it is a contract, types and the few constants that belong to them, and hands on what `domain/`
 * and `application/` do (RFC-294 design §3.2; RFC-739).
 */
function declaredBehaviour(source: ts.SourceFile): string[] {
  const behaves = (node: ts.Expression | undefined): boolean => {
    if (node === undefined) return false
    if (
      ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isSatisfiesExpression(node)
    )
      return behaves(node.expression)
    if (ts.isCallExpression(node))
      return node.expression.getText(source) === 'Object.freeze' && behaves(node.arguments[0])
    if (ts.isObjectLiteralExpression(node))
      return node.properties.some(
        (member) =>
          ts.isMethodDeclaration(member) ||
          ts.isAccessor(member) ||
          (ts.isPropertyAssignment(member) && behaves(member.initializer)),
      )
    if (ts.isArrayLiteralExpression(node)) return node.elements.some((held) => behaves(held))
    // `new Map([['read', (path) => …]])`
    if (ts.isNewExpression(node)) return node.arguments?.some((given) => behaves(given)) ?? false
    return ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isClassExpression(node)
  }
  return source.statements.flatMap((node) => {
    if (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node))
      return [node.name?.text ?? 'default']
    if (ts.isExportAssignment(node)) return behaves(node.expression) ? ['default'] : []
    if (!ts.isVariableStatement(node)) return []
    return node.declarationList.declarations.flatMap(({ name, initializer }) =>
      behaves(initializer) ? [name.getText(source)] : [],
    )
  })
}
/**
 * What a layer takes. Inside its module the table answers, once for every pair of layers; the other rules ask what the
 * table does not know: effects and database clients, the persistence surface, and the inside of another module.
 */
export function moduleLayerViolations(corpus: GateCorpus): ModuleLayerViolation[] {
  const found = new Map<string, ModuleLayerViolation>()
  const push = (item: ModuleLayerViolation): void => {
    found.set(moduleLayerKey(item), item)
  }
  for (const unit of corpus.backend) {
    const rest = gateModuleLocation(unit.path)?.rest
    if (rest !== undefined && !isModuleLayer(rest.split('/')[0]!))
      push({ rule: 'unknown-layer', file: unit.path, specifier: rest, edgeKind: 'value' })
    if (rest?.startsWith('public/'))
      for (const specifier of declaredBehaviour(unit.source))
        push({ rule: 'public-behaviour', file: unit.path, specifier, edgeKind: 'value' })
  }
  const bothWays = engineCallsBothWays(corpus)
  for (const edge of corpus.edges) {
    const from = gateModuleLocation(edge.from.path),
      to = gateModuleLocation(edge.target)
    const layer = from?.rest.split('/')[0]
    if (from === null || layer === undefined || !isModuleLayer(layer)) continue
    const report = (rule: ModuleLayerRule): void =>
      push({ rule, file: edge.from.path, specifier: edge.specifier, edgeKind: edge.kind })
    if (to?.context === from.context) {
      if (!ownLayerAllows(layer, to.rest, edge.kind) || bothWays.has(edge))
        report('own-layer-import')
      continue
    }
    if (
      layer === 'domain' &&
      (FS_PROCESS.test(edge.specifier) ||
        /^(?:hono|drizzle-orm|bun:sqlite)(?:\/|$)/.test(edge.specifier) ||
        edge.target.startsWith(SQLITE_CLIENT_ROOT) ||
        // Not `bootstrap/`: rfc393-cli-bootstrap-separation refuses that import for every file but `main.ts` (RFC-733).
        /^packages\/backend\/src\/platform\/websocket(?:\/|$)/.test(edge.target))
    )
      report('domain-adapter-import')
    // RFC-661 (RFC-294 S19): domain / engine / inbound take no persistence surface (type or value); application takes
    // none by value, and its type uses are a separate rule so that each one is registered exactly (rfc376 KNOWN). Edges
    // another rule of the same layer already reports are left to it: another module's `infrastructure/` (domain /
    // application / engine: `infrastructure-import`) and, for application, its `composition/`
    // (`application-composition-import`).
    if (
      ['domain', 'application', 'engine', 'inbound'].includes(layer) &&
      PERSISTENCE_SURFACE.test(edge.target) &&
      (layer === 'inbound' || !to?.rest.startsWith('infrastructure/')) &&
      !(layer === 'application' && /^composition(?:\/|$)/.test(to?.rest ?? ''))
    )
      report(
        layer === 'application' && edge.kind === 'type'
          ? 'application-persistence-type-import'
          : 'persistence-surface-import',
      )
    if (
      ['application', 'engine', 'domain'].includes(layer) &&
      to?.rest.startsWith('infrastructure/')
    )
      report('infrastructure-import')
    if (
      layer === 'application' &&
      /^composition(?:\/|$)/.test(to?.rest ?? '') &&
      !(edge.kind === 'type' && REQUIRED_PORTS.test(to!.rest))
    )
      report('application-composition-import')
    if (layer === 'inbound' && edge.target.startsWith(SQLITE_CLIENT_ROOT))
      report('inbound-db-import')
    if (layer === 'inbound' && to !== null && !to.rest.startsWith('public/'))
      report('inbound-context-internal-import')
  }
  return [...found.values()].sort((a, b) => moduleLayerKey(a).localeCompare(moduleLayerKey(b)))
}
export function moduleLayerKey(item: ModuleLayerViolation): string {
  return `${item.rule}|${item.file}|${item.specifier}`
}
/** What `domain/` may take from the platform: values and rules without an effect. Table files have rules of their own. */
const NEUTRAL_PLATFORM =
  /^packages\/backend\/src\/platform\/(?:content|contracts|errors|events|persistence)\//
const PLATFORM_ROOT = BACKEND_PREFIX + 'platform/'
/** `application/` writes log lines; that they end in a file is the logger's own business. */
const LOGGER = PLATFORM_ROOT + 'logging/logger.ts'
/**
 * The upgrade sources of past releases. They are frozen as they were released, readers of files and plain descriptions side
 * by side, and no refactoring splits them; System Operations runs the upgrades and is the one module that takes them.
 */
const UPGRADE_SOURCES = PLATFORM_ROOT + 'persistence/migration/'
/**
 * These touch nothing themselves and stand for something that does: where this installation keeps its files, a transaction
 * on its database, and the announcement of what one of those has committed.
 */
export const INSTALLATION_FILES: readonly string[] = [
  'configuration/installationPaths.ts',
  'events/committed/runtime.ts',
  'persistence/databaseTransaction.ts',
].map((file) => PLATFORM_ROOT + file)
/**
 * Whether loading a file brings in code with an effect: the file itself, or anything it takes by value, however far.
 * `without` names files that are not asked, wherever they are met.
 */
function effectReach(
  corpus: GateCorpus,
  without: ReadonlySet<string> = new Set(),
): (path: string) => boolean {
  const own = new Map<string, boolean>()
  const answers = new Map<string, boolean>()
  return (start) => {
    const known = answers.get(start)
    if (known !== undefined) return known
    const seen = new Set([start])
    let answer = false
    for (const path of seen) {
      const unit = corpus.byPath.get(path)
      if (unit === undefined || without.has(path)) continue
      if (!own.has(path))
        own.set(path, INSTALLATION_FILES.includes(path) || directEffect(corpus, unit))
      if (own.get(path)) {
        answer = true
        break
      }
      for (const edge of corpus.imports.get(path) ?? [])
        if (edge.kind === 'value') seen.add(edge.target)
    }
    answers.set(start, answer)
    return answer
  }
}
/**
 * What the inner layers take from outside their module (RFC-294 design §3, §3.2; RFC-735, RFC-736).
 *   - `domain/` takes shared values and the neutral platform folders; from another module only a public type.
 *   - `public/` offers no value of another module or of the platform.
 *   - Neither `domain/` nor `application/` loads an effect with a platform value: rules and descriptions stand in files of
 *     their own, and what touches files, processes, the network or a database client comes in through a port. A type
 *     loads nothing. Two exceptions, named above: the logger, for `application/`; the upgrade sources, for System Operations.
 * Inside a module `moduleLayerViolations` asks, for every layer.
 */
export function outwardLayerImports(corpus: GateCorpus): string[] {
  const found = new Set<string>()
  const reach = {
    domain: effectReach(corpus),
    application: effectReach(corpus, new Set([LOGGER])),
  }
  for (const edge of corpus.edges) {
    const from = gateModuleLocation(edge.from.path)
    if (from === null) continue
    const layer = from.rest.split('/')[0]
    const to = gateModuleLocation(edge.target)
    if (to?.context === from.context) continue
    const outward =
      layer === 'domain'
        ? to === null
          ? edge.target.startsWith(PLATFORM_ROOT) && !NEUTRAL_PLATFORM.test(edge.target)
          : edge.kind === 'value' || !to.rest.startsWith('public/')
        : layer === 'public' && edge.kind === 'value' && edge.target.startsWith(BACKEND_PREFIX)
    const effect =
      (layer === 'domain' || layer === 'application') &&
      edge.kind === 'value' &&
      edge.target.startsWith(PLATFORM_ROOT) &&
      !(from.context === 'system-operations' && edge.target.startsWith(UPGRADE_SOURCES)) &&
      reach[layer](edge.target)
    if (outward || effect) found.add(`${edge.from.path}|${edge.specifier}`)
  }
  return [...found].sort()
}
function compositionFile(path: string): boolean {
  const rest = gateModuleLocation(path)?.rest ?? ''
  return /^(?:composition$|composition\/)/.test(rest) && rest !== 'composition/required-ports'
}
export function exportStarBarrels(corpus: GateCorpus): string[] {
  return corpus.backend
    .filter((unit) =>
      unit.source.statements.some((node) => {
        if (
          !ts.isExportDeclaration(node) ||
          node.exportClause !== undefined ||
          node.moduleSpecifier === undefined
        )
          return false
        const specifier = literal(node.moduleSpecifier)
        if (specifier === null) return false
        const target = resolveImport(unit.path, specifier, new Set(corpus.byPath.keys()))
        const location = gateModuleLocation(target)
        return databaseImport(target) || (location !== null && !EXACT_PUBLIC.test(location.rest))
      }),
    )
    .map((unit) => unit.path)
    .sort()
}
export function compositionForbiddenFiles(corpus: GateCorpus): string[] {
  const exportsDb = (path: string, seen: Set<string>): boolean => {
    if (databaseImport(path)) return true
    if (seen.has(path)) return false
    seen.add(path)
    const unit = corpus.byPath.get(path)
    return (
      unit?.source.statements.some((node) => {
        if (!ts.isExportDeclaration(node) || node.isTypeOnly || node.exportClause !== undefined)
          return false
        const specifier = literal(node.moduleSpecifier)
        return (
          specifier !== null &&
          exportsDb(resolveImport(path, specifier, new Set(corpus.byPath.keys())), seen)
        )
      }) ?? false
    )
  }
  return corpus.backend
    .filter((unit) => {
      if (!compositionFile(unit.path)) return false
      if (
        (corpus.imports.get(unit.path) ?? []).some(
          (edge) =>
            edge.kind === 'value' &&
            (FS_PROCESS.test(edge.specifier) ||
              exportsDb(edge.target, new Set()) ||
              SESSION_TABLES.test(edge.target)),
        )
      )
        return true
      let found = false
      walk(unit.source, (node) => {
        const text = ts.isTaggedTemplateExpression(node)
          ? node.template.getText()
          : ts.isCallExpression(node) &&
              /^(?:exec|execute|query|prepare|run|all|get)$/.test(memberName(node.expression) ?? '')
            ? literal(node.arguments[0])
            : null
        if (
          text !== null &&
          /\b(?:SELECT\s+.+\bFROM|INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|CREATE\s+TABLE|ALTER\s+TABLE|DROP\s+TABLE)\b/is.test(
            text,
          )
        )
          found = true
      })
      return found
    })
    .map((unit) => unit.path)
    .sort()
}
function deploymentScope(path: string): boolean {
  if (!path.startsWith(BACKEND_PREFIX)) return false
  const rel = path.slice(BACKEND_PREFIX.length)
  return (
    /^modules\/[^/]+\/(?:domain|application|engine|inbound|public)\//.test(rel) ||
    (rel.startsWith('platform/') && !rel.startsWith('platform/crewstation/')) ||
    /^main\.ts$|^bootstrap\/(?:daemonStart|developmentReload|httpApplication|httpRoutes)\.ts$/.test(
      rel,
    )
  )
}
function fenceOnly(node: ts.Node): boolean {
  if (ts.isBlock(node)) return node.statements.length === 1 && fenceOnly(node.statements[0]!)
  if (ts.isThrowStatement(node)) return true
  if (ts.isReturnStatement(node)) return node.expression !== undefined && fenceOnly(node.expression)
  if (ts.isExpressionStatement(node)) return fenceOnly(node.expression)
  return (
    ts.isCallExpression(node) &&
    /^(?:unhandledDeploymentMode|assertNever|unreachable)$/.test(memberName(node.expression) ?? '')
  )
}
function exhaustivenessFence(node: ts.Node): boolean {
  let cursor = node,
    parent = cursor.parent
  while (parent !== undefined) {
    if (
      ts.isParenthesizedExpression(parent) ||
      (ts.isBinaryExpression(parent) &&
        [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken].includes(
          parent.operatorToken.kind,
        ))
    ) {
      cursor = parent
      parent = parent.parent
      continue
    }
    if (ts.isIfStatement(parent) && parent.expression === cursor)
      return fenceOnly(parent.thenStatement)
    if (ts.isConditionalExpression(parent) && parent.condition === cursor)
      return fenceOnly(parent.whenTrue)
    return false
  }
  return false
}
const memberKey = (name: ts.PropertyName): string =>
  ts.isIdentifier(name) || ts.isStringLiteral(name) ? name.text : ''
/**
 * RFC-737: the one table keyed by the deployment. A migration plan records which deployment it was made for, and the table
 * says what such a plan may do; it does not ask which deployment this process is.
 */
const BY_RECORDED_DEPLOYMENT =
  BACKEND_PREFIX + 'modules/system-operations/domain/epochSwitch/deploymentCapabilities.ts'
/** Not recognised: a regular expression over the mode, and a comparison with a constant of another file. */
export function deploymentBranchSites(corpus: GateCorpus): string[] {
  const sites: string[] = [],
    modes = new Set(['standalone', 'crewstation'])
  const named = (node: ts.Node): boolean =>
    /^(?:deploymentMode|executionHost|deployment)$/.test(memberName(node) ?? '')
  const operators = new Set([
    ts.SyntaxKind.EqualsEqualsEqualsToken,
    ts.SyntaxKind.ExclamationEqualsEqualsToken,
    ts.SyntaxKind.EqualsEqualsToken,
    ts.SyntaxKind.ExclamationEqualsToken,
    ts.SyntaxKind.QuestionQuestionToken,
    ts.SyntaxKind.BarBarToken,
  ])
  for (const unit of corpus.backend) {
    if (!deploymentScope(unit.path)) continue
    const record = siteRecorder(unit.path)
    // `const HOSTED = 'crewstation'`, compared with somewhere below.
    const constants = new Set<string>()
    walk(unit.source, (node) => {
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.initializer !== undefined &&
        modes.has(literal(node.initializer) ?? '')
      )
        constants.add(node.name.text)
    })
    const isMode = (node: ts.Node): boolean =>
      modes.has(literal(node) ?? '') || (ts.isIdentifier(node) && constants.has(node.text))
    for (const edge of corpus.imports.get(unit.path) ?? []) {
      if (
        unit.path === BACKEND_PREFIX + 'main.ts' ||
        unit.path.startsWith(BACKEND_PREFIX + 'bootstrap/')
      )
        continue
      if (/^packages\/backend\/src\/bootstrap\//.test(edge.target))
        sites.push(`${unit.path}#$file#import:${edge.target}#1`)
    }
    walk(unit.source, (node) => {
      if (
        (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
        memberName(node) === 'AW_DEPLOYMENT_MODE'
      )
        sites.push(record(node, 'AW_DEPLOYMENT_MODE'))
      if (
        ts.isBinaryExpression(node) &&
        operators.has(node.operatorToken.kind) &&
        (isMode(node.left) ||
          isMode(node.right) ||
          (ts.isObjectLiteralExpression(node.right) &&
            node.right.properties.some(
              (property) =>
                ts.isPropertyAssignment(property) &&
                property.name.getText() === 'mode' &&
                modes.has(literal(property.initializer) ?? ''),
            )) ||
          named(node.left) ||
          named(node.right)) &&
        !exhaustivenessFence(node)
      )
        sites.push(record(node, 'comparison'))
      // `deploymentMode.startsWith('crew')`, `mode.includes('crewstation')`
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        /^(?:startsWith|endsWith|includes|indexOf|match|localeCompare)$/.test(
          node.expression.name.text,
        ) &&
        (named(node.expression.expression) || node.arguments.some(isMode))
      )
        sites.push(record(node, 'text-test'))
      // `{ crewstation: 1 }[mode] ?? 0`
      if (
        ts.isElementAccessExpression(node) &&
        ts.isObjectLiteralExpression(node.expression) &&
        node.expression.properties.some(
          ({ name }) => name !== undefined && modes.has(memberKey(name)),
        )
      )
        sites.push(record(node, 'table'))
      if (
        ts.isCaseClause(node) &&
        modes.has(literal(node.expression) ?? '') &&
        !(node.statements.length === 1 && fenceOnly(node.statements[0]!))
      )
        sites.push(record(node, 'case'))
      // RFC-737: the same choice written as membership (`['crewstation'].includes(mode)`) or as a table (`{ standalone, crewstation
      // }[mode]`). The values a schema admits (`z.enum([…])`) choose nothing.
      if (
        ts.isArrayLiteralExpression(node) &&
        node.elements.some((element) => modes.has(literal(element) ?? '')) &&
        !(ts.isCallExpression(node.parent) && memberName(node.parent.expression) === 'enum')
      )
        sites.push(record(node, 'collection'))
      if (
        ts.isObjectLiteralExpression(node) &&
        unit.path !== BY_RECORDED_DEPLOYMENT &&
        [...modes].every((mode) =>
          node.properties.some(({ name }) => name !== undefined && memberKey(name) === mode),
        ) &&
        !(ts.isElementAccessExpression(node.parent) && node.parent.expression === node)
      )
        sites.push(record(node, 'table'))
      if (
        ts.isLiteralTypeNode(node) &&
        modes.has(literal(node) ?? '') &&
        /\/application\/ports\//.test(unit.path)
      )
        sites.push(record(node, 'port-literal'))
    })
  }
  return unique(sites)
}
export function directIntervalSites(corpus: GateCorpus): string[] {
  const sites: string[] = []
  for (const unit of corpus.backend) {
    const record = siteRecorder(unit.path)
    walk(unit.source, (node) => {
      if (
        ts.isCallExpression(node) &&
        ['setInterval', 'globalThis.setInterval'].includes(calleeName(node.expression)) &&
        !shadowsGlobal(node, 'setInterval')
      )
        sites.push(record(node, 'setInterval'))
    })
  }
  return sites.sort()
}
export function architectureDirectoryViolations(paths: readonly string[]): string[] {
  return unique(paths.filter((path) => !(ARCHITECTURE_FILES as readonly string[]).includes(path)))
}
export function unreachableProductionFiles(
  corpus: GateCorpus,
  entries: readonly string[] = BINARY_ENTRIES,
): string[] {
  const missing = entries.filter((path) => !corpus.byPath.has(path))
  if (missing.length > 0) throw new Error(`missing production entries: ${missing.join(', ')}`)
  const reachable = new Set<string>(),
    pending = [...entries]
  while (pending.length > 0) {
    const path = pending.pop()!
    if (reachable.has(path)) continue
    reachable.add(path)
    for (const edge of corpus.imports.get(path) ?? [])
      if (corpus.byPath.has(edge.target)) pending.push(edge.target)
  }
  return corpus.backend
    .filter((unit) => !reachable.has(unit.path) && !unit.path.endsWith('.d.ts'))
    .map((unit) => unit.path)
    .sort()
}
/** Every file a program loads: its entries and what they take by value, however far. A type import loads nothing. */
export function loadedFiles(corpus: GateCorpus, entries: readonly string[]): ReadonlySet<string> {
  for (const entry of entries)
    if (!corpus.byPath.has(entry)) throw new Error(`missing runtime entry:${entry}`)
  const loaded = new Set(entries)
  for (const path of loaded)
    for (const edge of corpus.imports.get(path) ?? [])
      if (edge.kind === 'value' && corpus.byPath.has(edge.target)) loaded.add(edge.target)
  return loaded
}
export function exactAllowlist(
  observed: readonly string[],
  allowed: readonly string[],
): { unregistered: string[]; stale: string[] } {
  const actual = new Set(observed),
    expected = new Set(allowed)
  return {
    unregistered: unique([...actual].filter((key) => !expected.has(key))),
    stale: unique([...expected].filter((key) => !actual.has(key))),
  }
}
export interface CountLimit {
  readonly max: number
  readonly reason: string
}
/**
 * RFC-294 design §13.4: the speed bump passes while the measurement does not exceed its max. A count below its max is only
 * reported in `decreases` (with the value to tighten to): successors tighten the counts they touch when they close (C13) and
 * the dated review reconciles the rest. An equality gate would turn concurrent sessions that lower the same count red against
 * each other. RFC-479 briefly failed counts below max as well; RFC-484 restored this rule.
 */
export function checkCounts(
  measured: Readonly<Record<string, number>>,
  limits: Readonly<Record<string, CountLimit>>,
): { errors: string[]; decreases: string[] } {
  const errors: string[] = [],
    decreases: string[] = []
  for (const id of Object.keys(limits)) if (!(id in measured)) errors.push(`unknown count: ${id}`)
  for (const [id, value] of Object.entries(measured)) {
    const limit = limits[id]
    if (limit === undefined) {
      errors.push(`missing count: ${id}`)
      continue
    }
    if (!Number.isSafeInteger(value) || value < 0) errors.push(`invalid measured count: ${id}`)
    if (!Number.isSafeInteger(limit.max) || limit.max < 0) errors.push(`invalid max: ${id}`)
    if (!new RegExp(`\\bmax=${limit.max}(?![\\d.])`).test(limit.reason))
      errors.push(`missing max=${limit.max} reason: ${id}`)
    if (value > limit.max) errors.push(`over max: ${id}: ${value} > ${limit.max}`)
    if (value < limit.max)
      decreases.push(
        `${id}: ${value} < ${limit.max} (tighten to max=${value} when a successor closes; RFC-294 C13)`,
      )
  }
  return { errors: errors.sort(), decreases: decreases.sort() }
}

export function gateViolationSets(
  corpus: GateCorpus,
  architectureFiles: readonly string[],
  entries: readonly string[] = BINARY_ENTRIES,
): Record<string, string[]> {
  return {
    'context-value-sccs': contextValueSccs(corpus),
    'context-value-pairs-off-dag': contextPairsOffDag(corpus),
    'cross-context-internal-file-pairs': crossContextInternalPairs(corpus),
    'off-dag-offered-file-context-pairs': offDagOfferedPairs(corpus),
    'platform-to-modules-file-pairs': platformModulePairs(corpus),
    'application-direct-effect-files': innerEffectFiles(corpus),
    'module-layer-violations': moduleLayerViolations(corpus).map(moduleLayerKey),
    'outward-layer-imports': outwardLayerImports(corpus),
    'composition-forbidden-import-files': compositionForbiddenFiles(corpus),
    'deployment-mode-branch-sites': deploymentBranchSites(corpus),
    'export-star-barrels': exportStarBarrels(corpus),
    'direct-setinterval-sites': directIntervalSites(corpus),
    'architecture-directory-files': architectureDirectoryViolations(architectureFiles),
    'unreachable-production-files': unreachableProductionFiles(corpus, [
      ...entries,
      // A synthetic corpus, or an older commit in the report, does not hold them.
      ...[...PROCESS_LOADED_ASSETS, ...COMMAND_ENTRIES].filter((path) => corpus.byPath.has(path)),
    ]),
  }
}

// RFC-376 G3: retain the existing public-contract scanners without ledger IO.
// RFC-395 I-b: PersistenceTx is the unbranded query interface.
const SENSITIVE_TYPE =
  /^(?!PersistenceTx$).*(?:Actor|Authority|Capability|Claim|Token|WorkerIdentity|Tx)(?:V\d+)?$/
const FORBIDDEN_TYPE_NAME = new Set([
  'AbortController',
  'AppDeps',
  'BigInt',
  'Buffer',
  'Date',
  'DbClient',
  'Error',
  'Function',
  'Hono',
  'Map',
  'Process',
  'SecretBox',
  'Set',
  'WeakMap',
  'WeakSet',
])
const FORBIDDEN_TYPE_IMPORT =
  /^(?:@\/(?:bootstrap|cli|platform)(?:\/|$)|drizzle-orm(?:\/|$)|hono(?:\/|$)|node:(?:child_process|fs|path|process)(?:\/|$)|(?:fs|path|process)$)/

/**
 * RFC-552: the operation contract types an operations entry exposes on purpose (descriptors, aliases, codecs). Inside
 * `public/operations` they are the contract itself, not debt; everywhere else the platform rule above still applies.
 */
const OPERATION_CONTRACTS = '@/platform/operations/contracts'
/**
 * RFC-604 rule one: the platform interfaces a public contract may name. The platform logger is a pure behaviour interface
 * (no storage, transaction, transport or process handle); every module already depends on it, and a contract carries the
 * caller's logger so the callee logs under the caller's service and context. Only this named interface is allowed — other
 * exports of the same file and every other platform module stay forbidden — and its declaration is not descended into.
 */
const PLATFORM_CONTRACT_INTERFACES: ReadonlySet<string> = new Set([
  '@/platform/logging/logger#Logger',
  // RFC-605: the branded opaque identity token implementations mint and key their own state by (design §3.3).
  '@/platform/contracts/opaqueIdentity#OpaqueIdentity',
  // RFC-606: the JSON-safe value types (design §3.3) for documents that are JSON by construction.
  '@/platform/contracts/json#JsonValue',
  '@/platform/contracts/json#JsonObject',
  // RFC-747: what a cleanup could not do, in three strings: the maintenance Worker records it as the run's failure.
  '@/platform/contracts/maintenanceJob#MaintenancePieceFailure',
])

/**
 * RFC-606 rule three: a mapped type is a finite object type when its key set is closed — a literal union, a reference to
 * one (an enum's inferred union), or `keyof` a closed shape. Only a primitive key (`string`, `number`, `symbol`) or a
 * template literal makes it an open record; the key constraint and the value type are still checked.
 */
function isOpenMappedType(node: ts.MappedTypeNode): boolean {
  const constraint = node.typeParameter.constraint
  return constraint === undefined || isOpenKeyType(constraint)
}

function isOpenKeyType(type: ts.TypeNode): boolean {
  if (
    type.kind === ts.SyntaxKind.StringKeyword ||
    type.kind === ts.SyntaxKind.NumberKeyword ||
    type.kind === ts.SyntaxKind.SymbolKeyword ||
    ts.isTemplateLiteralTypeNode(type)
  )
    return true
  if (ts.isParenthesizedTypeNode(type)) return isOpenKeyType(type.type)
  if (ts.isUnionTypeNode(type)) return type.types.some(isOpenKeyType)
  // The lib's `PropertyKey` is `string | number | symbol`.
  return ts.isTypeReferenceNode(type) && type.typeName.getText() === 'PropertyKey'
}

/**
 * RFC-604 rule two: a callback parameter is part of a method's signature (a lending parameter or a progress / predicate
 * callback the callee invokes during the call), so a function type that is a parameter's declared type is closed; its
 * own parameter and result types are still checked. A function type stored in a property, returned, or used anywhere
 * else stays open (RFC-569: behaviour on a port is a method; design §3.3: a command's DTO input takes no callback).
 */
function isCallbackParameterType(node: ts.FunctionTypeNode): boolean {
  const parameter = node.parent
  if (!ts.isParameter(parameter) || parameter.type !== node) return false
  const owner = parameter.parent
  return (
    ts.isMethodSignature(owner) ||
    ts.isMethodDeclaration(owner) ||
    ts.isCallSignatureDeclaration(owner) ||
    ts.isConstructSignatureDeclaration(owner) ||
    ts.isFunctionDeclaration(owner)
  )
}
/** RFC-552: the OperationCatalog descriptor builders (RFC-344); a function that calls one is a descriptor factory. */
const DESCRIPTOR_BUILDERS = new Set(['defineQueryOperation', 'defineCommandOperation'])
const DESCRIPTOR_BUILDER_MODULE = '@/platform/operations/definitions'

/** zod 从 schema 推导类型的三个入口。 */
const ZOD_INFERENCE_HELPERS = new Set(['infer', 'input', 'output'])

/**
 * 该 `typeof X` 是不是一次**确定性派生**，而不是把某个值的类型原样敞给消费者。
 *
 * 三种确定性形态（全部是本仓「常量/schema 与类型单一事实源」的标准写法）：
 *   - `z.infer<typeof XSchema>` / `z.input` / `z.output`  —— shared 740 个导出类型里 586 个
 *   - `(typeof CONST_ARRAY)[number]`                        —— 全仓 85 处
 *   - `keyof typeof CONST_MAP`                              —— 全仓 6 处
 *
 * 真正开放的是**裸** `typeof value`（`export type Git = typeof runGit`
 * 这种：类型等于某个值恰好是什么，消费者在编译期说不出它的形状）。立这条时全仓只有 2 处
 * （其中 `RepositoryGit` 已由 RFC-736 写成签名），且都不在 public 合同链上——所以这条豁免收得住，不是「为了让规则变绿」。
 */
function isDeterministicTypeQuery(node: ts.TypeQueryNode): boolean {
  let current: ts.Node = node
  // 括号在类型层是透明的：`(typeof A)[number]` 的 TypeQuery 外面裹着 ParenthesizedType
  while (current.parent !== undefined && ts.isParenthesizedTypeNode(current.parent)) {
    current = current.parent
  }
  const parent = current.parent
  if (parent === undefined) return false

  // ① z.infer<typeof X>
  if (ts.isTypeReferenceNode(parent)) {
    if (!(parent.typeArguments ?? []).some((argument) => argument === current)) return false
    const name = parent.typeName
    return ts.isQualifiedName(name) && ZOD_INFERENCE_HELPERS.has(name.right.text)
  }
  // ② (typeof A)[number] —— 只认被索引的那一侧；索引位上的 typeof 不算
  if (ts.isIndexedAccessTypeNode(parent)) return parent.objectType === current
  // ③ keyof typeof A
  if (ts.isTypeOperatorNode(parent)) return parent.operator === ts.SyntaxKind.KeyOfKeyword
  return false
}

interface ImportBinding {
  importedName: string
  specifier: string
}

interface SurfaceRoot {
  publicUnit: SourceUnit
  unit: SourceUnit
  declaration: ts.Declaration
  symbol: string
}

function portable(path: string): string {
  return path.replaceAll('\\', '/')
}
const SHARED_PACKAGE = '@agent-workflow/shared'
export function sourceUnits(files: Record<string, string>): SourceUnit[] {
  return Object.entries(files)
    .map(([path, text]) => sourceUnit(path, text))
    .sort((left, right) => left.path.localeCompare(right.path))
}

function canonicalModulePath(path: string): string {
  const location = moduleLocation(path)
  return location === null ? portable(path) : `modules/${location.context}/${location.rest}.ts`
}

function literalSpecifier(node: ts.Expression | ts.TypeNode): string | null {
  if (ts.isStringLiteralLike(node)) return node.text
  if (ts.isLiteralTypeNode(node) && ts.isStringLiteralLike(node.literal)) return node.literal.text
  return null
}

interface UnitPathIndex {
  readonly exact: Map<string, { readonly unit: SourceUnit; readonly index: number }>
  readonly suffix: Map<string, { readonly unit: SourceUnit; readonly index: number }>
}

const unitPathIndexes = new WeakMap<readonly SourceUnit[], UnitPathIndex>()
const importBindingsCache = new WeakMap<SourceUnit, Map<string, ImportBinding>>()
const namedDeclarationsCache = new WeakMap<SourceUnit, Map<string, ts.Declaration>>()
const namedDeclarationResolutionCache = new WeakMap<
  readonly SourceUnit[],
  Map<string, { readonly unit: SourceUnit; readonly declaration: ts.Declaration } | null>
>()
const declarationSensitiveCache = new WeakMap<readonly SourceUnit[], Map<string, string | null>>()

function getUnitPathIndex(units: readonly SourceUnit[]): UnitPathIndex {
  const cached = unitPathIndexes.get(units)
  if (cached !== undefined) return cached
  const exact = new Map<string, { readonly unit: SourceUnit; readonly index: number }>()
  const suffix = new Map<string, { readonly unit: SourceUnit; readonly index: number }>()
  for (let index = 0; index < units.length; index += 1) {
    const unit = units[index]!
    const entry = { unit, index }
    if (!exact.has(unit.path)) exact.set(unit.path, entry)
    let slash = unit.path.indexOf('/')
    while (slash !== -1) {
      const tail = unit.path.slice(slash + 1)
      if (tail.length > 0 && !suffix.has(tail)) suffix.set(tail, entry)
      slash = unit.path.indexOf('/', slash + 1)
    }
  }
  const built: UnitPathIndex = { exact, suffix }
  unitPathIndexes.set(units, built)
  return built
}

function resolveUnit(
  units: readonly SourceUnit[],
  fromPath: string,
  specifier: string,
): SourceUnit | undefined {
  let candidate: string | null = null
  if (specifier.startsWith('@/')) {
    candidate = `packages/backend/src/${specifier.slice(2)}`
  } else if (specifier === SHARED_PACKAGE) {
    // RFC-317 T25 —— 认识 shared 的**裸包名**。此前解析不到它，于是每个来自 shared 的
    // 类型解析必须跟进 shared 的真实定义：
    // mega-DTO 塞进 payload 的 public 合同，在 24 片叶子的预算里只算 3 片。预算不是
    // 被调高的，是**根本没看见**——比调高更隐蔽，因为账面上它一直是绿的。
    candidate = 'packages/shared/src/index'
  } else if (specifier.startsWith(`${SHARED_PACKAGE}/`)) {
    candidate = `packages/shared/src/${specifier.slice(SHARED_PACKAGE.length + 1)}`
  } else if (specifier.startsWith('.')) {
    candidate = posix.normalize(posix.join(posix.dirname(fromPath), specifier))
  }
  if (candidate === null) return undefined
  const attempts = [candidate, `${candidate}.ts`, `${candidate}.tsx`, `${candidate}/index.ts`].map(
    portable,
  )
  if (attempts.some((attempt) => attempt.length === 0 || attempt.startsWith('/'))) {
    return units.find(
      (unit) =>
        attempts.includes(unit.path) ||
        attempts.some((attempt) => unit.path.endsWith(`/${attempt}`)),
    )
  }
  const index = getUnitPathIndex(units)
  let best: { readonly unit: SourceUnit; readonly index: number } | undefined
  for (const attempt of attempts) {
    const exactHit = index.exact.get(attempt)
    if (exactHit !== undefined && (best === undefined || exactHit.index < best.index)) {
      best = exactHit
    }
    const suffixHit = index.suffix.get(attempt)
    if (suffixHit !== undefined && (best === undefined || suffixHit.index < best.index)) {
      best = suffixHit
    }
  }
  return best?.unit
}

function importBindings(unit: SourceUnit): Map<string, ImportBinding> {
  const cached = importBindingsCache.get(unit)
  if (cached !== undefined) return cached
  const bindings = new Map<string, ImportBinding>()
  for (const statement of unit.source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteralLike(statement.moduleSpecifier)) {
      continue
    }
    const clause = statement.importClause
    if (clause?.name !== undefined) {
      bindings.set(clause.name.text, {
        importedName: 'default',
        specifier: statement.moduleSpecifier.text,
      })
    }
    if (clause?.namedBindings !== undefined && ts.isNamedImports(clause.namedBindings)) {
      for (const element of clause.namedBindings.elements) {
        bindings.set(element.name.text, {
          importedName: element.propertyName?.text ?? element.name.text,
          specifier: statement.moduleSpecifier.text,
        })
      }
    } else if (clause?.namedBindings !== undefined) {
      bindings.set(clause.namedBindings.name.text, {
        importedName: '*',
        specifier: statement.moduleSpecifier.text,
      })
    }
  }
  importBindingsCache.set(unit, bindings)
  return bindings
}

function namedDeclarations(unit: SourceUnit): Map<string, ts.Declaration> {
  const cached = namedDeclarationsCache.get(unit)
  if (cached !== undefined) return cached
  const declarations = new Map<string, ts.Declaration>()
  for (const statement of unit.source.statements) {
    if (
      (ts.isTypeAliasDeclaration(statement) ||
        ts.isInterfaceDeclaration(statement) ||
        ts.isFunctionDeclaration(statement) ||
        ts.isClassDeclaration(statement) ||
        ts.isEnumDeclaration(statement)) &&
      statement.name !== undefined
    ) {
      declarations.set(statement.name.text, statement)
    } else if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name)) declarations.set(declaration.name.text, declaration)
      }
    }
  }
  namedDeclarationsCache.set(unit, declarations)
  return declarations
}

function resolveNamedDeclarationInternal(
  units: readonly SourceUnit[],
  unit: SourceUnit,
  name: string,
  seen: Set<string>,
  cache: Map<string, { readonly unit: SourceUnit; readonly declaration: ts.Declaration } | null>,
): {
  readonly result: { readonly unit: SourceUnit; readonly declaration: ts.Declaration } | undefined
  readonly hitCycle: boolean
} {
  const key = `${unit.path}#${name}`
  if (cache.has(key)) {
    return { result: cache.get(key) ?? undefined, hitCycle: false }
  }
  if (seen.has(key)) return { result: undefined, hitCycle: true }
  seen.add(key)

  let sawCycle = false
  try {
    const local = namedDeclarations(unit).get(name)
    if (local !== undefined) {
      const found = { unit, declaration: local }
      cache.set(key, found)
      return { result: found, hitCycle: false }
    }

    const binding = importBindings(unit).get(name)
    if (binding !== undefined && binding.importedName !== '*') {
      const target = resolveUnit(units, unit.path, binding.specifier)
      if (target !== undefined) {
        const resolved = resolveNamedDeclarationInternal(
          units,
          target,
          binding.importedName,
          seen,
          cache,
        )
        if (resolved.result !== undefined) {
          cache.set(key, resolved.result)
          return { result: resolved.result, hitCycle: false }
        }
        if (resolved.hitCycle) sawCycle = true
      }
    }

    for (const statement of unit.source.statements) {
      if (!ts.isExportDeclaration(statement)) continue
      if (statement.exportClause === undefined && statement.moduleSpecifier !== undefined) {
        const target = resolveUnit(
          units,
          unit.path,
          literalSpecifier(statement.moduleSpecifier) ?? '',
        )
        if (target !== undefined) {
          const resolved = resolveNamedDeclarationInternal(units, target, name, seen, cache)
          if (resolved.result !== undefined) {
            cache.set(key, resolved.result)
            return { result: resolved.result, hitCycle: false }
          }
          if (resolved.hitCycle) sawCycle = true
        }
        continue
      }
      if (statement.exportClause === undefined || !ts.isNamedExports(statement.exportClause))
        continue
      for (const element of statement.exportClause.elements) {
        if (element.name.text !== name) continue
        const target =
          statement.moduleSpecifier === undefined
            ? unit
            : resolveUnit(units, unit.path, literalSpecifier(statement.moduleSpecifier) ?? '')
        if (target === undefined) continue
        const resolved = resolveNamedDeclarationInternal(
          units,
          target,
          element.propertyName?.text ?? element.name.text,
          seen,
          cache,
        )
        if (resolved.result !== undefined) {
          cache.set(key, resolved.result)
          return { result: resolved.result, hitCycle: false }
        }
        if (resolved.hitCycle) sawCycle = true
      }
    }
    if (!sawCycle) cache.set(key, null)
    return { result: undefined, hitCycle: sawCycle }
  } finally {
    seen.delete(key)
  }
}

function resolveNamedDeclaration(
  units: readonly SourceUnit[],
  unit: SourceUnit,
  name: string,
  seen = new Set<string>(),
): { unit: SourceUnit; declaration: ts.Declaration } | undefined {
  let cache = namedDeclarationResolutionCache.get(units)
  if (cache === undefined) {
    cache = new Map()
    namedDeclarationResolutionCache.set(units, cache)
  }
  return resolveNamedDeclarationInternal(units, unit, name, seen, cache).result
}

function hasExportModifier(node: ts.Node): boolean {
  return (
    ts.canHaveModifiers(node) &&
    (ts.getModifiers(node)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) ??
      false)
  )
}

function publicSurfaceRoots(units: readonly SourceUnit[]): SurfaceRoot[] {
  const roots: SurfaceRoot[] = []
  for (const unit of units) {
    const location = moduleLocation(unit.path)
    if (location === null || !location.rest.startsWith('public/')) continue
    for (const statement of unit.source.statements) {
      if (hasExportModifier(statement)) {
        if (
          ts.isTypeAliasDeclaration(statement) ||
          ts.isInterfaceDeclaration(statement) ||
          ts.isFunctionDeclaration(statement) ||
          ts.isClassDeclaration(statement) ||
          ts.isEnumDeclaration(statement)
        ) {
          if (statement.name !== undefined) {
            roots.push({
              publicUnit: unit,
              unit,
              declaration: statement,
              symbol: statement.name.text,
            })
          }
        } else if (ts.isVariableStatement(statement)) {
          for (const declaration of statement.declarationList.declarations) {
            if (ts.isIdentifier(declaration.name)) {
              roots.push({ publicUnit: unit, unit, declaration, symbol: declaration.name.text })
            }
          }
        }
      }
      if (
        ts.isExportDeclaration(statement) &&
        statement.exportClause !== undefined &&
        ts.isNamedExports(statement.exportClause)
      ) {
        const target =
          statement.moduleSpecifier === undefined
            ? unit
            : resolveUnit(units, unit.path, literalSpecifier(statement.moduleSpecifier) ?? '')
        if (target === undefined) continue
        for (const element of statement.exportClause.elements) {
          const importedName = element.propertyName?.text ?? element.name.text
          const resolved = resolveNamedDeclaration(units, target, importedName)
          if (resolved !== undefined) {
            roots.push({
              publicUnit: unit,
              unit: resolved.unit,
              declaration: resolved.declaration,
              symbol: element.name.text,
            })
          }
        }
      }
    }
  }
  return roots
}

function declarationTypeNodes(declaration: ts.Declaration): ts.TypeNode[] {
  if (ts.isTypeAliasDeclaration(declaration)) return [declaration.type]
  if (ts.isInterfaceDeclaration(declaration)) {
    return [
      ...(declaration.heritageClauses ?? []).flatMap((clause) => clause.types),
      ...declaration.members.flatMap((member) => {
        if (ts.isCallSignatureDeclaration(member) || ts.isMethodSignature(member)) {
          return [
            ...member.parameters.flatMap((parameter) => (parameter.type ? [parameter.type] : [])),
            ...(member.type ? [member.type] : []),
          ]
        }
        if (ts.isPropertySignature(member) || ts.isIndexSignatureDeclaration(member)) {
          return member.type ? [member.type] : []
        }
        if (ts.isConstructSignatureDeclaration(member)) {
          return [
            ...member.parameters.flatMap((parameter) => (parameter.type ? [parameter.type] : [])),
            ...(member.type ? [member.type] : []),
          ]
        }
        return []
      }),
    ]
  }
  if (ts.isFunctionDeclaration(declaration)) {
    return [
      ...declaration.parameters.flatMap((parameter) => (parameter.type ? [parameter.type] : [])),
      ...(declaration.type ? [declaration.type] : []),
    ]
  }
  if (ts.isVariableDeclaration(declaration)) return declaration.type ? [declaration.type] : []
  if (ts.isClassDeclaration(declaration)) {
    return declaration.members.flatMap((member) => {
      if (ts.isMethodDeclaration(member) || ts.isPropertyDeclaration(member)) {
        return [
          ...('parameters' in member
            ? member.parameters.flatMap((parameter) => (parameter.type ? [parameter.type] : []))
            : []),
          ...(member.type ? [member.type] : []),
        ]
      }
      return []
    })
  }
  return []
}

/**
 * RFC-648: the type-parameter constraints and defaults of a declaration and of its member signatures. A public contract that
 * names a type there (`<Transaction = PersistenceTx>`, `<T extends PersistenceTx>`) carries it as much as a member type does,
 * and the walk over `declarationTypeNodes` never reached them (RFC-648 design gate). Type parameters inside member types (a
 * type literal's methods, function types) are already reached, because the walk descends into every child node.
 */
function typeParameterTypeNodes(declaration: ts.Declaration): ts.TypeNode[] {
  const nodes: ts.TypeNode[] = []
  const collect = (parameters: readonly ts.TypeParameterDeclaration[] | undefined): void => {
    for (const parameter of parameters ?? []) {
      if (parameter.constraint !== undefined) nodes.push(parameter.constraint)
      if (parameter.default !== undefined) nodes.push(parameter.default)
    }
  }
  if (
    ts.isTypeAliasDeclaration(declaration) ||
    ts.isInterfaceDeclaration(declaration) ||
    ts.isFunctionDeclaration(declaration) ||
    ts.isClassDeclaration(declaration)
  )
    collect(declaration.typeParameters)
  if (ts.isInterfaceDeclaration(declaration) || ts.isClassDeclaration(declaration)) {
    for (const member of declaration.members as readonly ts.Node[]) {
      if (
        ts.isMethodSignature(member) ||
        ts.isCallSignatureDeclaration(member) ||
        ts.isConstructSignatureDeclaration(member) ||
        ts.isMethodDeclaration(member)
      )
        collect(member.typeParameters)
    }
  }
  return nodes
}

export function publicSurfaceViolations(units: readonly SourceUnit[]): string[] {
  units = [...units].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  const violations = new Set<string>()
  const declarationIndexes = new Map(units.map((unit) => [unit.path, namedDeclarations(unit)]))
  const bindingIndexes = new Map(units.map((unit) => [unit.path, importBindings(unit)]))
  const visitedDeclarations = new Set<string>()

  for (const unit of units) {
    const location = moduleLocation(unit.path)
    if (location === null || !location.rest.startsWith('public/')) continue
    if (!/^public\/(commands|queries|participants|events|operations|types)$/.test(location.rest)) {
      violations.add(`${canonicalModulePath(unit.path)}: non-exact public entrypoint`)
    }
    for (const statement of unit.source.statements) {
      if (
        ts.isExportDeclaration(statement) &&
        (statement.exportClause === undefined || ts.isNamespaceExport(statement.exportClause))
      ) {
        violations.add(`${canonicalModulePath(unit.path)}: export * is forbidden`)
      }
      if (
        ts.isExportAssignment(statement) ||
        (hasExportModifier(statement) &&
          ts.canHaveModifiers(statement) &&
          (ts
            .getModifiers(statement)
            ?.some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword) ??
            false))
      ) {
        violations.add(`${canonicalModulePath(unit.path)}: default export is forbidden`)
      }
    }
  }

  const visitDeclaration = (
    unit: SourceUnit,
    declaration: ts.Declaration,
    chain: string,
    operationsEntry: boolean,
  ): void => {
    const key = `${unit.path}:${declaration.pos}:${declaration.end}:${operationsEntry ? 'operations' : 'entry'}`
    if (visitedDeclarations.has(key)) return
    visitedDeclarations.add(key)

    const bindings = bindingIndexes.get(unit.path) ?? new Map()
    const localDeclarations = declarationIndexes.get(unit.path) ?? new Map()
    const visitType = (node: ts.Node): void => {
      // RFC-317 T25 —— **确定性派生**的 `typeof` 不算「开放类型」。
      //
      // 本规则禁的是**被擦除 / 无界**的类型穿过 public 合同：any / unknown / object /
      // 函数类型 / mapped / index signature——它们让消费者拿到一个编译期说不出形状的东西。
      // `typeof X` 一般确实属于这一类，但 `z.infer<typeof XSchema>` 不是：它的形状由
      // schema 完全确定，且是本仓 schema 与类型的**单一事实源**写法。
      //
      // 这条豁免是被实测逼出来的：T25 把解析语料扩到 shared 之后，taint 走查第一次能
      // 走进 shared，立刻报出 8 条 TypeQuery。查证发现 shared 的 740 个导出类型别名里
      // **586 个**是 z.infer<typeof …>，裸 typeof **零个**——也就是说不加这条豁免，
      // 规则与「shared 可解析」结构性冲突，而把它们当债务入账等于把用了 586 次的
      // 标准写法记成债，污染账本的含义。
      if (ts.isTypeQueryNode(node) && isDeterministicTypeQuery(node)) return
      if (
        node.kind === ts.SyntaxKind.AnyKeyword ||
        node.kind === ts.SyntaxKind.UnknownKeyword ||
        node.kind === ts.SyntaxKind.ObjectKeyword ||
        (ts.isFunctionTypeNode(node) && !isCallbackParameterType(node)) ||
        ts.isConstructorTypeNode(node) ||
        ts.isTypeQueryNode(node) ||
        (ts.isMappedTypeNode(node) && isOpenMappedType(node)) ||
        ts.isIndexSignatureDeclaration(node)
      ) {
        violations.add(`${chain}: unsafe/open type ${ts.SyntaxKind[node.kind]}`)
      }
      if (ts.isImportTypeNode(node)) {
        const specifier = literalSpecifier(node.argument)
        const qualifierName =
          node.qualifier === undefined
            ? null
            : ts.isIdentifier(node.qualifier)
              ? node.qualifier.text
              : node.qualifier.right.text
        if (operationsEntry && specifier === OPERATION_CONTRACTS) {
          // RFC-552: the operation contract itself — neither debt nor something to descend into.
        } else if (PLATFORM_CONTRACT_INTERFACES.has(`${specifier}#${qualifierName}`)) {
          // RFC-604 rule one: a designated platform contract interface — neither debt nor something to descend into.
        } else if (specifier !== null && FORBIDDEN_TYPE_IMPORT.test(specifier)) {
          violations.add(`${chain}: forbidden type import ${specifier}`)
        } else if (specifier !== null && node.qualifier !== undefined) {
          const target = resolveUnit(units, unit.path, specifier)
          const importedName = ts.isIdentifier(node.qualifier)
            ? node.qualifier.text
            : node.qualifier.right.text
          const resolved = target ? resolveNamedDeclaration(units, target, importedName) : undefined
          if (resolved !== undefined) {
            visitDeclaration(resolved.unit, resolved.declaration, chain, operationsEntry)
          }
        }
      }
      if (ts.isTypeReferenceNode(node)) {
        let rootName = node.typeName
        while (ts.isQualifiedName(rootName)) rootName = rootName.left
        const localName = rootName.text
        const name = ts.isIdentifier(node.typeName) ? node.typeName.text : node.typeName.right.text
        if (FORBIDDEN_TYPE_NAME.has(name) || name === 'Partial') {
          violations.add(`${chain}: forbidden type ${name}`)
        }
        const binding = bindings.get(localName)
        if (binding !== undefined) {
          if (operationsEntry && binding.specifier === OPERATION_CONTRACTS) {
            // RFC-552: the operation contract itself — neither debt nor something to descend into.
          } else if (
            PLATFORM_CONTRACT_INTERFACES.has(
              `${binding.specifier}#${binding.importedName === '*' ? name : binding.importedName}`,
            )
          ) {
            // RFC-604 rule one: a designated platform contract interface — neither debt nor something to descend into.
          } else if (FORBIDDEN_TYPE_IMPORT.test(binding.specifier)) {
            violations.add(
              `${chain}: forbidden type import ${binding.specifier}#${binding.importedName === '*' ? name : binding.importedName}`,
            )
          } else {
            const target = resolveUnit(units, unit.path, binding.specifier)
            const resolved = target
              ? resolveNamedDeclaration(
                  units,
                  target,
                  binding.importedName === '*' ? name : binding.importedName,
                )
              : undefined
            if (resolved !== undefined) {
              visitDeclaration(resolved.unit, resolved.declaration, chain, operationsEntry)
            }
          }
        } else {
          const local = localDeclarations.get(name)
          if (local !== undefined && local !== declaration)
            visitDeclaration(unit, local, chain, operationsEntry)
        }
      }
      ts.forEachChild(node, visitType)
    }
    for (const typeNode of [
      ...declarationTypeNodes(declaration),
      ...typeParameterTypeNodes(declaration),
    ])
      visitType(typeNode)
  }

  // RFC-344 operation entrypoints expose descriptor factories whose invoke functions are deliberately executable; their
  // DTO closure is enforced by versioned exact codecs + catalog self-check, so treating every function member as the old
  // open-public-type debt would reject the operation model by construction. RFC-552 (RFC-294 design §3.2) narrows the
  // exemption to exactly that: inside `public/operations` a descriptor factory is skipped and the operation contract types
  // are allowed, while every other export of the entry (repositories, lifecycle functions, records) is checked like any
  // public type. Filename/export-shape checks above still apply.
  for (const root of publicSurfaceRoots(units)) {
    const operationsEntry = moduleLocation(root.publicUnit.path)?.rest === 'public/operations'
    if (
      operationsEntry &&
      isDescriptorFactory(root.declaration, bindingIndexes.get(root.unit.path) ?? new Map())
    )
      continue
    visitDeclaration(
      root.unit,
      root.declaration,
      `${canonicalModulePath(root.unit.path)}#${root.symbol}`,
      operationsEntry,
    )
  }
  return [...violations].sort()
}

/**
 * RFC-552: a function (declaration, or a const initialised with an arrow / function expression) whose body calls one of
 * the OperationCatalog descriptor builders imported from the platform — it returns descriptors, and their `invoke`
 * members are executable by design (RFC-344).
 */
export function isDescriptorFactory(
  declaration: ts.Declaration,
  bindings: ReadonlyMap<string, ImportBinding>,
): boolean {
  const body = ts.isFunctionDeclaration(declaration)
    ? declaration.body
    : ts.isVariableDeclaration(declaration) &&
        declaration.initializer !== undefined &&
        (ts.isArrowFunction(declaration.initializer) ||
          ts.isFunctionExpression(declaration.initializer))
      ? declaration.initializer.body
      : undefined
  if (body === undefined) return false
  let builds = false
  const visit = (node: ts.Node): void => {
    if (builds) return
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const binding = bindings.get(node.expression.text)
      if (
        binding !== undefined &&
        binding.specifier === DESCRIPTOR_BUILDER_MODULE &&
        DESCRIPTOR_BUILDERS.has(binding.importedName)
      ) {
        builds = true
        return
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(body)
  return builds
}

function typeNames(node: ts.TypeNode | undefined): string[] {
  if (node === undefined) return []
  const names = new Set<string>()
  const visit = (child: ts.Node): void => {
    if (ts.isTypeReferenceNode(child)) {
      names.add(ts.isIdentifier(child.typeName) ? child.typeName.text : child.typeName.right.text)
    }
    ts.forEachChild(child, visit)
  }
  visit(node)
  return [...names]
}

function containsSensitiveTypeName(
  units: readonly SourceUnit[],
  unit: SourceUnit,
  node: ts.TypeNode | undefined,
  seen = new Set<string>(),
): string | undefined {
  if (node === undefined) return undefined
  const direct = typeNames(node).find((name) => SENSITIVE_TYPE.test(name))
  if (direct !== undefined) return direct

  let found: string | undefined
  const visit = (child: ts.Node): void => {
    if (found !== undefined) return
    if (ts.isTypeReferenceNode(child)) {
      const target = declarationForTypeReference(units, unit, child)
      if (target !== undefined) {
        const key = `${target.unit.path}:${target.declaration.pos}`
        if (!seen.has(key)) {
          seen.add(key)
          const declarationNameNode = ts.getNameOfDeclaration(target.declaration)
          const declarationName =
            declarationNameNode !== undefined && ts.isIdentifier(declarationNameNode)
              ? declarationNameNode.text
              : undefined
          if (declarationName !== undefined && SENSITIVE_TYPE.test(declarationName)) {
            found = declarationName
            return
          }
          for (const typeNode of declarationTypeNodes(target.declaration)) {
            found = containsSensitiveTypeName(units, target.unit, typeNode, seen)
            if (found !== undefined) return
          }
        }
      }
    }
    ts.forEachChild(child, visit)
  }
  visit(node)
  return found
}

// These three W0 interfaces accept the caller's transaction; they do not mint
// authorization. Require their actual method-only declarations, not just an
// InTx name, so a private brand or data-bearing capability remains sensitive.
const TRANSACTION_PORT_DECLARATIONS: Readonly<Record<string, string>> = {
  'modules/task-execution/application/ports/runSelection.ts': 'RunSelectionParticipantInTx',
  'modules/task-execution/application/ports/taskMountKeys.ts': 'TaskMountKeysReaderInTx',
  'modules/task-execution/application/ports/taskExecutionGenerations.ts':
    'TaskExecutionGenerationsParticipantInTx',
}

function isReviewedTransactionPort(unit: SourceUnit, declaration: ts.Declaration): boolean {
  return (
    ts.isInterfaceDeclaration(declaration) &&
    TRANSACTION_PORT_DECLARATIONS[unit.path.replace(BACKEND_PREFIX, '')] ===
      declaration.name.text &&
    !declaration.heritageClauses?.length &&
    declaration.members.length > 0 &&
    declaration.members.every(
      (member) =>
        ts.isMethodSignature(member) &&
        member.parameters.length > 0 &&
        ts.isIdentifier(member.parameters[0]!.name) &&
        member.parameters[0]!.name.text === 'tx' &&
        member.parameters[0]!.type !== undefined &&
        /^(?:PersistenceTx|Tx)$/.test(member.parameters[0]!.type!.getText(unit.source)),
    )
  )
}

function sensitiveIdentityNameInternal(
  units: readonly SourceUnit[],
  unit: SourceUnit,
  node: ts.TypeNode | undefined,
  seen: Set<string>,
  declCache: Map<string, string | null>,
): { readonly value: string | undefined; readonly hitCycle: boolean } {
  if (node === undefined) return { value: undefined, hitCycle: false }
  if (ts.isTypeReferenceNode(node)) {
    const name = ts.isIdentifier(node.typeName) ? node.typeName.text : node.typeName.right.text
    const target = declarationForTypeReference(units, unit, node)
    let sawCycle = false
    if (target !== undefined) {
      if (isReviewedTransactionPort(target.unit, target.declaration)) {
        return { value: undefined, hitCycle: false }
      }
      const key = `${target.unit.path}:${target.declaration.pos}`
      if (declCache.has(key)) {
        const cached = declCache.get(key) ?? undefined
        if (cached !== undefined) return { value: cached, hitCycle: false }
      } else {
        if (seen.has(key)) {
          sawCycle = true
        } else {
          seen.add(key)
          try {
            const declarationNameNode = ts.getNameOfDeclaration(target.declaration)
            const declarationName =
              declarationNameNode !== undefined && ts.isIdentifier(declarationNameNode)
                ? declarationNameNode.text
                : undefined
            if (declarationName !== undefined && SENSITIVE_TYPE.test(declarationName)) {
              if (ts.isTypeAliasDeclaration(target.declaration)) {
                const underlying = sensitiveIdentityNameInternal(
                  units,
                  target.unit,
                  target.declaration.type,
                  seen,
                  declCache,
                )
                if (underlying.value !== undefined) {
                  declCache.set(key, underlying.value)
                  return { value: underlying.value, hitCycle: false }
                }
                if (!underlying.hitCycle) declCache.set(key, declarationName)
                return { value: declarationName, hitCycle: false }
              }
              declCache.set(key, declarationName)
              return { value: declarationName, hitCycle: false }
            }
            if (ts.isTypeAliasDeclaration(target.declaration)) {
              const aliasResult = sensitiveIdentityNameInternal(
                units,
                target.unit,
                target.declaration.type,
                seen,
                declCache,
              )
              if (aliasResult.value !== undefined) {
                declCache.set(key, aliasResult.value)
                return { value: aliasResult.value, hitCycle: false }
              }
              if (aliasResult.hitCycle) {
                sawCycle = true
              } else {
                declCache.set(key, null)
              }
            } else {
              declCache.set(key, null)
            }
          } finally {
            seen.delete(key)
          }
        }
      }
      if (ts.isTypeAliasDeclaration(target.declaration)) {
        for (const argument of node.typeArguments ?? []) {
          const sensitive = sensitiveIdentityNameInternal(units, unit, argument, seen, declCache)
          if (sensitive.value !== undefined) return { value: sensitive.value, hitCycle: false }
          if (sensitive.hitCycle) sawCycle = true
        }
        return { value: undefined, hitCycle: sawCycle }
      }
    }
    if (SENSITIVE_TYPE.test(name)) return { value: name, hitCycle: false }
    for (const argument of node.typeArguments ?? []) {
      const sensitive = sensitiveIdentityNameInternal(units, unit, argument, seen, declCache)
      if (sensitive.value !== undefined) return { value: sensitive.value, hitCycle: false }
      if (sensitive.hitCycle) sawCycle = true
    }
    return { value: undefined, hitCycle: sawCycle }
  }
  if (ts.isParenthesizedTypeNode(node) || ts.isTypeOperatorNode(node)) {
    return sensitiveIdentityNameInternal(units, unit, node.type, seen, declCache)
  }
  if (ts.isUnionTypeNode(node) || ts.isIntersectionTypeNode(node)) {
    let sawCycle = false
    for (const member of node.types) {
      const sensitive = sensitiveIdentityNameInternal(units, unit, member, seen, declCache)
      if (sensitive.value !== undefined) return { value: sensitive.value, hitCycle: false }
      if (sensitive.hitCycle) sawCycle = true
    }
    return { value: undefined, hitCycle: sawCycle }
  }
  return { value: undefined, hitCycle: false }
}

function sensitiveIdentityName(
  units: readonly SourceUnit[],
  unit: SourceUnit,
  node: ts.TypeNode | undefined,
  seen = new Set<string>(),
): string | undefined {
  let declCache = declarationSensitiveCache.get(units)
  if (declCache === undefined) {
    declCache = new Map()
    declarationSensitiveCache.set(units, declCache)
  }
  return sensitiveIdentityNameInternal(units, unit, node, seen, declCache).value
}

function isRuntimeFunctionLike(node: ts.Node): node is ts.FunctionLikeDeclaration {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node) ||
    ts.isConstructorDeclaration(node)
  )
}

function enclosingFunction(node: ts.Node): ts.FunctionLikeDeclaration | undefined {
  let current: ts.Node | undefined = node.parent
  while (current !== undefined) {
    if (isRuntimeFunctionLike(current)) return current
    current = current.parent
  }
  return undefined
}

function functionName(node: ts.FunctionLikeDeclaration): string | undefined {
  if ('name' in node && node.name !== undefined && ts.isIdentifier(node.name)) return node.name.text
  return undefined
}

function functionReturnType(node: ts.FunctionLikeDeclaration): ts.TypeNode | undefined {
  return 'type' in node ? node.type : undefined
}

export function capabilityForgeViolations(units: readonly SourceUnit[]): string[] {
  const violations = new Set<string>()
  const sensitiveOwners = new Map<string, string>()
  const authorizedFactories = new Map<string, Set<ts.FunctionLikeDeclaration>>()

  for (const unit of units) {
    const location = moduleLocation(unit.path)
    if (location === null) continue
    const uniqueSymbols = new Set<string>()
    for (const statement of unit.source.statements) {
      if (ts.isVariableStatement(statement)) {
        for (const declaration of statement.declarationList.declarations) {
          if (
            ts.isIdentifier(declaration.name) &&
            declaration.type !== undefined &&
            declaration.type.getText(unit.source) === 'unique symbol'
          ) {
            uniqueSymbols.add(declaration.name.text)
          }
        }
      }
    }
    for (const statement of unit.source.statements) {
      const entrypoint = /^public\/([^/]+)$/.exec(location.rest)?.[1]
      if (
        (ts.isTypeAliasDeclaration(statement) || ts.isInterfaceDeclaration(statement)) &&
        SENSITIVE_TYPE.test(statement.name.text) &&
        (entrypoint === 'participants' ||
          // RFC-363 implements the RFC-362 ports in their declared owner files.
          // Apply the same brand/factory/registry rules to these private port
          // declarations instead of treating their owner as an external forger.
          (location.context === 'source-control' &&
            location.rest === 'application/ports/repositoryLaunch' &&
            (statement.name.text === 'RepositoryLaunchSnapshotInTx' ||
              statement.name.text === 'RepositoryPreparationEffectCapability')) ||
          (location.context === 'task-execution' &&
            location.rest === 'application/ports/workspaceLaunch' &&
            statement.name.text === 'WorkspaceReadCapability') ||
          // RFC-480 moved the task-ownership capabilities out of public/participants (no other
          // module named them) into the domain file that holds their brands and their one factory
          // each; the same brand/readonly/factory/registry rules keep applying there.
          // RFC-724 moved the terminal-maintenance claim there too (its last outside consumer, source-control's workspace
          // maintenance port, is gone); its brand and its one factory are in the same file.
          // RFC-736: the ownership token followed them; no other module names it either.
          (location.context === 'task-execution' &&
            location.rest === 'domain/ownership' &&
            (statement.name.text === 'WorkerIdentity' ||
              statement.name.text === 'OwnershipToken' ||
              statement.name.text === 'OwnedTaskTx' ||
              statement.name.text === 'TerminalMaintenanceClaim')))
      ) {
        const key = `${location.context}:${statement.name.text}`
        sensitiveOwners.set(key, unit.path)
        const text = statement.getText(unit.source)
        const branded = [...uniqueSymbols].some((brand) => text.includes(`[${brand}]`))
        if (!branded)
          violations.add(
            `${canonicalModulePath(unit.path)}#${statement.name.text}: missing private brand`,
          )
        if (!/\bReadonly\s*</.test(text) && !/\breadonly\b/.test(text)) {
          violations.add(`${canonicalModulePath(unit.path)}#${statement.name.text}: not readonly`)
        }
      }
    }
  }

  for (const unit of units) {
    const location = moduleLocation(unit.path)
    const entrypoint = location === null ? undefined : /^public\/([^/]+)$/.exec(location.rest)?.[1]
    if (entrypoint !== 'events' && entrypoint !== 'types') continue
    const declarations: ts.Declaration[] = []
    for (const statement of unit.source.statements) {
      if (
        hasExportModifier(statement) &&
        (ts.isTypeAliasDeclaration(statement) || ts.isInterfaceDeclaration(statement))
      ) {
        declarations.push(statement)
      } else if (
        ts.isExportDeclaration(statement) &&
        statement.exportClause !== undefined &&
        ts.isNamedExports(statement.exportClause)
      ) {
        const target =
          statement.moduleSpecifier === undefined
            ? unit
            : resolveUnit(units, unit.path, literalSpecifier(statement.moduleSpecifier) ?? '')
        if (target === undefined) continue
        for (const element of statement.exportClause.elements) {
          const resolved = resolveNamedDeclaration(
            units,
            target,
            element.propertyName?.text ?? element.name.text,
          )
          if (resolved !== undefined) declarations.push(resolved.declaration)
        }
      }
    }
    for (const declaration of declarations) {
      const sensitive = declarationTypeNodes(declaration)
        .map((node) => containsSensitiveTypeName(units, unit, node))
        .find((name) => name !== undefined)
      if (sensitive !== undefined) {
        violations.add(
          `${canonicalModulePath(unit.path)}: ${sensitive} leaks through public/${entrypoint}`,
        )
      }
    }
  }

  for (const unit of units) {
    const location = moduleLocation(unit.path)
    if (location === null) continue
    const visitFactories = (node: ts.Node): void => {
      if (isRuntimeFunctionLike(node)) {
        const sensitive = sensitiveIdentityName(units, unit, functionReturnType(node))
        const name = functionName(node)
        if (sensitive !== undefined && name !== undefined && /^(?:create|mint)/.test(name)) {
          const ownerKey = `${location.context}:${sensitive}`
          if (!sensitiveOwners.has(ownerKey)) {
            violations.add(
              `${canonicalModulePath(unit.path)}#${name}: factory is outside capability owner`,
            )
          } else {
            const factories = authorizedFactories.get(ownerKey) ?? new Set()
            factories.add(node)
            authorizedFactories.set(ownerKey, factories)
            const body = node.body?.getText(unit.source) ?? ''
            if (!body.includes('Object.freeze')) {
              violations.add(
                `${canonicalModulePath(unit.path)}#${name}: factory does not freeze capability`,
              )
            }
            if (!/\bnew\s+Weak(?:Map|Set)\b/.test(unit.text)) {
              violations.add(
                `${canonicalModulePath(unit.path)}#${name}: no private runtime registry`,
              )
            }
          }
        }
      }
      ts.forEachChild(node, visitFactories)
    }
    visitFactories(unit.source)
  }

  for (const [ownerKey, path] of sensitiveOwners) {
    const factories = authorizedFactories.get(ownerKey)
    if (factories === undefined || factories.size === 0) {
      violations.add(
        `${canonicalModulePath(path)}#${ownerKey.split(':')[1]}: missing owner factory`,
      )
    } else if (factories.size > 1) {
      violations.add(
        `${canonicalModulePath(path)}#${ownerKey.split(':')[1]}: multiple owner factories`,
      )
    }
  }

  for (const unit of units) {
    const location = moduleLocation(unit.path)
    if (location === null) continue
    const sensitiveVariables = new Set<string>()
    const isAuthorized = (node: ts.Node, sensitive: string): boolean => {
      const fn = enclosingFunction(node)
      return (
        fn !== undefined &&
        (authorizedFactories.get(`${location.context}:${sensitive}`)?.has(fn) ?? false)
      )
    }
    const rootIdentifier = (expression: ts.Expression): ts.Identifier | undefined => {
      let current = expression
      while (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current)) {
        current = current.expression
      }
      return ts.isIdentifier(current) ? current : undefined
    }
    const visit = (node: ts.Node): void => {
      if (ts.isVariableDeclaration(node) || ts.isParameter(node)) {
        const initializerType =
          ts.isVariableDeclaration(node) &&
          node.initializer !== undefined &&
          (ts.isAsExpression(node.initializer) ||
            ts.isTypeAssertionExpression(node.initializer) ||
            ts.isSatisfiesExpression(node.initializer))
            ? node.initializer.type
            : undefined
        const sensitive =
          sensitiveIdentityName(units, unit, node.type) ??
          sensitiveIdentityName(units, unit, initializerType)
        if (sensitive !== undefined && ts.isIdentifier(node.name)) {
          sensitiveVariables.add(node.name.text)
          if (
            ts.isVariableDeclaration(node) &&
            node.initializer !== undefined &&
            (ts.isObjectLiteralExpression(node.initializer) ||
              (ts.isCallExpression(node.initializer) &&
                ts.isPropertyAccessExpression(node.initializer.expression) &&
                node.initializer.expression.expression.getText(unit.source) === 'JSON' &&
                node.initializer.expression.name.text === 'parse')) &&
            !isAuthorized(node, sensitive)
          ) {
            violations.add(
              `${canonicalModulePath(unit.path)}: constructs ${sensitive} outside owner factory`,
            )
          }
        }
      }
      if (
        ts.isAsExpression(node) ||
        ts.isTypeAssertionExpression(node) ||
        ts.isSatisfiesExpression(node)
      ) {
        const sensitive = sensitiveIdentityName(units, unit, node.type)
        if (sensitive !== undefined && !isAuthorized(node, sensitive)) {
          violations.add(
            `${canonicalModulePath(unit.path)}: casts/rewraps ${sensitive} outside owner factory`,
          )
        }
      }
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        const root = rootIdentifier(node.left)
        if (root !== undefined && sensitiveVariables.has(root.text) && node.left !== root) {
          violations.add(`${canonicalModulePath(unit.path)}: mutates sensitive ${root.text}`)
        }
      }
      if (ts.isDeleteExpression(node)) {
        const root = rootIdentifier(node.expression)
        if (root !== undefined && sensitiveVariables.has(root.text)) {
          violations.add(`${canonicalModulePath(unit.path)}: deletes from sensitive ${root.text}`)
        }
      }
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.expression.getText(unit.source) === 'JSON' &&
        node.expression.name.text === 'stringify' &&
        node.arguments.some(
          (argument) => ts.isIdentifier(argument) && sensitiveVariables.has(argument.text),
        )
      ) {
        violations.add(
          `${canonicalModulePath(unit.path)}: serializes sensitive capability/authority`,
        )
      }
      ts.forEachChild(node, visit)
    }
    visit(unit.source)
  }
  return [...violations].sort()
}

function declarationForTypeReference(
  units: readonly SourceUnit[],
  unit: SourceUnit,
  node: ts.TypeReferenceNode,
): { unit: SourceUnit; declaration: ts.Declaration } | undefined {
  let rootName = node.typeName
  while (ts.isQualifiedName(rootName)) rootName = rootName.left
  const localName = rootName.text
  const referencedName = ts.isIdentifier(node.typeName)
    ? node.typeName.text
    : node.typeName.right.text
  const binding = importBindings(unit).get(localName)
  if (binding !== undefined) {
    const target = resolveUnit(units, unit.path, binding.specifier)
    return target === undefined
      ? undefined
      : resolveNamedDeclaration(
          units,
          target,
          binding.importedName === '*' ? referencedName : binding.importedName,
        )
  }
  return resolveNamedDeclaration(units, unit, referencedName)
}
