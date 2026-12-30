// RFC-719 (RFC-294 S21 step 1) — the decidable exit gate of "platform 去业务词汇第二轮".
//
// Why this exists: S21 wrote its exit gate as "platform 不出现资源种类与业务原因的字面量", which no scan can decide —
// about 80 % of platform's business literals are frozen migration history and schema contracts. RFC-719 narrows it to
// the three directories S21 named, where platform must keep mechanism only, and moves out what was there (the API docs'
// `tasks` row and REST example, the WebSocket revocation reasons, development-automation's inbound files living in
// `infrastructure/`, the cross-owner `collaboration.*` compatibility ids). This guard locks five things:
// ① vocabulary (AST, exactly the files of `platform/operations`, `platform/websocket`, `platform/mcp` and, since RFC-721,
//    `platform/http` and `platform/errors`): no code literal
//    (string literals and template parts — so literal types and quoted object keys — import specifiers excluded) and
//    no declared name (variables, functions, classes, interfaces, type aliases, enums and their members, properties,
//    object keys, methods, parameters, binding names) holds a word of the hand-written vocabulary below, an owner's
//    revocation reason, or an `/api/<segment>` path other than the transport's `/api/mcp`. Comments are not scanned
//    (S18 and RFC-317 precedent: rationale is prose) — except that `apiDocs.ts` no longer carries the `tasks` comment.
//    Allowed, with the reason beside each: `agent-workflow`, `mcp`, `authority-changed` / `authority.changed`.
// ② the vocabulary covers every resource of the shared permission matrix and every MCP resource kind (self-check).
// ③ moved, no forwarding: `revalidation.ts` declares no reason union and exports only the four mechanism types;
//    `connections.ts` forwards no reason type; `RevocationReason` is declared nowhere; each owner's trigger label is
//    spelled once, in its owner's composition, and every revocation call passes a trigger (bootstrap's exact calls);
//    a route and a route ref are declared in a module's `inbound/http/`, an MCP tool in its `inbound/mcp/`, and nowhere
//    else (RFC-734, which moved the last six files; until then the rule only looked below `infrastructure/`, which
//    development-automation's had left with RFC-719); what is registered without a declaration is the three places named
//    below. No inbound file imports a composition (the graph-design routes' handle is an application port now — RFC-436's
//    prerequisite — and must stay one).
// ④ operation id prefixes: every registered prefix is spelled only under its owner (`operationIdPrefixes.ts`); the
//    identity oracle checks the composed catalog against the same registry at runtime.
// ⑤ negative and neutral fixtures for ①–④.
//
// Coverage (C12): ① reads exactly the 43 files of the five directories (exact witness below); ③④ scan every source
// file of `packages/backend/src` (corpus floor 3000).
//
// RFC-721 (RFC-294 W9-C2 step 1, exit gate G1) extends ① to `platform/http` and `platform/errors`: S21 handed their five
// business leftovers to W9-C2 (the task mount exemption, the multipart launch parser and its `task-multipart-*` codes,
// the node-run transition refusal and the account error special cases, the stale helper's resource union, the
// quarantined-skill error), and RFC-721 returned each to its owner. The vocabulary gains `user access` (identity-access's
// account error and its kinds were the handler's and the pipeline's special case; no resource kind spells it).
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import ts from 'typescript'
import { MATRIX_RESOURCES } from '@agent-workflow/shared'
import { backendUnits, sourceUnit, type SourceUnit } from './census'
import { prefixOwnerProblems } from './operationIdPrefixes'

const REPO = resolve(import.meta.dir, '..', '..', '..', '..')
const SRC = 'packages/backend/src/'

/** The three directories S21 named and the two RFC-721 added, file by file (a new file must be added here, and so be read). */
const SCOPE: Readonly<Record<string, readonly string[]>> = {
  'platform/operations': [
    'apiDocs',
    'boundOperationInvoker',
    'catalog',
    'codecs',
    'contracts',
    'definitions',
    'invoke',
    'zodJsonSchema',
  ],
  'platform/websocket': [
    'broadcaster',
    'connections',
    'ports',
    'registry',
    'revalidation',
    'server',
  ],
  'platform/mcp': [
    'operationBindings',
    'operationClient',
    'resourceSchemas',
    'server',
    'tools',
    'watch',
  ],
  // RFC-721: the error contract's two directories. RFC-734 adds `requestLog` and `unmatchedRequest`, two steps of the
  // request pipeline that were in `server.ts`. RFC-743 adds `endpointRoute`: a route registered by its shared contract.
  // RFC-746 adds `nulText`, the check every route's texts go through.
  'platform/http': [
    'deleteConfirm',
    'deleteSnapshot',
    'endpointRoute',
    'errorResponse',
    'errorStatus',
    'executionAvailability',
    'jsonDocument',
    'nulText',
    'operationRoute',
    'plantuml',
    'publicOrigin',
    'requestLog',
    'requestParsing',
    'requestPrincipal',
    'routeRegistry',
    'unmatchedRequest',
    'verifiedBodyLimit',
  ],
  // RFC-294 AC-17 (2026-12-22) adds `errorCode`: the code of any failure, whatever it was about. RFC-739 adds `errorText`:
  // what any failure says.
  'platform/errors': [
    'databaseMaintenance',
    'domainErrors',
    'errorCategory',
    'errorCode',
    'errorText',
    'publicError',
  ],
}
const SCOPE_FILES = Object.entries(SCOPE).flatMap(([dir, names]) =>
  names.map((name) => `${SRC}${dir}/${name}.ts`),
)

// ---------------------------------------------------------------------------
// ① vocabulary

