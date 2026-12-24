// RFC-737 (design §6.2; RFC-294 design §4.4) — the error answers a file writes itself, instead of throwing a `DomainError` that
// the one status table answers: `c.json / text / html / body(…, 4xx | 5xx)`, `c.status(4xx | 5xx)`, `c.notFound()`,
// `new Response(…, { status })`, `Response.json(…, { status })` and `new HTTPException(…)`.
//
// A status that is a parameter of the function around it is read at the calls of that function: in the same file (which is how
// the WebSocket upgrade refuses, `wsError(code, message, status)`), and in every file when the function is exported. Any other
// status that is not written out is reported by its text, so that a variable does not hide an answer.
// Not recognised: `c.newResponse(…)`, one of these methods taken off `c` first (`const { json } = c`), and the init of a
// `Response` that was put into a constant before.
import ts from 'typescript'
import type { SourceUnit } from './census'

export interface ErrorAnswer {
  readonly path: string
  readonly line: number
  /** `404`, `400 | 409`, or the text of what decides the status. */
  readonly status: string
}

const strip = (node: ts.Expression): ts.Expression =>
  ts.isParenthesizedExpression(node) ||
  ts.isAsExpression(node) ||
  ts.isNonNullExpression(node) ||
  ts.isSatisfiesExpression(node)
    ? strip(node.expression)
    : node

/** The numbers a status expression can be; null when one of them is not written out. */
function statuses(expression: ts.Expression): number[] | null {
  const node = strip(expression)
  if (ts.isNumericLiteral(node)) return [Number(node.text)]
  if (!ts.isConditionalExpression(node)) return null
  const [then, otherwise] = [statuses(node.whenTrue), statuses(node.whenFalse)]
  return then === null || otherwise === null ? null : [...then, ...otherwise]
}

/** The `status` of a `ResponseInit` literal: `undefined` when it names none. */
function statusOf(init: ts.Expression): ts.Expression | undefined {
  const node = strip(init)
  if (!ts.isObjectLiteralExpression(node)) return undefined
  for (const property of node.properties) {
    if (property.name?.getText() !== 'status') continue
    if (ts.isPropertyAssignment(property)) return property.initializer
    if (ts.isShorthandPropertyAssignment(property)) return property.name
  }
  return undefined
}

/** What a call or `new` answers with: the status expression, `404` for `notFound()`, null when it is no answer. */
function answered(node: ts.Node): ts.Expression | 404 | null {
  if (ts.isNewExpression(node)) {
    const [first, second] = node.arguments ?? []
    const made = node.expression.getText()
    if (made === 'HTTPException') return first ?? null
    if (made === 'Response' && second !== undefined) return statusOf(second) ?? null
    return null
  }
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return null
  const { name, expression } = node.expression
  const [first, second] = node.arguments
  if (name.text === 'notFound' && node.arguments.length === 0) return 404
  // `status(…)` is also the name of queries; only a number makes it an answer.
  if (name.text === 'status' && node.arguments.length === 1 && statuses(first!) !== null)
    return first!
  if (!/^(?:json|text|html|body)$/.test(name.text) || second === undefined) return null
  const init = strip(second)
  // `Response.json(body, { status })` and Hono's `c.json(body, { status })`.
  if (ts.isObjectLiteralExpression(init)) return statusOf(init) ?? null
  return expression.getText() === 'Response' ? null : second
}

interface AnswerInAFunction {
  readonly name: string
  readonly exported: boolean
  readonly position: number
  /** What the status is when the call leaves it out. */
  readonly fallback: ts.Expression | undefined
}

/** The function around an answer whose status is one of that function's parameters. */
function answersByParameter(answer: ts.Node, status: ts.Expression): AnswerInAFunction | null {
  const given = strip(status)
  if (!ts.isIdentifier(given)) return null
  let around: ts.Node | undefined = answer.parent
  while (around !== undefined && !ts.isFunctionLike(around)) around = around.parent
  if (around === undefined) return null
  const position = around.parameters.findIndex(({ name }) => name.getText() === given.text)
  const declared = ts.isVariableDeclaration(around.parent) ? around.parent : around
  if (position === -1 || declared.name === undefined || !ts.isIdentifier(declared.name)) return null
  const statement = ts.isVariableDeclaration(declared) ? declared.parent.parent : declared
  return {
    name: declared.name.text,
    exported:
      ts.canHaveModifiers(statement) &&
      (ts.getModifiers(statement) ?? []).some(({ kind }) => kind === ts.SyntaxKind.ExportKeyword),
    position,
    fallback: around.parameters[position]!.initializer,
  }
}

function each(source: ts.SourceFile, look: (node: ts.Node) => void): void {
  const visit = (node: ts.Node): void => {
    look(node)
    ts.forEachChild(node, visit)
  }
  visit(source)
}

const MAY_ANSWER = /\.(?:json|text|html|body|status|notFound)\(|new (?:Response|HTTPException)\b/

export function errorAnswers(units: readonly SourceUnit[]): ErrorAnswer[] {
  const found: ErrorAnswer[] = []
  const say = (unit: SourceUnit, node: ts.Node, status: ts.Expression | 404): void => {
    const known = status === 404 ? [404] : statuses(status)
    const errors = known?.filter((number) => number >= 400)
    if (errors !== undefined && errors.length === 0) return
    found.push({
      path: unit.path,
      line: unit.source.getLineAndCharacterOfPosition(node.getStart(unit.source)).line + 1,
      status: errors?.join(' | ') ?? (status as ts.Expression).getText().replace(/\s+/g, ' '),
    })
  }
  for (const unit of units) {
    if (!MAY_ANSWER.test(unit.text)) continue
    each(unit.source, (node) => {
      const status = answered(node)
      if (status === null) return
      const helper = status === 404 ? null : answersByParameter(node, status)
      if (helper === null) return say(unit, node, status)
      let calls = 0
      for (const caller of helper.exported ? units : [unit]) {
        if (!caller.text.includes(`${helper.name}(`)) continue
        each(caller.source, (call) => {
          if (!ts.isCallExpression(call) || call.expression.getText() !== helper.name) return
          calls += 1
          const given = call.arguments[helper.position] ?? helper.fallback
          if (given !== undefined) say(caller, call, given)
        })
      }
      if (calls === 0) say(unit, node, status)
    })
  }
  return found.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line))
}
