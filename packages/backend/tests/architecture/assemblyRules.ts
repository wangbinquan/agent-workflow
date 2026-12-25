// RFC-737 (design §3.1; RFC-294 design §3 rule 8) — what a file that puts parts together may contain.
//
// An assembling function makes parts and hands them on. It may ask two questions: is this part given, and which kind of part
// was chosen. What it hands out is called later, with every request; there it decides nothing, repeats no record member by
// member and takes one step, because whatever decides belongs to `application` or to the module that owns the answer. It may
// leave out of what it passes on what it was not given itself (`...(at === undefined ? {} : { at })`), and nothing more.
//
// Not seen, and not claimed: a record mapped inside an argument (handing parts on under other names is what an adapter
// does) or copied by destructuring, a value worked out first and then given to the one awaited call, a result narrowed by a
// method (`filter`, `find`), many calls started at once (`Promise.all` over a `map`), two calls one after the other when neither
// is waited for, a function that calls itself, a comparison that is the answer itself (`(row) => row.owner === id`), a table
// that is looked up instead of a decision (`ANSWERS[row.kind]`), a value chosen by arithmetic or by order (`Math.min(…)`,
// `sort(…)[0]`), members copied with `Object.assign`, and the steps inside an exported function that is named for putting
// something together (`prepare…`, `select…`) but works with every call.
// A statement made with a handle and tables that were handed in needs none of the forbidden imports; rfc629-shared-program-guards
// knows it by the type of its table and refuses it outside `infrastructure/`.
// A default (`??`) is judged one by one in rfc521-composition-adapter-fallbacks. The daemon's own program branches and catches;
// what it may contain is said in `programRules.ts`.
import ts from 'typescript'

export type AssemblyRule =
  | 'loop'
  | 'switch'
  | 'try'
  | 'throw'
  | 'class'
  | 'branch'
  | 'steps'
  | 'copy'
  | 'codec'
  | `import:${string}`
  | `call:${string}`

export interface AssemblyFinding {
  readonly rule: AssemblyRule
  readonly line: number
  readonly text: string
}

/** Database, file system and process access (RFC-414's list), type-only imports included. */
const FORBIDDEN_IMPORTS = [
  /^drizzle-orm(?:\/|$)/,
  /^bun(?::sqlite)?$/,
  /\/persistence\/(?:sessionTables|queryHelpers)$/,
  /^(?:node:)?fs(?:\/promises)?$/,
  /^(?:node:)?child_process$/,
]
const FORBIDDEN_CALLS =
  /^(?:globalThis\.)?(?:tablesOf|fetch|Bun\.(?:spawn|spawnSync|file|write|serve|connect|listen|\$))$/

/** A function named like this puts something together; any other exported function is called with every request. */
const ASSEMBLES = /^(?:compose|create|bind|build|select|defer|prepare|mount|register)(?=[A-Z]|$)/

const strip = (node: ts.Expression): ts.Expression =>
  ts.isParenthesizedExpression(node) ||
  ts.isAsExpression(node) ||
  ts.isNonNullExpression(node) ||
  ts.isSatisfiesExpression(node) ||
  ts.isAwaitExpression(node)
    ? strip(node.expression)
    : node

const isAbsent = (node: ts.Expression): boolean =>
  (ts.isIdentifier(node) && node.text === 'undefined') || node.kind === ts.SyntaxKind.NullKeyword

const isEmpty = (node: ts.Expression): boolean =>
  (ts.isObjectLiteralExpression(node) && node.properties.length === 0) ||
  (ts.isArrayLiteralExpression(node) && node.elements.length === 0)

const isLogic = (node: ts.Node): node is ts.BinaryExpression =>
  ts.isBinaryExpression(node) &&
  (node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
    node.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
    // `allowed &&= …` is the same decision, kept in a name.
    node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandEqualsToken ||
    node.operatorToken.kind === ts.SyntaxKind.BarBarEqualsToken)

/** A name, or a member of one: something the assembly was given or has made. */
function isPart(expression: ts.Expression): boolean {
  let node = strip(expression)
  while (ts.isPropertyAccessExpression(node)) node = strip(node.expression)
  return ts.isIdentifier(node)
}