/**
 * Hand-written: the resource kinds (plural and singular), the business nouns S21 lists, as token sequences
 * (`-`, `_`, `.`, `:`, `/`, spaces and camelCase split a text into tokens; a sequence matches consecutive tokens).
 */
export const VOCABULARY: readonly string[] = [
  'agent',
  'agents',
  'skill',
  'skills',
  'mcps',
  'plugin',
  'plugins',
  'workflow',
  'workflows',
  'workgroup',
  'workgroups',
  'capability template',
  'capability templates',
  'task',
  'tasks',
  'scheduled task',
  'scheduled tasks',
  'repo',
  'repos',
  'repo group',
  'repo groups',
  'repository',
  'repositories',
  'memory',
  'memories',
  'employee',
  'employees',
  'employee case',
  'digital employee',
  'fusion',
  'fusions',
  'node run',
  'node runs',
  'review',
  'reviews',
  'clarify',
  'question',
  'questions',
  'mission',
  'missions',
  'intent',
  'intents',
  'webhook',
  'webhooks',
  // RFC-721: identity-access's account error (`UserAccessError`, its kind set) — the special case the handler and the
  // operation pipeline carried.
  'user access',
]
/** The revocation labels the owners define (identity-access's four, resource-catalog's, collaboration's) and the three
 * labels RFC-719 deleted because nothing produced them. Exact match. */
export const OWNER_REASONS: readonly string[] = [
  'session-revoked',
  'sessions-revoked-bulk',
  'pat-revoked',
  'bootstrap-completed',
  'resource-acl-changed',
  'task-members-changed',
  'identity-deleted',
  'user-patched',
  'user-disabled',
]
/**
 * Allowed spellings that contain no vocabulary word but read like one, and why they are not business vocabulary:
 * - `agent-workflow` / `AGENT_WORKFLOW_*`: the product and server name (`platform/mcp/server.ts` SERVER_INFO, the
 *   client snippets) and the installation's environment names — neutralised before tokenizing (`agent` would match);
 * - `mcp`: the transport itself (`mcps`, the resource kind, stays in the vocabulary);
 * - `authority-changed` / `authority.changed`: the transport's own account fence and its control frame (RFC-719 design
 *   §0.3; RFC-671 already treats `authority` as transport vocabulary) — not in `OWNER_REASONS`;
 * - `in-memory` / `inMemory` / `IN_MEMORY`: a mechanism word (an in-process store or registry) — neutralised before
 *   tokenizing (`memory` alone, the resource kind, stays in the vocabulary; implementation gate finding 1).
 */
const NEUTRAL = [
  /@?agent[-_ ]workflow/gi,
  /AGENT_WORKFLOW_[A-Z0-9_]+/g,
  /(?<![A-Za-z])[Ii]n[-_ ]?[Mm]emory(?![a-z])/g,
  /(?<![A-Za-z0-9])IN_MEMORY(?![A-Z0-9])/g,
]
const TRANSPORT_SEGMENT = 'mcp'

