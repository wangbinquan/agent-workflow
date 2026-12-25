// RFC-737 — every recurring piece of work in a source file, whichever of three ways it is written:
//   · `timer`: a tick handed to the platform or to the clock (`startInterval`, `setInterval` — an injected one included —,
//     `startMaintenanceTicker`, `createManagedPeriodicJob`, `defineManagedWorker`, `defineBackgroundJob`, `Bun.cron`);
//   · `rearmed-timeout`: a `setTimeout` whose callback reaches the function that set it, directly or through functions of
//     the same file; also when the file wraps the clock in a function of another name, one inside the other included, and when
//     it arms a timer it was given (`timer.arm(ms, tick)`);
//   · `waiting-loop`: a loop without an end (`while`, `do…while`, a `for` without a condition) that waits for time between
//     its rounds: `Bun.sleep`, a promise the clock settles, a call named `sleep…` / `delay…` / `wait…`, a function of
//     `node:timers/promises` under any name, or a function of the same file that does one of these. A bounded retry (`for`
//     with a condition, `for…of`) is none.
// Not recognised: a wait inside a function of another file whose name does not say so; a timer another file calls by another
// name, or `setInterval` given another name here; a timer started again by its own `refresh()`; a chain of `setImmediate` or
// `queueMicrotask`, which waits for no time; `Atomics.wait`; an endless `for` whose condition is written out (`for (; true; )`); a timer whose callback comes back through a member
// of something else (`loop.arm()`); a function that waits and then calls itself (from outside it looks like walking down a tree
// with a wait on the way, which the cancellation of child tasks does).
import ts from 'typescript'
import type { SourceUnit } from './census'

export interface RecurringLoop {
  readonly kind: 'timer' | 'rearmed-timeout' | 'waiting-loop'
  /** The named functions and classes around it, outermost first. */
  readonly symbol: string
}

type FunctionWithBody = ts.FunctionLikeDeclaration & { readonly body: ts.Node }

const TICKING_CALLS = new Set([
  'setInterval',
  'startInterval',
  'startMaintenanceTicker',
  'createManagedPeriodicJob',
  'defineManagedWorker',
  'defineBackgroundJob',
])

export function calleeName(node: ts.CallExpression): string {
  if (ts.isIdentifier(node.expression)) return node.expression.text
  return ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : ''
}

const hasBody = (node: ts.Node): node is FunctionWithBody =>
  ts.isFunctionLike(node) && 'body' in node && node.body !== undefined

function nameOf(node: ts.Node): string | null {
  if (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) return node.name?.text ?? null
  if (ts.isMethodDeclaration(node) && ts.isIdentifier(node.name)) return node.name.text
  if (!ts.isArrowFunction(node) && !ts.isFunctionExpression(node)) return null
  const parent = node.parent
  return (ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent)) &&
    ts.isIdentifier(parent.name)
    ? parent.name.text
    : null
}

function symbolOf(node: ts.Node): string {
  const names: string[] = []
  for (let at: ts.Node | undefined = node; at !== undefined; at = at.parent) {
    const name = nameOf(at)
    if (name !== null) names.unshift(name)
  }
  return names.join('.')
}

const someChild = (node: ts.Node, test: (child: ts.Node) => boolean): boolean =>
  ts.forEachChild(node, test) ?? false

