// RFC-719 (RFC-294 S21) — who owns an operation id prefix.
//
// An operation id reads `<prefix>.<verb-subject>.v<major>` (`platform/operations/catalog.ts` OPERATION_ID_PATTERN calls
// the prefix the bounded context). Every prefix belongs to exactly one declaring owner: a module, or — for the ids the
// platform mints itself — the platform directory that mints them. Used by the RFC-719 guard (static: where each id is
// spelled) and by the RFC-719 identity oracle (runtime: every id the composed catalog declares has a registered prefix).
import ts from 'typescript'

/** prefix → owner directory below `packages/backend/src/` (a map: one owner per prefix by construction). */
export const OPERATION_ID_PREFIXES: Readonly<Record<string, string>> = Object.freeze({
  // A module's own name (only the prefixes some id uses: the oracle checks the registry against the catalog).
  collaboration: 'modules/collaboration',
  'development-automation': 'modules/development-automation',
  'identity-access': 'modules/identity-access',
  'knowledge-evolution': 'modules/knowledge-evolution',
  memory: 'modules/memory',
  'resource-catalog': 'modules/resource-catalog',
  'source-control': 'modules/source-control',
  'system-operations': 'modules/system-operations',
  'task-execution': 'modules/task-execution',
  // Prefixes a module owns besides its name: resource-catalog's per-kind catalogs (descriptors), integration's
  // schedules and development-automation's templates (compatibility ids, prefixes kept from RFC-670).
  'agent-catalog': 'modules/resource-catalog',
  'mcp-catalog': 'modules/resource-catalog',
  'plugin-catalog': 'modules/resource-catalog',
  'skill-catalog': 'modules/resource-catalog',
  'workflow-catalog': 'modules/resource-catalog',
  'workgroup-catalog': 'modules/resource-catalog',
  'scheduled-task': 'modules/integration',
  'capability-catalog': 'modules/development-automation',
  // Minted by the platform: the route-derived ids of routes no owner names (`declareHttpOperation`), and the MCP
  // transport's two local operations.
  'legacy-http': 'platform/operations',
  mcp: 'platform/mcp',
})

const ID_SHAPE = /^([a-z][a-z0-9-]*)\.[a-z][a-z0-9-]*\.v[1-9][0-9]*$/
const TEMPLATE_HEAD = /^([a-z][a-z0-9-]*)\./

/** Same-file `const <name> = '<text>'` (or a template without substitutions), for template heads built from them. */
function literalConstants(source: ts.SourceFile): ReadonlyMap<string, string | null> {
  const found = new Map<string, string | null>()
  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer !== undefined &&
      (ts.isStringLiteral(node.initializer) ||
        ts.isNoSubstitutionTemplateLiteral(node.initializer)) &&
      ts.isVariableDeclarationList(node.parent) &&
      (node.parent.flags & ts.NodeFlags.Const) !== 0
    ) {
      // A name bound twice to different texts is ambiguous: neither binding is used.
      const previous = found.get(node.name.text)
      found.set(
        node.name.text,
        previous !== undefined && previous !== node.initializer.text ? null : node.initializer.text,
      )
    }
    node.forEachChild(visit)
  }
  visit(source)
  return found
}

/**
 * The prefix a template literal mints: its head's (`` `legacy-http.${…}.v1` ``), or — when the template starts with a
 * substitution (`` `${prefix}.list-${…}.v1` ``) — the text of the same-file constant it names. Null when neither is
 * static (the runtime half of the rule still checks the composed catalog).
 */
function templatePrefix(
  node: ts.TemplateExpression,
  constants: ReadonlyMap<string, string | null>,
): string | null {
  const head = TEMPLATE_HEAD.exec(node.head.text)?.[1]
  if (head !== undefined) return head
  const first = node.templateSpans[0]
  if (
    node.head.text === '' &&
    first !== undefined &&
    ts.isIdentifier(first.expression) &&
    first.literal.text.startsWith('.')
  ) {
    const text = constants.get(first.expression.text)
    if (typeof text === 'string' && /^[a-z][a-z0-9-]*$/.test(text)) return text
  }
  return null
}

export function operationIdPrefix(id: string): string | null {
  return ID_SHAPE.exec(id)?.[1] ?? null
}

/** The owner directory of a source path below `packages/backend/src/` (`modules/<m>` or `platform/<dir>`). */
export function ownerOf(srcRelativePath: string): string {
  const parts = srcRelativePath.split('/')
  return parts[0] === 'modules' || parts[0] === 'platform'
    ? `${parts[0]}/${parts[1]}`
    : (parts[0] ?? '')
}

/**
 * Static rule over source files (paths below `packages/backend/src/`):
 * ① every id-shaped string literal whose prefix is registered is spelled under that prefix's owner — except an alias
 *    declaration's own id (`alias: operationId('legacy-http.…')`): RFC-346 keeps a retired route-derived id as an alias
 *    of the owner's descriptor, and the alias id is the platform's derivation by definition;
 * ② every template literal that starts an id with a registered prefix (`` `legacy-http.${…}.v1` ``, or
 *    `` `${prefix}.list-${…}.v1` `` with `const prefix = 'development-automation'` in the same file) does too;
 * ③ every route-declared compatibility id (`httpOperationRef({ id })`) has a registered prefix.
 */
export function prefixOwnerProblems(
  files: ReadonlyArray<{ readonly path: string; readonly source: ts.SourceFile }>,
): string[] {
  const problems: string[] = []
  for (const { path, source } of files) {
    const owner = ownerOf(path)
    const constants = literalConstants(source)
    const line = (node: ts.Node) =>
      source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1
    const visit = (node: ts.Node): void => {
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
        const prefix = operationIdPrefix(node.text)
        const registered = prefix === null ? undefined : OPERATION_ID_PREFIXES[prefix]
        const aliasId =
          prefix === 'legacy-http' &&
          ts.isCallExpression(node.parent) &&
          ts.isPropertyAssignment(node.parent.parent) &&
          node.parent.parent.name.getText(source) === 'alias'
        if (registered !== undefined && registered !== owner && !aliasId)
          problems.push(
            `${path}:${line(node)} spells '${node.text}' (prefix owned by ${registered})`,
          )
        if (
          prefix !== null &&
          registered === undefined &&
          ts.isPropertyAssignment(node.parent) &&
          node.parent.name.getText(source) === 'id' &&
          ts.isObjectLiteralExpression(node.parent.parent) &&
          ts.isCallExpression(node.parent.parent.parent) &&
          node.parent.parent.parent.expression.getText(source) === 'httpOperationRef'
        )
          problems.push(
            `${path}:${line(node)} declares '${node.text}' (unregistered prefix '${prefix}')`,
          )
      }
      if (
        ts.isTemplateExpression(node) &&
        /\.v[1-9][0-9]*$/.test(node.templateSpans.at(-1)?.literal.text ?? '')
      ) {
        const prefix = templatePrefix(node, constants)
        const registered = prefix === null ? undefined : OPERATION_ID_PREFIXES[prefix]
        if (registered !== undefined && registered !== owner)
          problems.push(`${path}:${line(node)} mints '${prefix}.…' (prefix owned by ${registered})`)
      }
      node.forEachChild(visit)
    }
    visit(source)
  }
  return problems.sort()
}