function tokens(text: string): string[] {
  let neutral = text
  for (const pattern of NEUTRAL) neutral = neutral.replace(pattern, ' ')
  return neutral
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 0)
}
const SEQUENCES = VOCABULARY.map((entry) => entry.split(' '))
/** The first vocabulary sequence the text holds, joined with `-`; null if none. */
export function vocabularyWord(text: string): string | null {
  const words = tokens(text)
  for (const sequence of SEQUENCES)
    for (let at = 0; at + sequence.length <= words.length; at++)
      if (sequence.every((token, offset) => words[at + offset] === token)) return sequence.join('-')
  return null
}
/** `/api/<segment>` other than the transport's own `/api/mcp`. */
function businessApiPath(text: string): string | null {
  for (const match of text.matchAll(/\/api\/([^/?#\s'"`]+)/g))
    if (match[1] !== TRANSPORT_SEGMENT) return match[0]
  return null
}

/** The name a declaration or an object key introduces, if it is an identifier (or a string / numeric key). */
function declaredName(node: ts.Node): string | null {
  const named =
    ts.isVariableDeclaration(node) ||
    ts.isFunctionDeclaration(node) ||
    ts.isClassDeclaration(node) ||
    ts.isInterfaceDeclaration(node) ||
    ts.isTypeAliasDeclaration(node) ||
    ts.isEnumDeclaration(node) ||
    ts.isEnumMember(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isMethodSignature(node) ||
    ts.isPropertyDeclaration(node) ||
    ts.isPropertySignature(node) ||
    ts.isPropertyAssignment(node) ||
    ts.isShorthandPropertyAssignment(node) ||
    ts.isParameter(node) ||
    ts.isBindingElement(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node) ||
    ts.isTypeParameterDeclaration(node)
  if (!named) return null
  const name = (node as { readonly name?: ts.Node }).name
  return name !== undefined && ts.isIdentifier(name) ? name.text : null
}

/** ①: every vocabulary hit of a file's code literals and declared names, as `<path>:<line> <position> '<text>' (<why>)`. */
export function vocabularyFindings(units: readonly SourceUnit[]): string[] {
  const findings: string[] = []
  for (const unit of units) {
    const line = (node: ts.Node) =>
      unit.source.getLineAndCharacterOfPosition(node.getStart(unit.source)).line + 1
    const visit = (node: ts.Node): void => {
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier !== undefined
      ) {
        // Module specifiers are paths, not vocabulary (and platform importing a module is another guard's business);
        // the imported and exported names are still declared names.
        // The clause itself is visited (a default import's name hangs on it), then its children.
        if (ts.isImportDeclaration(node)) {
          if (node.importClause !== undefined) visit(node.importClause)
        } else node.exportClause?.forEachChild(visit)
        return
      }
      if (
        ts.isStringLiteral(node) ||
        ts.isNoSubstitutionTemplateLiteral(node) ||
        ts.isTemplateHead(node) ||
        ts.isTemplateMiddle(node) ||
        ts.isTemplateTail(node)
      ) {
        const text = node.text
        const at = `${unit.path}:${line(node)} literal ${JSON.stringify(text)}`
        if (OWNER_REASONS.includes(text)) findings.push(`${at} (owner reason)`)
        const word = vocabularyWord(text)
        if (word !== null) findings.push(`${at} (${word})`)
        const path = businessApiPath(text)
        if (path !== null) findings.push(`${at} (${path})`)
      }
      const name = declaredName(node)
      if (name !== null) {
        const word = vocabularyWord(name)
        if (word !== null) findings.push(`${unit.path}:${line(node)} name ${name} (${word})`)
      }
      // Import and export names: the local name, the imported name of an aliased specifier, a default import's name and a
      // namespace import's name (implementation gate nit 3: the last two were not scanned).
      const importNames: string[] = []
      if (ts.isImportSpecifier(node) || ts.isExportSpecifier(node)) {
        importNames.push(node.name.text)
        if (node.propertyName !== undefined) importNames.push(node.propertyName.text)
      }
      if (ts.isImportClause(node) && node.name !== undefined) importNames.push(node.name.text)
      if (ts.isNamespaceImport(node)) importNames.push(node.name.text)
      for (const importName of importNames) {
        const word = vocabularyWord(importName)
        if (word !== null) findings.push(`${unit.path}:${line(node)} name ${importName} (${word})`)
      }
      node.forEachChild(visit)
    }
    visit(unit.source)
  }
  return [...new Set(findings)].sort()
}

const units = backendUnits(REPO)
const byPath = new Map(units.map((unit) => [unit.path, unit]))
const unitAt = (path: string): SourceUnit => {
  const unit = byPath.get(path)
  if (unit === undefined) throw new Error(`missing ${path}`)
  return unit
}

describe('RFC-719 ① the five platform directories hold mechanism only', () => {
  test('corpus: every backend source file; the five directories are exactly the listed 43 files', () => {
    expect(units.length).toBeGreaterThanOrEqual(3000)
    for (const dir of Object.keys(SCOPE))
      expect([
        dir,
        units
          .filter((unit) => unit.path.startsWith(`${SRC}${dir}/`))
          .map((unit) => unit.path)
          .sort(),
      ]).toEqual([dir, SCOPE_FILES.filter((path) => path.startsWith(`${SRC}${dir}/`)).sort()])
    expect(SCOPE_FILES.length).toBe(43)
  })

  test('no vocabulary word, owner reason or business /api/ path in a code literal or a declared name', () => {
    expect(vocabularyFindings(SCOPE_FILES.map(unitAt))).toEqual([])
  })

  test('apiDocs.ts no longer explains a `tasks` special case (comments included)', () => {
    const text = unitAt(`${SRC}platform/operations/apiDocs.ts`).text
    expect(apiDocsTasksComment(text)).toEqual([])
  })
})

/** The removed `tasks` branch's comment, or any mention of the MCP kind constant it named. */
export function apiDocsTasksComment(text: string): string[] {
  return ['`tasks`', 'MCP_RESOURCE_KINDS'].filter((needle) => text.includes(needle))
}

describe('RFC-719 ② the vocabulary covers the permission matrix and the MCP resource kinds', () => {
  test('every MATRIX_RESOURCES entry and every MCP kind of the RFC-672 fixture is a vocabulary word', () => {
    const fixture = JSON.parse(
      readFileSync(
        resolve(REPO, 'packages/backend/tests/fixtures/rfc672-mcp-surface.json'),
        'utf8',
      ),
    ) as { readonly kinds: ReadonlyArray<{ readonly kind: string }> }
    const names = [...MATRIX_RESOURCES, ...fixture.kinds.map((entry) => entry.kind)]
    expect(names.length).toBeGreaterThanOrEqual(22)
    expect(names.filter((name) => vocabularyWord(name) === null)).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// ③ moved, no forwarding

/** Exported names of a file (declarations and `export { … }` / `export type { … }`). */
function exportedNames(unit: SourceUnit): string[] {
  const names: string[] = []
  for (const statement of unit.source.statements) {
    if (ts.isExportDeclaration(statement) && statement.exportClause !== undefined)
      if (ts.isNamedExports(statement.exportClause))
        for (const element of statement.exportClause.elements) names.push(element.name.text)
    const exported =
      ts.canHaveModifiers(statement) &&
      (ts.getModifiers(statement)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false)
    if (!exported) continue
    if (ts.isVariableStatement(statement))
      for (const declaration of statement.declarationList.declarations)
        if (ts.isIdentifier(declaration.name)) names.push(declaration.name.text)
    if (
      (ts.isFunctionDeclaration(statement) ||
        ts.isClassDeclaration(statement) ||
        ts.isInterfaceDeclaration(statement) ||
        ts.isTypeAliasDeclaration(statement)) &&
      statement.name !== undefined
    )
      names.push(statement.name.text)
  }
  return names.sort()
}

/** Type aliases that are a union of string literal types (a reason vocabulary), anywhere in a file. */
function literalUnions(unit: SourceUnit): string[] {
  const found: string[] = []
  const visit = (node: ts.Node): void => {
    if (
      ts.isTypeAliasDeclaration(node) &&
      ts.isUnionTypeNode(node.type) &&
      node.type.types.some(
        (member) => ts.isLiteralTypeNode(member) && ts.isStringLiteral(member.literal),
      )
    )
      found.push(`${unit.path}: type ${node.name.text}`)
    node.forEachChild(visit)
  }
  visit(unit.source)
  return found
}

/** Declarations or references of the retired reason type anywhere. */
function retiredReasonType(units: readonly SourceUnit[]): string[] {
  const found = new Set<string>()
  for (const unit of units) {
    const visit = (node: ts.Node): void => {
      if (ts.isIdentifier(node) && node.text === 'RevocationReason')
        found.add(`${unit.path}: RevocationReason`)
      node.forEachChild(visit)
    }
    visit(unit.source)
  }
  return [...found].sort()
}

/** Where each owner's revocation label is spelled as a code literal. */
function reasonSites(units: readonly SourceUnit[], reasons: readonly string[]): string[] {
  const sites: string[] = []
  for (const unit of units) {
    const visit = (node: ts.Node): void => {
      if (
        (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
        reasons.includes(node.text)
      )
        sites.push(`${node.text} ${unit.path}`)
      node.forEachChild(visit)
    }
    visit(unit.source)
  }
  return sites.sort()
}

/** Every `.revoked(…)` / `.revokedAndWait(…)` call outside the transport, as `<path>: <callee>(<argument text>)`. */
function revocationCalls(units: readonly SourceUnit[]): string[] {
  const calls: string[] = []
  for (const unit of units) {
    if (unit.path.startsWith(`${SRC}platform/websocket/`)) continue
    const visit = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        ['revoked', 'revokedAndWait'].includes(node.expression.name.text)
      )
        calls.push(
          `${unit.path}: ${node.expression.name.text}(${node.arguments
            .map((argument) => argument.getText(unit.source).replace(/\s+/g, ' '))
            .join(', ')})`,
        )
      node.forEachChild(visit)
    }
    visit(unit.source)
  }
  return calls.sort()
}

/** What declares a route, a route ref or an MCP tool, and the one folder of a module's `inbound/` each belongs to. */
const BINDINGS: Readonly<Record<string, 'http' | 'mcp'>> = {
  registerRoute: 'http',
  registerOperationRoute: 'http',
  registerEndpointRoute: 'http',
  httpOperationRef: 'http',
  defineMcpTool: 'mcp',
  mcpToolsByName: 'mcp',
}
/** The platform's files that define those functions, on top of one another. */
const BINDING_MECHANISMS = new Set(
  [
    'http/endpointRoute',
    'http/operationRoute',
    'http/routeRegistry',
    'mcp/tools',
    'operations/catalog',
  ].map((name) => `${SRC}platform/${name}.ts`),
)

/** Files that name one of those functions (a call, an alias, a member of a namespace) outside its folder. */
function bindingsOutsideInbound(units: readonly SourceUnit[]): string[] {
  const found: string[] = []
  for (const unit of units) {
    if (BINDING_MECHANISMS.has(unit.path)) continue
    const folder = /^packages\/backend\/src\/modules\/[a-z0-9-]+\/inbound\/(http|mcp)\//.exec(
      unit.path,
    )?.[1]
    const visit = (node: ts.Node): void => {
      if (
        ts.isIdentifier(node) &&
        Object.hasOwn(BINDINGS, node.text) &&
        BINDINGS[node.text] !== folder
      )
        found.push(`${unit.path}: ${node.text}`)
      node.forEachChild(visit)
    }
    visit(unit.source)
  }
  return [...new Set(found)].sort()
}

const REGISTERING = [
  'all',
  'delete',
  'get',
  'mount',
  'on',
  'options',
  'patch',
  'post',
  'put',
  'route',
]

/** `deps.app`, `{ app }`, `routes`: an application the file received under another type, or none. */
const APPLICATION_NAME = /(?:^|\.)(?:app|application|router|routes)$/i

/**
 * What is registered on a Hono application itself, without a declaration: `<path>: <method>(<first argument>)`. The
 * application is known by its declaration in the file: a name typed `Hono`, or one that holds a `new Hono()`. Where the
 * file does not say so, the call tells: a path of its own, and a handler or an application's usual name.
 */
function rawRegistrations(units: readonly SourceUnit[]): string[] {
  const found: string[] = []
  for (const unit of units) {
    const applications = new Set<string>()
    const collect = (node: ts.Node): void => {
      if (
        (ts.isParameter(node) || ts.isVariableDeclaration(node)) &&
        ts.isIdentifier(node.name) &&
        (/^Hono\b/.test(node.type?.getText(unit.source) ?? '') ||
          /^new Hono\b/.test(node.initializer?.getText(unit.source) ?? ''))
      )
        applications.add(node.name.text)
      node.forEachChild(collect)
    }
    collect(unit.source)
    const byItsForm = (receiver: string, [path, ...rest]: readonly ts.Expression[]): boolean =>
      path !== undefined &&
      ts.isStringLiteralLike(path) &&
      /^[/*]/.test(path.text) &&
      rest.length > 0 &&
      (APPLICATION_NAME.test(receiver) ||
        rest.some((argument) => ts.isArrowFunction(argument) || ts.isFunctionExpression(argument)))
    const visit = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        REGISTERING.includes(node.expression.name.text) &&
        (applications.has(node.expression.expression.getText(unit.source)) ||
          byItsForm(node.expression.expression.getText(unit.source), node.arguments))
      )
        found.push(
          `${unit.path}: ${node.expression.name.text}(${node.arguments[0]?.getText(unit.source)})`,
        )
      node.forEachChild(visit)
    }
    visit(unit.source)
  }
  return found.sort()
}

/**
 * Inbound files that import a composition (their own module's or another's), as `<path> -> <specifier>`. RFC-719 moved
 * development-automation's graph-design binding into `inbound/` only after its dependency became an application port
 * (RFC-436's prerequisite); an inbound binding that takes the composed handle type again would put it back behind the
 * composition. Type-only imports count: the edge is the point.
 */
function inboundCompositionImports(units: readonly SourceUnit[]): string[] {
  const found: string[] = []
  const composition = /(?:^|\/)composition(?:\/|$)/
  for (const unit of units) {
    if (!/^packages\/backend\/src\/modules\/[a-z0-9-]+\/inbound\//.test(unit.path)) continue
    // Every import form (implementation gate nit 2): statements, `import('…')` in a type, a dynamic `import('…')` call and
    // `import x = require('…')`.
    const visit = (node: ts.Node): void => {
      let specifier: string | undefined
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier !== undefined &&
        ts.isStringLiteral(node.moduleSpecifier)
      )
        specifier = node.moduleSpecifier.text
      else if (
        ts.isImportTypeNode(node) &&
        ts.isLiteralTypeNode(node.argument) &&
        ts.isStringLiteral(node.argument.literal)
      )
        specifier = node.argument.literal.text
      else if (
        ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        node.arguments[0] !== undefined &&
        ts.isStringLiteralLike(node.arguments[0])
      )
        specifier = node.arguments[0].text
      else if (
        ts.isImportEqualsDeclaration(node) &&
        ts.isExternalModuleReference(node.moduleReference) &&
        ts.isStringLiteral(node.moduleReference.expression)
      )
        specifier = node.moduleReference.expression.text
      if (specifier !== undefined && composition.test(specifier))
        found.push(`${unit.path} -> ${specifier}`)
      node.forEachChild(visit)
    }
    visit(unit.source)
  }
  return found.sort()
}

/** The two modules whose bindings stood below `infrastructure/`. */
const MOVED_BINDINGS = ['development-automation', 'runtime-management']

/** Source files still under their old `infrastructure/{http,mcp}` (files, not folders: a working tree can keep an empty
 * folder after a move, a checkout never has one). */
export function oldInboundDirectoryFiles(paths: Iterable<string>): string[] {
  return [...paths]
    .filter((path) =>
      MOVED_BINDINGS.some((module) =>
        ['infrastructure/http/', 'infrastructure/mcp/'].some((dir) =>
          path.startsWith(`${SRC}modules/${module}/${dir}`),
        ),
      ),
    )
    .sort()
}

describe('RFC-719 ③ moved, no forwarding', () => {
  test('revalidation.ts exports the four mechanism types and declares no reason union; nothing names RevocationReason', () => {
    const revalidation = unitAt(`${SRC}platform/websocket/revalidation.ts`)
    expect(exportedNames(revalidation)).toEqual([
      'RevalidationNotice',
      'RevalidationTarget',
      'RevalidationTrigger',
      'WebSocketRevalidation',
    ])
    // The reason vocabulary lived in these two files (`RevocationReason` and its forwarding export). Other mechanism
    // unions of the transport stay (e.g. `ports.ts` `WebSocketAccountVerdict`, the account fence's own verdicts).
    expect(
      ['revalidation', 'connections'].flatMap((name) =>
        literalUnions(unitAt(`${SRC}platform/websocket/${name}.ts`)),
      ),
    ).toEqual([])
    expect(exportedNames(unitAt(`${SRC}platform/websocket/connections.ts`))).not.toContain(
      'RevocationReason',
    )
    expect(retiredReasonType(units)).toEqual([])
  })

  test('each owner label is spelled once, in its owner’s composition; every revocation passes a trigger', () => {
    expect(reasonSites(units, OWNER_REASONS.slice(4))).toEqual([
      `resource-acl-changed ${SRC}modules/resource-catalog/composition/resourceAcl.ts`,
      `task-members-changed ${SRC}modules/collaboration/composition.ts`,
    ])
    expect(revocationCalls(units)).toEqual([
      `${SRC}bootstrap/daemonApplication.ts: revoked(RESOURCE_ACL_REVALIDATION)`,
      `${SRC}bootstrap/daemonApplication.ts: revoked({ reason })`,
      `${SRC}bootstrap/daemonApplication.ts: revokedAndWait(TASK_MEMBERS_REVALIDATION)`,
      `${SRC}bootstrap/daemonModules/scheduledTasks.ts: revoked(RESOURCE_ACL_REVALIDATION)`,
    ])
  })

  test('a route and a ref are declared in inbound/http/, a tool in inbound/mcp/, and nowhere else', () => {
    for (const file of [
      'development-automation/inbound/http/graphDesignRoutes.ts',
      'development-automation/inbound/http/operationRefs.ts',
      'development-automation/inbound/mcp/graphLimitationTools.ts',
      'development-automation/application/ports/graphDesignRoutes.ts',
      'runtime-management/inbound/http/runtimeRoutes.ts',
      'runtime-management/inbound/http/runtimesRoutes.ts',
    ])
      expect([file, byPath.has(`${SRC}modules/${file}`)]).toEqual([file, true])
    expect(oldInboundDirectoryFiles(byPath.keys())).toEqual([])
    expect(bindingsOutsideInbound(units)).toEqual([])
    // The route registry itself, the MCP transport's endpoint and the embedded page.
    expect(rawRegistrations(units)).toEqual([
      `${SRC}bootstrap/httpApplication.ts: get('*')`,
      `${SRC}platform/http/routeRegistry.ts: on(meta.method)`,
      `${SRC}platform/mcp/server.ts: all('/api/mcp')`,
    ])
    expect(inboundCompositionImports(units)).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// ④ operation id prefixes

/** Files that still spell the prefix route-derived ids had before RFC-734, whole or before a joined rest. */
const oldPrefixSites = (units: readonly SourceUnit[]): string[] =>
  units.filter(({ source }) => source.text.includes('legacy-http')).map(({ path }) => path)

describe('RFC-719 ④ every operation id prefix is spelled only under its registered owner', () => {
  test('real corpus', () => {
    expect(
      prefixOwnerProblems(
        units.map((unit) => ({ path: unit.path.slice(SRC.length), source: unit.source })),
      ),
    ).toEqual([])
    expect(oldPrefixSites(units)).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// ⑤ negative and neutral fixtures

const fabricated = (path: string, text: string): SourceUnit => sourceUnit(`${SRC}${path}`, text)

describe('RFC-719 ⑤ the predicates catch forged violations and stay quiet on neutral spellings', () => {
  test('① vocabulary: every forged leak is caught', () => {
    const leaks = [
      "const r = 'tasks'",
      'const p = `tasks:${verb}`',
      'const c = `curl ${base}/api/tasks`',
      "if (reason === 'resource-acl-changed') send()",
      "type R = 'task-members-changed' | 'x'",
      'const taskVerbs = []',
      "const kinds = { 'repo-groups': 1 }",
      'const rows = { tasks: 1 }',
      'interface A { readonly workflowId: string }',
      'function f(agentId: string) {}',
      'class FusionPanel {}',
      "const l = 'sessions-revoked-bulk'",
      "const e = '/api/development-designs/:id'",
      'const { nodeRunId } = input',
      // Implementation gate nit 3: import and export names.
      "import { taskList } from './x'",
      "import { a as taskVerbs } from './x'",
      "import { tasks as a } from './x'",
      'const a = 1\nexport { a as workflowRows }',
      "import tasks from './x'",
      "import * as memories from './x'",
      // `memory` alone is the resource kind; only the `in-memory` spelling is a mechanism word.
      "const kind = 'memory'",
      'const memoryStore = new Map()',
      // RFC-721: the five business leftovers of `platform/http` / `platform/errors`, as they were spelled.
      "if (!(err instanceof Error) || err.name !== 'UserAccessError') return false",
      'function isUserAccessError(err: unknown) {}',
      "const USER_ACCESS_KINDS = new Set(['validation'])",
      "return err.code === 'illegal-node-run-transition'",
      'function isIllegalNodeRunTransition(err: unknown) {}',
      "throw new ValidationError('task-multipart-invalid', m)",
      "export const EXEMPT_MOUNTS = new Set(['*', '/api/mcp', '/api/tasks/:id'])",
      "function f(resource: 'agent' | 'repo_group') {}",
      'export class SkillQuarantinedError extends DomainError {}',
      "super('skill-quarantined', m, 'conflict')",
    ]
    for (const text of leaks)
      expect([
        text,
        vocabularyFindings([fabricated('platform/operations/x.ts', text)]).length > 0,
      ]).toEqual([text, true])
  })

  test('① vocabulary: neutral spellings and comments stay quiet', () => {
    const neutral = [
      "const SERVER_INFO = { name: 'agent-workflow', version: '1' }",
      "const endpoint = '/api/mcp'",
      'const url = `${base}/api/mcp`',
      '// tasks and workflows are documented by their owners\nconst x = 1',
      "const frame = { type: 'authority.changed' }",
      "const trigger = { reason: 'authority-changed' }",
      'const home = process.env.AGENT_WORKFLOW_HOME',
      "import { x } from '@/modules/x/tasks'",
      "const transport = 'mcp'",
      // Implementation gate finding 1: `in-memory` is a mechanism word (design §0.6).
      "const store = 'in-memory'",
      'const inMemoryConnections = new Set()',
      'class InMemoryRegistry {}',
      'const IN_MEMORY_LIMIT = 64',
      "const label = 'in memory'",
      // RFC-721: the error contract's mechanism stays quiet.
      'if (err instanceof DomainError) return c.json(err.toPayload(), httpStatusOf(err))',
      "const fallback = { ok: false, code: 'internal-error', message: 'internal server error' }",
      "const FOREIGN_KIND_CATEGORIES = new Set(['conflict', 'not-found'])",
      'export function staleConflictError(resource: string, message: string) {}',
      "registerRouteMiddleware(app, path, handler, { exactPathReason: 'a gate, not an endpoint' })",
      "const accessDenied = 'forbidden'",
    ]
    for (const text of neutral)
      expect([text, vocabularyFindings([fabricated('platform/websocket/x.ts', text)])]).toEqual([
        text,
        [],
      ])
    expect(apiDocsTasksComment('// the matrix rows are derived\nconst x = 1')).toEqual([])
    expect(
      apiDocsTasksComment(
        '// `tasks` is not in MCP_RESOURCE_KINDS (its verbs have dedicated tools)',
      ),
    ).toEqual(['`tasks`', 'MCP_RESOURCE_KINDS'])
  })

  test('③ moved: a reason union, a forwarded reason type, a string revocation and an infrastructure ref are caught', () => {
    expect(
      literalUnions(
        fabricated('platform/websocket/revalidation.ts', "export type Why = 'a' | 'b'\n"),
      ),
    ).toEqual([`${SRC}platform/websocket/revalidation.ts: type Why`])
    expect(
      literalUnions(fabricated('platform/websocket/revalidation.ts', 'type T = { a: 1 } | null\n')),
    ).toEqual([])
    expect(
      retiredReasonType([
        fabricated(
          'platform/websocket/connections.ts',
          "import type { RevocationReason } from './revalidation'\nexport type { RevocationReason }\n",
        ),
      ]),
    ).toEqual([`${SRC}platform/websocket/connections.ts: RevocationReason`])
    expect(
      reasonSites(
        [
          fabricated(
            'platform/websocket/connections.ts',
            "if (x === 'resource-acl-changed') y()\n",
          ),
          fabricated(
            'modules/collaboration/composition.ts',
            "const t = { reason: 'task-members-changed' }\n",
          ),
        ],
        OWNER_REASONS.slice(4),
      ),
    ).toEqual([
      `resource-acl-changed ${SRC}platform/websocket/connections.ts`,
      `task-members-changed ${SRC}modules/collaboration/composition.ts`,
    ])
    expect(
      revocationCalls([
        fabricated(
          'bootstrap/x.ts',
          "port.revoked('resource-acl-changed')\nport.revokedAndWait(T)\n",
        ),
        fabricated('platform/websocket/connections.ts', "revalidation.revoked('x')\n"),
      ]),
    ).toEqual([
      `${SRC}bootstrap/x.ts: revoked('resource-acl-changed')`,
      `${SRC}bootstrap/x.ts: revokedAndWait(T)`,
    ])
    expect(
      bindingsOutsideInbound([
        fabricated(
          'modules/development-automation/infrastructure/http/graphDesignRoutes.ts',
          'registerRoute(app, meta, handler)\n',
        ),
        fabricated('modules/memory/infrastructure/mcp/tools.ts', 'defineMcpTool({})\n'),
        fabricated(
          'modules/runtime-management/infrastructure/http/runtimeRoutes.ts',
          'registerRoute(a, b, c)\n',
        ),
        // RFC-734 design gate: a composition file registered a route and nothing was red.
        fabricated(
          'modules/runtime-management/composition/runtimeRoutes.ts',
          'registerRoute(a, b, c)\n',
        ),
        // RFC-743: a route registered by its shared contract is a route like any other.
        fabricated(
          'modules/workspace-insight/composition/narrativeRoutes.ts',
          'registerEndpointRoute(app, contract)(meta, handler)\n',
        ),
        fabricated(
          'modules/workspace-insight/inbound/http/narrativeRoutes.ts',
          'registerEndpointRoute(app, contract)(meta, handler)\n',
        ),
        fabricated('platform/http/health.ts', 'registerOperationRoute(a, b, c)\n'),
        fabricated('modules/memory/inbound/http/operationRefs.ts', 'httpOperationRef({})\n'),
        fabricated('modules/memory/inbound/mcp/tools.ts', 'defineMcpTool({})\n'),
        fabricated('platform/http/routeRegistry.ts', 'registerRoute(a, b, c)\n'),
        // Directly in inbound/ (where three modules' files stood until RFC-734), and in the other folder of it.
        fabricated('modules/intent/inbound/intentSessionRoutes.ts', 'registerRoute(a, b, c)\n'),
        fabricated('modules/intent/inbound/mcp/tools.ts', 'registerRoute(a, b, c)\n'),
        fabricated('modules/intent/inbound/http/tools.ts', 'defineMcpTool({})\n'),
        fabricated(
          'bootstrap/alias.ts',
          "import { registerRoute as declare } from '@/platform/http/routeRegistry'\ndeclare(a, b, c)\n",
        ),
        fabricated(
          'bootstrap/namespace.ts',
          "import * as registry from '@/platform/http/routeRegistry'\nregistry.registerRoute(a, b, c)\n",
        ),
      ]),
    ).toEqual([
      `${SRC}bootstrap/alias.ts: registerRoute`,
      `${SRC}bootstrap/namespace.ts: registerRoute`,
      `${SRC}modules/development-automation/infrastructure/http/graphDesignRoutes.ts: registerRoute`,
      `${SRC}modules/intent/inbound/http/tools.ts: defineMcpTool`,
      `${SRC}modules/intent/inbound/intentSessionRoutes.ts: registerRoute`,
      `${SRC}modules/intent/inbound/mcp/tools.ts: registerRoute`,
      `${SRC}modules/memory/infrastructure/mcp/tools.ts: defineMcpTool`,
      `${SRC}modules/runtime-management/composition/runtimeRoutes.ts: registerRoute`,
      `${SRC}modules/runtime-management/infrastructure/http/runtimeRoutes.ts: registerRoute`,
      `${SRC}modules/workspace-insight/composition/narrativeRoutes.ts: registerEndpointRoute`,
      `${SRC}platform/http/health.ts: registerOperationRoute`,
    ])
    expect(
      rawRegistrations([
        fabricated(
          'modules/memory/composition.ts',
          "export function mount(web: Hono<Env>) { web.get('/api/memories', handler) }\n",
        ),
        fabricated('bootstrap/x.ts', "const app = new Hono()\napp.post('/debug', handler)\n"),
        fabricated('platform/x.ts', "api.post('/uploads', body)\nnew Map().get('/api/x')\n"),
        // RFC-734 implementation gate: an application the file does not type.
        fabricated(
          'modules/memory/infrastructure/a.ts',
          "export function mount({ app }: Deps) { app.get('/api/a', handler) }\n",
        ),
        fabricated('modules/memory/infrastructure/b.ts', "deps.app.all('/b', handler)\n"),
        fabricated(
          'modules/memory/infrastructure/c.ts',
          "export function mount(web: MountedApplication) { web.get('/api/c', () => null) }\n",
        ),
        fabricated('modules/memory/infrastructure/d.ts', "platform.get('/v3/capabilities')\n"),
      ]),
    ).toEqual([
      `${SRC}bootstrap/x.ts: post('/debug')`,
      `${SRC}modules/memory/composition.ts: get('/api/memories')`,
      `${SRC}modules/memory/infrastructure/a.ts: get('/api/a')`,
      `${SRC}modules/memory/infrastructure/b.ts: all('/b')`,
      `${SRC}modules/memory/infrastructure/c.ts: get('/api/c')`,
    ])
    expect(
      inboundCompositionImports([
        fabricated(
          'modules/development-automation/inbound/http/graphDesignRoutes.ts',
          "import type { GraphDevelopment } from '../../composition/graphDevelopment'\n",
        ),
        fabricated(
          'modules/memory/inbound/http/x.ts',
          "import { y } from '@/modules/memory/composition'\n",
        ),
        fabricated(
          'modules/memory/inbound/http/z.ts',
          "import { w } from '../../application/ports/w'\n",
        ),
        fabricated('modules/memory/composition/q.ts', "import { v } from '../composition'\n"),
        // Implementation gate nit 2: every import form.
        fabricated(
          'modules/memory/inbound/http/t.ts',
          "let g: import('../../composition/graph').Graph\n",
        ),
        fabricated(
          'modules/memory/inbound/http/d.ts',
          "const m = await import('../../composition')\n",
        ),
        fabricated(
          'modules/memory/inbound/http/r.ts',
          "import c = require('../../composition/c')\n",
        ),
      ]),
    ).toEqual([
      `${SRC}modules/development-automation/inbound/http/graphDesignRoutes.ts -> ../../composition/graphDevelopment`,
      `${SRC}modules/memory/inbound/http/d.ts -> ../../composition`,
      `${SRC}modules/memory/inbound/http/r.ts -> ../../composition/c`,
      `${SRC}modules/memory/inbound/http/t.ts -> ../../composition/graph`,
      `${SRC}modules/memory/inbound/http/x.ts -> @/modules/memory/composition`,
    ])
    // Implementation gate nit 3: a file left under the old directories is caught; other modules' are not.
    expect(
      oldInboundDirectoryFiles([
        `${SRC}modules/development-automation/infrastructure/http/graphDesignRoutes.ts`,
        `${SRC}modules/development-automation/infrastructure/mcp/tools.ts`,
        `${SRC}modules/development-automation/infrastructure/persistence/rows.ts`,
        `${SRC}modules/runtime-management/infrastructure/http/runtimeRoutes.ts`,
        `${SRC}modules/memory/infrastructure/http/client.ts`,
      ]),
    ).toEqual([
      `${SRC}modules/development-automation/infrastructure/http/graphDesignRoutes.ts`,
      `${SRC}modules/development-automation/infrastructure/mcp/tools.ts`,
      `${SRC}modules/runtime-management/infrastructure/http/runtimeRoutes.ts`,
    ])
  })

  test('④ prefixes: a cross-owner id, an unregistered prefix and a foreign minting template are caught', () => {
    const parse = (path: string, text: string) => ({
      path,
      source: ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true),
    })
    expect(
      prefixOwnerProblems([
        parse(
          'modules/task-execution/inbound/http/operationRefs.ts',
          "httpOperationRef({ id: 'collaboration.get-workgroup-room.v1', method: 'GET', path: '/x' })\n",
        ),
        parse(
          'modules/memory/inbound/http/operationRefs.ts',
          "httpOperationRef({ id: 'memo.list-memories.v1', method: 'GET', path: '/x' })\n",
        ),
        parse('modules/memory/application/x.ts', 'const id = `http.${verb}.v1`\n'),
        parse('bootstrap/y.ts', "const id = 'resource-catalog.apply-package.v1'\n"),
        // RFC-734: a module names no route-derived id, not even as an alias (RFC-346 allowed that for four of them).
        parse(
          'modules/system-operations/public/operations.ts',
          "const aliases = [{ alias: operationId('http.post-backup.v1') }]\n",
        ),
        parse(
          'modules/development-automation/application/configOperations.ts',
          'const prefix = `identity-access`\nconst id = `${prefix}.list-${noun}.v1`\n',
        ),
      ]),
    ).toEqual([
      "bootstrap/y.ts:1 spells 'resource-catalog.apply-package.v1' (prefix owned by modules/resource-catalog)",
      "modules/development-automation/application/configOperations.ts:2 mints 'identity-access.…' (prefix owned by modules/identity-access)",
      "modules/memory/application/x.ts:1 mints 'http.…' (prefix owned by platform/operations)",
      "modules/memory/inbound/http/operationRefs.ts:1 declares 'memo.list-memories.v1' (unregistered prefix 'memo')",
      "modules/system-operations/public/operations.ts:1 spells 'http.post-backup.v1' (prefix owned by platform/operations)",
      "modules/task-execution/inbound/http/operationRefs.ts:1 spells 'collaboration.get-workgroup-room.v1' (prefix owned by modules/collaboration)",
    ])
    expect(
      prefixOwnerProblems([
        parse(
          'modules/development-automation/application/configOperations.ts',
          'const prefix = `development-automation`\nconst id = `${prefix}.list-${noun}.v1`\n',
        ),
        parse('platform/operations/catalog.ts', 'const id = `http.${verb}-${stem}.v1`\n'),
        parse('modules/task-execution/domain/events.ts', "const type = 'task.created.v1'\n"),
      ]),
    ).toEqual([])
    const old = [
      fabricated('modules/memory/a.ts', "const id = 'legacy-http.get-memories.v1'\n"),
      fabricated('modules/memory/b.ts', "const id = 'legacy-http.' + verb + '.v1'\n"),
      fabricated('modules/memory/c.ts', "const id = 'http.get-memories.v1'\n"),
    ]
    expect(oldPrefixSites(old)).toEqual(old.slice(0, 2).map(({ path }) => path))
  })
})