const isNegation = (node: ts.Expression): node is ts.PrefixUnaryExpression =>
  ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken

const isComparison = (node: ts.Expression): node is ts.BinaryExpression =>
  ts.isBinaryExpression(node) &&
  (node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
    node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken)

/** The one question that may be asked everywhere, is it given: `part`, `!part`, `part !== undefined`, several of these. */
function asksWhetherGiven(condition: ts.Expression): boolean {
  const node = strip(condition)
  if (isLogic(node)) return asksWhetherGiven(node.left) && asksWhetherGiven(node.right)
  if (isNegation(node)) return asksWhetherGiven(node.operand)
  if (isComparison(node)) return isAbsent(strip(node.left)) || isAbsent(strip(node.right))
  return isPart(node)
}

/** The two questions an assembly may ask. */
function asksForAPart(condition: ts.Expression): boolean {
  const node = strip(condition)
  if (asksWhetherGiven(node)) return true
  // `!!part`, `part && create(part)`
  if (isLogic(node)) return asksForAPart(node.left) && asksForAPart(node.right)
  if (isNegation(node)) return asksForAPart(node.operand)
  // Which kind is it, asked of the part itself: `isHosted(selected)`.
  if (ts.isCallExpression(node))
    return (
      ts.isIdentifier(node.expression) &&
      /^(?:is[A-Z]|(?:create|compose|bind)[A-Z])/.test(node.expression.text) &&
      node.arguments.every((argument) => isPart(argument))
    )
  // `'hosted' in selected`
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.InKeyword)
    return ts.isStringLiteral(node.left)
  // `selected.kind === 'local'`, `options.policy === 'draft-overlay'`
  return isComparison(node) && isPart(node.left) && ts.isStringLiteral(strip(node.right))
}

/** `const known = parts.get(key); if (known !== undefined) return known`: one instance per key. */
function isMemo(node: ts.IfStatement): boolean {
  const condition = strip(node.expression)
  if (
    !ts.isBinaryExpression(condition) ||
    !ts.isIdentifier(condition.left) ||
    !isAbsent(condition.right) ||
    !ts.isBlock(node.parent)
  )
    return false
  const before = node.parent.statements[node.parent.statements.indexOf(node) - 1]
  if (before === undefined || !ts.isVariableStatement(before)) return false
  const known = before.declarationList.declarations[0]
  return (
    known !== undefined &&
    ts.isIdentifier(known.name) &&
    known.name.text === condition.left.text &&
    known.initializer !== undefined &&
    ts.isCallExpression(known.initializer) &&
    ts.isPropertyAccessExpression(known.initializer.expression) &&
    known.initializer.expression.name.text === 'get'
  )
}

/** The name whose member an expression reads: `request` for `request.id`, `request.at ?? 0`, `request.a ? 1 : request.b`. */
function readsFrom(expression: ts.Expression): string | null {
  let at = strip(expression)
  if (ts.isConditionalExpression(at)) return readsFrom(at.whenFalse) ?? readsFrom(at.whenTrue)
  if (ts.isBinaryExpression(at)) return readsFrom(at.left)
  if (!ts.isPropertyAccessExpression(at)) return null
  while (ts.isPropertyAccessExpression(at) || ts.isNonNullExpression(at)) at = at.expression
  return ts.isIdentifier(at) ? at.text : null
}

/** An object that repeats two or more members of one record. With a part made on the spot in it, it is an assembly. */
function repeatsARecord(expression: ts.Expression): ts.ObjectLiteralExpression | null {
  let value = strip(expression)
  if (ts.isCallExpression(value) && value.expression.getText() === 'Object.freeze')
    value = value.arguments[0] === undefined ? value : strip(value.arguments[0])
  if (!ts.isObjectLiteralExpression(value)) return null
  const reads = new Map<string, number>()
  for (const property of value.properties) {
    if (!ts.isPropertyAssignment(property)) continue
    const given = strip(property.initializer)
    if (
      ts.isCallExpression(given) &&
      ts.isIdentifier(given.expression) &&
      ASSEMBLES.test(given.expression.text)
    )
      return null
    const from = readsFrom(property.initializer)
    if (from !== null) reads.set(from, (reads.get(from) ?? 0) + 1)
  }
  return Math.max(0, ...reads.values()) >= 2 ? value : null
}