export function recurringLoops({ source }: Pick<SourceUnit, 'source'>): RecurringLoop[] {
  const functions = new Map<string, FunctionWithBody[]>()
  const collect = (node: ts.Node): void => {
    const name = hasBody(node) ? nameOf(node) : null
    if (name !== null)
      functions.set(name, [...(functions.get(name) ?? []), node as FunctionWithBody])
    ts.forEachChild(node, collect)
  }
  collect(source)

  /** `import { setTimeout as pause } from 'node:timers/promises'`: each of these waits, whatever it is called here. */
  const waitsByImport = new Set<string>()
  for (const statement of source.statements)
    if (
      ts.isImportDeclaration(statement) &&
      ts.isStringLiteral(statement.moduleSpecifier) &&
      /^(?:node:)?timers\/promises$/.test(statement.moduleSpecifier.text) &&
      statement.importClause?.namedBindings !== undefined &&
      ts.isNamedImports(statement.importClause.namedBindings)
    )
      for (const { name } of statement.importClause.namedBindings.elements)
        waitsByImport.add(name.text)

  const settledByTheClock = (node: ts.Node): boolean =>
    (ts.isCallExpression(node) && /^(?:setTimeout|startInterval)$/.test(calleeName(node))) ||
    someChild(node, settledByTheClock)

  /** Does evaluating this expression wait for time? `seen` holds the functions already looked into. */
  const isWait = (node: ts.Node, seen: Set<ts.Node>): boolean => {
    if (ts.isNewExpression(node) && node.expression.getText(source) === 'Promise')
      return settledByTheClock(node)
    if (ts.isCallExpression(node)) {
      const name = calleeName(node)
      const own = functions.get(name)
      if (own === undefined && /^(?:sleep|delay|wait)(?=[A-Z]|$)/.test(name)) return true
      if (ts.isIdentifier(node.expression) && waitsByImport.has(name)) return true
      for (const target of own ?? []) {
        if (seen.has(target)) continue
        seen.add(target)
        if (waits(target.body, seen, true)) return true
      }
    }
    return !ts.isFunctionLike(node) && someChild(node, (child) => isWait(child, seen))
  }
  /** Does this code wait for time before it goes on? A function that returns such a wait counts as well. */
  const waits = (node: ts.Node, seen: Set<ts.Node>, inFunction = false): boolean => {
    if (ts.isAwaitExpression(node) && isWait(node.expression, seen)) return true
    if (inFunction) {
      const answer = ts.isReturnStatement(node) ? node.expression : node
      if (answer !== undefined && ts.isExpression(answer) && isWait(answer, seen)) return true
    }
    return !ts.isFunctionLike(node) && someChild(node, (child) => waits(child, seen, inFunction))
  }

  /** Does this code name a function of the file: itself, or through others of the file? A member counts on `this` only. */
  const reaches = (start: ts.Node, owner: string): boolean => {
    const seen = new Set<ts.Node>()
    const visit = (node: ts.Node): boolean => {
      const member =
        ts.isIdentifier(node) &&
        ts.isPropertyAccessExpression(node.parent) &&
        (node.parent.expression === node ||
          node.parent.expression.kind !== ts.SyntaxKind.ThisKeyword)
      if (ts.isIdentifier(node) && !member) {
        if (node.text === owner) return true
        for (const target of functions.get(node.text) ?? []) {
          if (seen.has(target)) continue
          seen.add(target)
          if (visit(target.body)) return true
        }
      }
      return someChild(node, visit)
    }
    return visit(start)
  }

  /**
   * The names the clock's `setTimeout` goes by in this file: `const setTimer = input.setTimer ?? ((fn, ms) => setTimeout(fn,
   * ms))`, and a function that hands its own parameter to one of them.
   */
  const clocks = new Set(['setTimeout'])
  const isClock = (call: ts.CallExpression): boolean => clocks.has(calleeName(call))
  const wrapsTheClock = (node: ts.Node, parameters: ReadonlySet<string>): boolean => {
    if (ts.isCallExpression(node) && isClock(node)) {
      const given = node.arguments[0]
      if (given !== undefined && ts.isIdentifier(given) && parameters.has(given.text)) return true
    }
    const own = ts.isFunctionLike(node)
      ? new Set(node.parameters.map(({ name }) => name.getText(source)))
      : parameters
    return someChild(node, (child) => wrapsTheClock(child, own))
  }
  const declared: { readonly name: string; readonly node: ts.Node }[] = []
  const declare = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer !== undefined &&
      !ts.isCallExpression(node.initializer)
    )
      declared.push({ name: node.name.text, node: node.initializer })
    if (ts.isFunctionDeclaration(node) && node.name !== undefined)
      declared.push({ name: node.name.text, node })
    ts.forEachChild(node, declare)
  }
  declare(source)
  for (let before = 0; before !== clocks.size; ) {
    before = clocks.size
    for (const { name, node } of declared) if (wrapsTheClock(node, new Set())) clocks.add(name)
  }

  const setsItselfAgain = (call: ts.CallExpression, callback: ts.Node): boolean => {
    let owner: string | null = null
    for (
      let at: ts.Node | undefined = call.parent;
      at !== undefined && owner === null;
      at = at.parent
    )
      owner = hasBody(at) ? nameOf(at) : null
    return owner !== null && reaches(callback, owner)
  }

  const found: RecurringLoop[] = []
  const visit = (node: ts.Node): void => {
    const say = (kind: RecurringLoop['kind']): void =>
      void found.push({ kind, symbol: symbolOf(node) })
    if (ts.isCallExpression(node)) {
      const name = calleeName(node)
      if (TICKING_CALLS.has(name) || node.expression.getText(source) === 'Bun.cron') say('timer')
      // The clock takes what to run first; a timer that is given takes it second.
      const callback = isClock(node)
        ? node.arguments[0]
        : name === 'arm' && ts.isPropertyAccessExpression(node.expression)
          ? node.arguments[1]
          : undefined
      if (callback !== undefined && setsItselfAgain(node, callback)) say('rearmed-timeout')
    }
    const endless =
      ts.isWhileStatement(node) ||
      ts.isDoStatement(node) ||
      (ts.isForStatement(node) && node.condition === undefined)
    if (endless && waits(node, new Set())) say('waiting-loop')
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}
