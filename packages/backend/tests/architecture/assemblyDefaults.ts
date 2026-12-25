// RFC-521 / RFC-737 (design §3.3) — every place where an assembly file goes on without a part it was not given: it puts
// something in its place, or passes over the call that needed it. `rfc521-composition-adapter-fallbacks` registers each one.
//
// Read as a fallback: the right side of `??`, `??=` and `||=`; that of `||` when it is a value and not a further question;
// the branch of a conditional for an absent subject (`x === undefined ? … : x`); the values `if (x === undefined) { x = … }`
// assigns; the return of a guard (`if (x === undefined) return …`, and the next `return` after `if (x !== undefined) return x`);
// the default of a parameter or of a destructured member; and a call that is made only when its part is there (`x?.(…)`,
// `x?.y(…)`) without a default behind it. Leaving a member out (`...(x === undefined ? {} : { x })`) is none.
//
// Not recognised: a default laid under the options (`Object.assign({ x: … }, options)`, `{ x: …, ...options }`), the question asked
// in other words (`'x' in options`, `Object.is(x, undefined)`, `Boolean(x)`, a `switch`), a bare name behind `||` (`given || usual`;
// it reads like two questions), the first of a list that is there (`[given, usual].find(Boolean)`), both values assigned by an
// `if` and its `else`, a guard whose block does more than return, and an optional part that is handed on as it is: what is missing
// there is the receiver's to say.
import ts from 'typescript'

const DEFAULT_OPERATORS = new Set([
  ts.SyntaxKind.QuestionQuestionToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken,
])

const unwrap = (node: ts.Expression): ts.Expression => {
  let current = node
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAwaitExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isNonNullExpression(current)
  )
    current = current.expression
  return current
}

/** A callee as text, argument lists inside the chain written `()`: `createFileDatabaseConfiguration().read`. */
function calleeText(node: ts.Expression): string {
  if (ts.isIdentifier(node)) return node.text
  if (ts.isPropertyAccessExpression(node)) return `${calleeText(node.expression)}.${node.name.text}`
  if (ts.isCallExpression(node)) return `${calleeText(node.expression)}()`
  return node.getText().replace(/\s+/g, '')
}

/** The callee when the expression constructs (a call, `new`, or a property read off one), otherwise null. */
function construction(node: ts.Expression): string | null {
  const expression = unwrap(node)
  if (ts.isNewExpression(expression)) return `new ${calleeText(expression.expression)}`
  if (ts.isCallExpression(expression)) return calleeText(expression.expression)
  if (ts.isPropertyAccessExpression(expression)) {
    const inner = construction(expression.expression)
    return inner === null ? null : `${inner}().${expression.name.text}`
  }
  return null
}

const absent = (node: ts.Expression) =>
  (ts.isIdentifier(node) && node.text === 'undefined') || node.kind === ts.SyntaxKind.NullKeyword

/**
 * What stands in for a part that was not given, as text: the callee of a construction, a name or a member (`Date.now`), a
 * literal, `{}` / `[]`, an object by its member names, a function by its text. Nothing for `undefined` and `null`: the part
 * stays absent and its taker sees that. Either branch of a conditional fallback counts (`x ?? (p ? undefined : create…())`).
 */
function standIns(node: ts.Expression): string[] {
  const expression = unwrap(node)
  if (absent(expression)) return []
  if (ts.isConditionalExpression(expression))
    return [...standIns(expression.whenTrue), ...standIns(expression.whenFalse)]
  const built = construction(expression)
  if (built !== null) return [built]
  if (ts.isObjectLiteralExpression(expression)) {
    const names = expression.properties.map((property) =>
      ts.isSpreadAssignment(property) ? '...' : (property.name?.getText() ?? ''),
    )
    return [names.length === 0 ? '{}' : `{ ${names.join(', ')} }`]
  }
  return [expression.getText().replace(/\s+/g, ' ')]
}

/** `x || y` as a value; between two questions (`a === undefined || b === undefined`) it is a condition. */
const isValue = (node: ts.Expression): boolean => {
  const value = unwrap(node)
  return (
    construction(value) !== null ||
    ts.isObjectLiteralExpression(value) ||
    ts.isArrayLiteralExpression(value) ||
    ts.isArrowFunction(value) ||
    ts.isFunctionExpression(value) ||
    ts.isStringLiteral(value) ||
    ts.isNumericLiteral(value)
  )
}

/** A name, or a member of one. */
function isNamed(expression: ts.Expression): boolean {
  let node = unwrap(expression)
  while (ts.isPropertyAccessExpression(node)) node = unwrap(node.expression)
  return ts.isIdentifier(node) && !absent(node)
}

const isTypeQuestion = (left: ts.Expression, right: ts.Expression): boolean =>
  ts.isTypeOfExpression(unwrap(left)) && ts.isStringLiteral(right) && right.text === 'undefined'