type FunctionWithBody = ts.FunctionLikeDeclaration & { readonly body: ts.Node }
const isFunction = (node: ts.Node): node is FunctionWithBody =>
  ts.isFunctionLike(node) && 'body' in node && node.body !== undefined

/** The functions a file declares at its top, by name: `function f() {}` and `const f = () => …`. */
function declaredFunctions(
  source: ts.SourceFile,
): Map<string, { readonly node: FunctionWithBody; readonly exported: boolean }> {
  const found = new Map<string, { readonly node: FunctionWithBody; readonly exported: boolean }>()
  for (const statement of source.statements) {
    const exported =
      ts.canHaveModifiers(statement) &&
      (ts.getModifiers(statement) ?? []).some(({ kind }) => kind === ts.SyntaxKind.ExportKeyword)
    if (
      ts.isFunctionDeclaration(statement) &&
      statement.name !== undefined &&
      isFunction(statement)
    )
      found.set(statement.name.text, { node: statement, exported })
    if (!ts.isVariableStatement(statement)) continue
    for (const { name, initializer } of statement.declarationList.declarations)
      if (ts.isIdentifier(name) && initializer !== undefined && isFunction(initializer))
        found.set(name.text, { node: initializer, exported })
  }
  return found
}

/**
 * The top-level functions that put parts together. An exported one says so in its name; a private one does unless only
 * functions that are handed out use it.
 */
function assemblingFunctions(source: ts.SourceFile): Set<ts.Node> {
  const declared = declaredFunctions(source)
  const usedAtAssembly = new Set<string>()
  const used = new Set<string>()
  const visit = (node: ts.Node, depth: number): void => {
    if (ts.isIdentifier(node) && declared.has(node.text)) {
      const declares =
        (ts.isFunctionDeclaration(node.parent) || ts.isVariableDeclaration(node.parent)) &&
        node.parent.name === node
      if (!declares) {
        used.add(node.text)
        if (depth < 2) usedAtAssembly.add(node.text)
      }
    }
    ts.forEachChild(node, (child) => visit(child, depth + (isFunction(node) ? 1 : 0)))
  }
  visit(source, 0)
  return new Set(
    [...declared]
      .filter(([name, { exported }]) =>
        exported ? ASSEMBLES.test(name) : usedAtAssembly.has(name) || !used.has(name),
      )
      .map(([, { node }]) => node),
  )
}

/**
 * Does this node decide by more than the questions an assembly may ask? In a function that is handed out no question is free,
 * except leaving out what was not given.
 */
export function decides(node: ts.Node, handedOut: boolean): boolean {
  if (ts.isIfStatement(node)) return !isMemo(node) && (handedOut || !asksForAPart(node.expression))
  if (ts.isConditionalExpression(node)) {
    let outer: ts.Node = node.parent
    while (ts.isParenthesizedExpression(outer)) outer = outer.parent
    const leavesOutWhatIsAbsent =
      (ts.isSpreadAssignment(outer) || ts.isSpreadElement(outer)) &&
      (isEmpty(strip(node.whenTrue)) || isEmpty(strip(node.whenFalse))) &&
      asksWhetherGiven(node.condition)
    return !leavesOutWhatIsAbsent && (handedOut || !asksForAPart(node.condition))
  }
  if (!isLogic(node)) return false
  const outer = node.parent
  const partOfACondition =
    isLogic(outer) ||
    (ts.isIfStatement(outer) && outer.expression === node) ||
    (ts.isConditionalExpression(outer) && outer.condition === node)
  return !partOfACondition && (handedOut || !asksForAPart(node))
}

