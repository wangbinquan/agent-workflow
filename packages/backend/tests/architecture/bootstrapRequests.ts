// RFC-734 (RFC-733 design §1.1): `bootstrap/` only assembles. It hands a request on and reads nothing of it (method, URL,
// headers, body), and it builds no answer. Such a step belongs to `platform/http`, to the inbound HTTP of the module that
// owns the decision or, while the database moves to another provider, to system-operations.
//
// So a request, or the Hono context that carries one, has one use here: it is an argument of a call. What is called belongs
// to a module or to the platform, or is an application's `fetch`, or is bootstrap's own and takes the request as what it
// is. Every other use is reported. So is a parameter that describes a part of a request (`{ method: string }`,
// `Pick<Request, 'url'>`): a function of that kind can be handed over without a request ever appearing here by its type.
//
// Decided by type, so neither the variable's name nor a missing annotation makes a difference. The scan of the real tree
// runs in `rfc629-shared-program-guards.test.ts`, which has the backend program and its checker; the negative controls
// are in `rfc734-bootstrap-requests.test.ts`, one for each form.
import ts from 'typescript'

/** Hono's context carries the request (`c.req`) and builds the answers (`c.json`, `c.text`, `c.body`, …). */
const HONO_TYPES = new Set(['Context', 'HonoRequest'])
const REQUEST_TYPES = new Set(['Request', 'BunRequest'])
/** `new Response(stream).text()` reads a stream (a child's output); that response never leaves the expression. */
const BODY_READERS = new Set(['text', 'json', 'arrayBuffer', 'bytes', 'blob', 'formData'])
const CHOICES = new Set([
  ts.SyntaxKind.QuestionQuestionToken,
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.AmpersandAmpersandToken,
])

const declaredIn = (symbol: ts.Symbol | undefined, file: (name: string) => boolean): boolean =>
  (symbol?.declarations ?? []).some((declaration) => file(declaration.getSourceFile().fileName))
/** A library's declaration: a type of the repository that only shares the name does not count. */
const inLibrary = (name: string): boolean => name.endsWith('.d.ts')
const inHono = (name: string): boolean => inLibrary(name) && name.includes('/hono/')
const inBootstrap = (name: string): boolean => name.includes('/src/bootstrap/')

/** The expression with what stands around it and leaves it the same value: parentheses, assertions, a choice of two. */
function whole(node: ts.Node): ts.Node {
  const outer = node.parent
  return ts.isParenthesizedExpression(outer) ||
    ts.isAsExpression(outer) ||
    ts.isSatisfiesExpression(outer) ||
    ts.isNonNullExpression(outer) ||
    ts.isTypeAssertionExpression(outer) ||
    (ts.isConditionalExpression(outer) && outer.condition !== node) ||
    (ts.isBinaryExpression(outer) && CHOICES.has(outer.operatorToken.kind))
    ? whole(outer)
    : node
}

/** A value is taken here. An identifier may also name a declaration, a member or a type; what stands in parentheses and
 * what an assignment assigns is looked at itself. */
function takesValue(node: ts.Node): node is ts.Expression {
  if (!ts.isExpression(node) || ts.isPartOfTypeNode(node)) return false
  if (ts.isParenthesizedExpression(node)) return false
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken)
    return false
  if (!ts.isIdentifier(node) || ts.isShorthandPropertyAssignment(node.parent)) return true
  const { name, propertyName } = node.parent as { name?: ts.Node; propertyName?: ts.Node }
  return (
    name !== node &&
    propertyName !== node &&
    !ts.isImportClause(node.parent) &&
    !ts.isExportSpecifier(node.parent)
  )
}

const isAccess = (
  node: ts.Node,
): node is ts.PropertyAccessExpression | ts.ElementAccessExpression =>
  ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)