/** true when the condition holds for an absent subject (`x === undefined`, `!x`), false for its negation, null otherwise. */
function absenceCheck(condition: ts.Expression): boolean | null {
  const expression = unwrap(condition)
  if (isNamed(expression)) return false
  if (
    ts.isPrefixUnaryExpression(expression) &&
    expression.operator === ts.SyntaxKind.ExclamationToken &&
    isNamed(expression.operand)
  )
    return true
  if (!ts.isBinaryExpression(expression)) return null
  const { left, right } = expression
  if (!absent(left) && !absent(right) && !isTypeQuestion(left, right)) return null
  const operator = expression.operatorToken.kind
  if (
    operator === ts.SyntaxKind.EqualsEqualsEqualsToken ||
    operator === ts.SyntaxKind.EqualsEqualsToken
  )
    return true
  if (
    operator === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
    operator === ts.SyntaxKind.ExclamationEqualsToken
  )
    return false
  return null
}

/** `...(x === undefined ? {} : { x })`: the member is left out, nothing takes its place. */
function leavesAMemberOut(node: ts.ConditionalExpression): boolean {
  let outer: ts.Node = node.parent
  while (ts.isParenthesizedExpression(outer)) outer = outer.parent
  return ts.isSpreadAssignment(outer) || ts.isSpreadElement(outer)
}

/** The statement an `if` branch reduces to when it holds a single statement. */
const single = (body: ts.Statement): ts.Statement =>
  ts.isBlock(body) && body.statements.length === 1 ? body.statements[0]! : body

/**
 * Guard returns: `if (x === undefined) return …` falls back in its own return; `if (x !== undefined) return x` falls back in the
 * next `return` of the same block.
 */
function guardReturn(node: ts.IfStatement): ts.Expression | undefined {
  const check = absenceCheck(node.expression)
  if (check === null || node.elseStatement !== undefined) return undefined
  const then = single(node.thenStatement)
  if (!ts.isReturnStatement(then)) return undefined
  if (check) return then.expression
  const block = node.parent
  if (!ts.isBlock(block) && !ts.isSourceFile(block)) return undefined
  const after = block.statements.slice(block.statements.indexOf(node) + 1)
  const next = after.find((statement) => ts.isReturnStatement(statement))
  return next !== undefined && ts.isReturnStatement(next) ? next.expression : undefined
}

/** The values `if (x === undefined) { … }` assigns in its own statements (`x = …`). */
function absentAssignments(node: ts.IfStatement): ts.Expression[] {
  if (absenceCheck(node.expression) !== true) return []
  const body = node.thenStatement
  const statements = ts.isBlock(body) ? body.statements : [body]
  return statements.flatMap((statement) =>
    ts.isExpressionStatement(statement) &&
    ts.isBinaryExpression(statement.expression) &&
    statement.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken
      ? [statement.expression.right]
      : [],
  )
}

/** The callee of a call that is skipped when its part is absent (`x?.(…)`, `x?.y(…)`), otherwise null. */
function skippedCall(node: ts.CallExpression): string | null {
  let at: ts.Expression = node
  let optional = false
  while (
    ts.isCallExpression(at) ||
    ts.isPropertyAccessExpression(at) ||
    ts.isNonNullExpression(at)
  ) {
    if (!ts.isNonNullExpression(at) && at.questionDotToken !== undefined) optional = true
    at = at.expression
  }
  if (!optional) return null
  let outer: ts.Node = node.parent
  while (ts.isParenthesizedExpression(outer) || ts.isAwaitExpression(outer)) outer = outer.parent
  const hasADefault =
    ts.isBinaryExpression(outer) && outer.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
  const callee = node.expression.getText().replace(/\s+/g, '')
  return hasADefault ? null : `${callee}${node.questionDotToken === undefined ? '' : '?.'}()`
}

/** Every place of a file that goes on without a part it was not given, as sorted texts. */
export function defaultsOf(source: ts.SourceFile): string[] {
  const found: string[] = []
  const record = (node: ts.Expression | undefined): void => {
    if (node !== undefined) found.push(...standIns(node))
  }
  const visit = (node: ts.Node): void => {
    if (ts.isBinaryExpression(node) && DEFAULT_OPERATORS.has(node.operatorToken.kind))
      record(node.right)
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.BarBarToken &&
      isValue(node.right)
    )
      record(node.right)
    if (ts.isConditionalExpression(node) && !leavesAMemberOut(node)) {
      const check = absenceCheck(node.condition)
      if (check !== null) record(check ? node.whenTrue : node.whenFalse)
    }
    if (ts.isIfStatement(node)) {
      for (const value of absentAssignments(node)) record(value)
      record(guardReturn(node))
    }
    if ((ts.isParameter(node) || ts.isBindingElement(node)) && node.initializer !== undefined)
      record(node.initializer)
    if (ts.isCallExpression(node)) {
      const skipped = skippedCall(node)
      if (skipped !== null) found.push(skipped)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found.sort()
}