export function assemblyFindings(source: ts.SourceFile): AssemblyFinding[] {
  const found: AssemblyFinding[] = []
  const say = (rule: AssemblyRule, node: ts.Node): void => {
    found.push({
      rule,
      line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
      text: node.getText(source).replace(/\s+/g, ' ').slice(0, 120),
    })
  }
  const assembles = assemblingFunctions(source)

  const judgeStructure = (node: ts.Node): void => {
    if (
      ts.isForStatement(node) ||
      ts.isForInStatement(node) ||
      ts.isForOfStatement(node) ||
      ts.isWhileStatement(node) ||
      ts.isDoStatement(node)
    )
      say('loop', node)
    if (ts.isSwitchStatement(node)) say('switch', node)
    if (ts.isTryStatement(node)) say('try', node)
    if (ts.isThrowStatement(node)) say('throw', node)
    if (ts.isClassLike(node)) say('class', node)
    const specifier =
      ts.isImportDeclaration(node) || ts.isExportDeclaration(node)
        ? node.moduleSpecifier
        : ts.isCallExpression(node) &&
            (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
              node.expression.getText(source) === 'require')
          ? node.arguments[0]
          : undefined
    if (specifier !== undefined && ts.isStringLiteral(specifier)) {
      const from = specifier.text
      if (FORBIDDEN_IMPORTS.some((pattern) => pattern.test(from))) say(`import:${from}`, node)
      const typeOnly = ts.isImportDeclaration(node) && node.importClause?.isTypeOnly === true
      if (/^zod(?:\/|$)/.test(from) && !typeOnly) say('codec', node)
    }
    if (ts.isCallExpression(node) || ts.isTaggedTemplateExpression(node)) {
      const callee = (ts.isCallExpression(node) ? node.expression : node.tag).getText(source)
      if (FORBIDDEN_CALLS.test(callee)) say(`call:${callee}`, node)
      if (/\.(?:forEach|reduce|reduceRight)$/.test(callee)) say('loop', node)
      // What a failure turns into, said without `try`: `.catch(…)`, `.finally(…)`, the second function of `.then(…)`.
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        (/^(?:catch|finally)$/.test(node.expression.name.text) ||
          (node.expression.name.text === 'then' && node.arguments.length > 1))
      )
        say('try', node)
      if (callee === 'Promise.reject') say('throw', node)
      if (
        callee === 'JSON.stringify' ||
        (/\.(?:parse|safeParse)$/.test(callee) && callee !== 'Date.parse')
      )
        say('codec', node)
    }
  }

  const judgeHandedOut = (node: FunctionWithBody): void => {
    let steps = 0
    const answers: ts.Expression[] = ts.isExpression(node.body) ? [node.body] : []
    const visit = (child: ts.Node): void => {
      if (ts.isFunctionLike(child)) return
      if (ts.isAwaitExpression(child)) {
        // `(await resolve()).start()` waits for the part itself, not for a step before it.
        const forThePart =
          ts.isParenthesizedExpression(child.parent) &&
          ts.isPropertyAccessExpression(child.parent.parent)
        if (!forThePart) steps += 1
      }
      // `read(id).then(write).then(done)`: what each `then` is given may be waited for in turn.
      if (
        ts.isCallExpression(child) &&
        ts.isPropertyAccessExpression(child.expression) &&
        child.expression.name.text === 'then'
      )
        steps += 1
      if (ts.isReturnStatement(child) && child.expression !== undefined)
        answers.push(child.expression)
      ts.forEachChild(child, visit)
    }
    visit(node.body)
    if (steps >= 2) say('steps', node)
    for (const answer of answers) {
      const repeated = repeatsARecord(answer)
      if (repeated !== null) say('copy', repeated)
    }
  }

  const visit = (node: ts.Node, handedOut: boolean): void => {
    judgeStructure(node)
    if (decides(node, handedOut)) say('branch', node)
    let inside = handedOut
    if (isFunction(node)) {
      inside = !assembles.has(node)
      if (inside) judgeHandedOut(node)
    }
    ts.forEachChild(node, (child) => visit(child, inside))
  }
  visit(source, false)
  return found
}