/** Every place of `source` that does more with a request than hand it on, or builds a response, as its source text. */
export function requestDecisions(source: ts.SourceFile, checker: ts.TypeChecker): string[] {
  const found = new Set<ts.Node>()
  const requestSymbol = checker
    .getSymbolsInScope(source, ts.SymbolFlags.Interface)
    .find((symbol) => symbol.name === 'Request' && declaredIn(symbol, inLibrary))
  const request = requestSymbol && checker.getDeclaredTypeOfSymbol(requestSymbol)
  const requestMembers = new Set(request?.getProperties().map((member) => member.name))

  /** The type itself, one of its parts, its bound or one of its ancestors. */
  const isKindOf = (type: ts.Type, known: (symbol: ts.Symbol) => boolean): boolean => {
    if (type.isUnionOrIntersection()) return type.types.some((part) => isKindOf(part, known))
    if (type.flags & ts.TypeFlags.TypeParameter) {
      const constraint = checker.getBaseConstraintOfType(type)
      return constraint !== undefined && constraint !== type && isKindOf(constraint, known)
    }
    const symbol = type.getSymbol()
    if (symbol === undefined || known(symbol)) return symbol !== undefined
    const declared = checker.getDeclaredTypeOfSymbol(symbol)
    return (
      declared.isClassOrInterface() &&
      checker.getBaseTypes(declared).some((base) => isKindOf(base, known))
    )
  }
  const isRequestType = (type: ts.Type): boolean =>
    isKindOf(
      type,
      (symbol) =>
        (REQUEST_TYPES.has(symbol.name) && declaredIn(symbol, inLibrary)) ||
        (HONO_TYPES.has(symbol.name) && declaredIn(symbol, inHono)),
    )
  const isAnswerType = (type: ts.Type): boolean =>
    isKindOf(
      type,
      (symbol) =>
        (symbol.name === 'Response' && declaredIn(symbol, inLibrary)) ||
        (symbol.name === 'HTTPException' && declaredIn(symbol, inHono)),
    )

  /** Nothing but members of a request (a lone `signal` is any cancellation), or a context by its `req`. */
  const describesRequest = (type: ts.Type): boolean => {
    const plain = checker.getNonNullableType(checker.getBaseConstraintOfType(type) ?? type)
    if (isRequestType(plain) || plain.flags & (ts.TypeFlags.Any | ts.TypeFlags.Never)) return false
    const members = plain.getProperties().map((member) => member.name)
    return (
      members.includes('req') ||
      (request !== undefined &&
        members.some((member) => member !== 'signal') &&
        members.every((member) => requestMembers.has(member)) &&
        checker.isTypeAssignableTo(request, plain))
    )
  }

  const isHandedOn = (node: ts.Node): boolean => {
    const call = node.parent
    if (!ts.isCallExpression(call)) return false
    const index = call.arguments.indexOf(node as ts.Expression)
    const signature = index < 0 ? undefined : checker.getResolvedSignature(call)
    const file = signature?.declaration?.getSourceFile().fileName
    if (signature === undefined || file === undefined) return false
    if (inLibrary(file))
      return ts.isPropertyAccessExpression(call.expression) && call.expression.name.text === 'fetch'
    if (file !== source.fileName && !inBootstrap(file)) return true
    const parameter = signature.getParameters()[index]
    return (
      parameter !== undefined && isRequestType(checker.getTypeOfSymbolAtLocation(parameter, call))
    )
  }

  /** `c.req.path` is one place, not two. */
  const outermostRead = (access: ts.Node): ts.Node => {
    const outer = whole(access).parent
    return isAccess(outer) && isRequestType(checker.getTypeAtLocation(access))
      ? outermostRead(outer)
      : access
  }

  const visit = (node: ts.Node): void => {
    if (takesValue(node)) {
      const symbol = ts.isIdentifier(node) ? checker.getSymbolAtLocation(node) : undefined
      if (isRequestType(checker.getTypeAtLocation(node))) {
        const use = whole(node)
        if (isAccess(use.parent) && use.parent.expression === use)
          found.add(outermostRead(use.parent))
        else if (!isHandedOn(use))
          found.add(ts.isExpressionStatement(use.parent) ? use : use.parent)
      } else if (ts.isNewExpression(node) && isAnswerType(checker.getTypeAtLocation(node))) {
        const read = node.parent
        if (
          !ts.isPropertyAccessExpression(read) ||
          !BODY_READERS.has(read.name.text) ||
          !ts.isCallExpression(read.parent)
        )
          found.add(node)
      } else if (
        symbol?.name === 'Response' &&
        declaredIn(symbol, inLibrary) &&
        !ts.isNewExpression(node.parent) &&
        !(
          ts.isBinaryExpression(node.parent) &&
          node.parent.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword
        )
      )
        found.add(node.parent)
    }
    if (ts.isParameter(node) && describesRequest(checker.getTypeAtLocation(node))) found.add(node)
    // Taken apart where it arrives; everywhere else the value that is taken apart is found above.
    if (
      ts.isObjectBindingPattern(node) &&
      !ts.isVariableDeclaration(node.parent) &&
      isRequestType(checker.getTypeAtLocation(node))
    )
      found.add(node)
    // `Bun.serve({ routes })` answers by path and method before the application is asked.
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'serve'
    )
      for (const options of node.arguments.filter(ts.isObjectLiteralExpression))
        for (const option of options.properties)
          if (option.name?.getText(source) === 'routes') found.add(option)
    node.forEachChild(visit)
  }
  visit(source)
  return [...found]
    .sort((left, right) => left.getStart(source) - right.getStart(source))
    .map((node) => node.getText(source).replace(/\s+/g, ' ').slice(0, 160))
}
