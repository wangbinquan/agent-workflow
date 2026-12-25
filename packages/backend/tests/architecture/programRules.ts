// RFC-739 — what the daemon's program may not contain, and what nothing in `bootstrap/` may.
//
// The program (`PROGRAM_FILES` in `wiringFiles.ts`) decides in which order the daemon starts, moves to another database and
// stops, so it branches, loops, catches and throws. It still does no module's work: it reaches no storage and no process, reads
// no format, and hands a module no function that decides for it. What it lets the operator or the settings decide is named one by
// one: a switch that nobody registered is a behaviour nobody knows of.
//
// Not seen, and not claimed: a function that reaches a module through another file of `bootstrap/`, as a member given to an object
// later, or wrapped by another function on the way (`later(decide)`, `decide.bind(x)`); the environment or the settings handed on
// whole (whoever reads them there is responsible); settings under a name that does not end in `config`; a statement put together
// from pieces.
import ts from 'typescript'
import { assemblyFindings, decides } from './assemblyRules'

export interface ProgramFinding {
  readonly rule: string
  readonly line: number
  readonly text: string
}

/** The start program itself is the function this one is given: it runs under the lock and releases it. */
const RUNS_THE_START = 'runDaemonStartupWithLease'
/** Opening the listeners is the program's own work. */
const LISTENS = new Set(['call:Bun.serve', 'call:Bun.listen'])

const strip = (node: ts.Expression): ts.Expression =>
  ts.isParenthesizedExpression(node) ||
  ts.isAsExpression(node) ||
  ts.isNonNullExpression(node) ||
  ts.isSatisfiesExpression(node) ||
  ts.isAwaitExpression(node)
    ? strip(node.expression)
    : node

function finder(source: ts.SourceFile) {
  const found: ProgramFinding[] = []
  const say = (rule: string, node: ts.Node): void => {
    found.push({
      rule,
      line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
      text: node.getText(source).replace(/\s+/g, ' ').slice(0, 120),
    })
  }
  return { found, say }
}

/** The names a file takes from the modules, whichever way it imports them, and the parts it makes with them. */
function takenFromModules(source: ts.SourceFile): Set<string> {
  const names = new Set<string>()
  const made: { readonly name: string; readonly by: ts.Expression }[] = []
  const isModule = (specifier: ts.Node | undefined): boolean =>
    specifier !== undefined &&
    ts.isStringLiteral(specifier) &&
    /^(?:@\/|(?:\.\.?\/)+)modules\//.test(specifier.text)
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && isModule(node.moduleSpecifier)) {
      const clause = node.importClause
      if (clause?.name !== undefined) names.add(clause.name.text)
      const bindings = clause?.namedBindings
      if (bindings !== undefined && ts.isNamespaceImport(bindings)) names.add(bindings.name.text)
      if (bindings !== undefined && ts.isNamedImports(bindings))
        for (const { name } of bindings.elements) names.add(name.text)
    }
    // `const { composeA } = await import('@/modules/a/composition')`
    if (ts.isVariableDeclaration(node) && node.initializer !== undefined) {
      const given = strip(node.initializer)
      if (
        ts.isCallExpression(given) &&
        given.expression.kind === ts.SyntaxKind.ImportKeyword &&
        isModule(given.arguments[0])
      ) {
        if (ts.isIdentifier(node.name)) names.add(node.name.text)
        else
          for (const element of node.name.elements)
            if (ts.isBindingElement(element) && ts.isIdentifier(element.name))
              names.add(element.name.text)
      } else if (ts.isIdentifier(node.name)) made.push({ name: node.name.text, by: given })
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  // `const a = createA(…)`: what is given to `a.start(…)` is given to the module, too.
  for (let before = 0; before !== names.size; ) {
    before = names.size
    for (const { name, by } of made)
      if ((ts.isCallExpression(by) || ts.isNewExpression(by)) && names.has(rootName(by) ?? ''))
        names.add(name)
  }
  return names
}

/** The name an expression starts from: `a` for `a`, `a.b.c`, `a.b().c`, `new a.B()`. */
function rootName(expression: ts.Expression): string | null {
  let at = strip(expression)
  while (ts.isPropertyAccessExpression(at) || ts.isCallExpression(at) || ts.isNewExpression(at))
    at = strip(at.expression)
  return ts.isIdentifier(at) ? at.text : null
}

/** Storage, processes and codecs in the program, and decisions inside the functions it hands to a module. */
export function programFindings(source: ts.SourceFile): ProgramFinding[] {
  const { found, say } = finder(source)
  for (const { rule, line, text } of assemblyFindings(source))
    if (
      rule === 'codec' ||
      rule.startsWith('import:') ||
      (rule.startsWith('call:') && !LISTENS.has(rule))
    )
      found.push({ rule, line, text })

  const fromModules = takenFromModules(source)
  /** What the file gives a name to: a function, or a value that may hold functions. */
  const named = new Map<string, ts.Node[]>()
  const name = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name !== undefined)
      named.set(node.name.text, [...(named.get(node.name.text) ?? []), node])
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer !== undefined
    )
      named.set(node.name.text, [...(named.get(node.name.text) ?? []), node.initializer])
    ts.forEachChild(node, name)
  }
  name(source)

  const judged = new Set<ts.Node>()
  const visit = (node: ts.Node, handedToAModule: boolean): void => {
    if (handedToAModule && decides(node, true)) say('decides-for-a-module', node)
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const callee = rootName(node.expression)
      const toAModule = callee !== null && fromModules.has(callee) && callee !== RUNS_THE_START
      visit(node.expression, handedToAModule)
      for (const argument of node.arguments ?? [])
        if (toAModule && !handedToAModule) handOver(argument)
        else visit(argument, handedToAModule)
      return
    }
    ts.forEachChild(node, (child) => visit(child, handedToAModule))
  }
  /**
   * An argument a module gets: everything inside its functions is handed over, also when it stands elsewhere in the file and is
   * only named here. What is around the functions the program works out itself.
   */
  const handOver = (node: ts.Node): void => {
    if (ts.isFunctionLike(node)) {
      if (!judged.has(node)) {
        judged.add(node)
        visit(node, true)
      }
      return
    }
    if (ts.isCallExpression(node)) {
      if (node.expression.getText(source) === 'Object.freeze') node.arguments.forEach(handOver)
      // Any other call among the arguments has a receiver of its own.
      else visit(node, false)
      return
    }
    if (ts.isIdentifier(node)) {
      const isName =
        !(ts.isPropertyAssignment(node.parent) && node.parent.name === node) &&
        !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)
      for (const declared of isName ? (named.get(node.text) ?? []) : [])
        if (!judged.has(declared)) {
          if (!ts.isFunctionLike(declared)) judged.add(declared)
          handOver(declared)
        }
      return
    }
    ts.forEachChild(node, handOver)
  }
  visit(source, false)
  return found
}

/** The variables of the environment a file reads by name: `process.env.A`, `process.env['A']`, `{ A } = process.env`. */
export function environmentReads(source: ts.SourceFile): string[] {
  const isEnvironment = (expression: ts.Expression): boolean =>
    /^(?:process|Bun)(?:\.env|\[(['"])env\1\])$/.test(strip(expression).getText(source))
  const aliases = new Set<string>()
  const names = new Set<string>()
  const collect = (node: ts.Node): void => {
    if (
      (ts.isVariableDeclaration(node) || ts.isParameter(node)) &&
      node.initializer !== undefined &&
      isEnvironment(node.initializer)
    ) {
      if (ts.isIdentifier(node.name)) aliases.add(node.name.text)
      else if (ts.isObjectBindingPattern(node.name))
        for (const element of node.name.elements)
          names.add((element.propertyName ?? element.name).getText(source))
    }
    // `const { env } = process`, `import { env } from 'node:process'`
    if (
      ts.isVariableDeclaration(node) &&
      ts.isObjectBindingPattern(node.name) &&
      node.initializer !== undefined &&
      /^(?:process|Bun)$/.test(strip(node.initializer).getText(source))
    )
      node.name.elements.forEach(environmentUnderItsOwnName)
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      /^(?:node:)?process$/.test(node.moduleSpecifier.text) &&
      node.importClause?.namedBindings !== undefined &&
      ts.isNamedImports(node.importClause.namedBindings)
    )
      node.importClause.namedBindings.elements.forEach(environmentUnderItsOwnName)
    ts.forEachChild(node, collect)
  }
  const environmentUnderItsOwnName = (element: ts.BindingElement | ts.ImportSpecifier): void => {
    if ((element.propertyName ?? element.name).getText(source) === 'env')
      aliases.add(element.name.getText(source))
  }
  collect(source)
  const reads = (expression: ts.Expression): boolean => {
    const from = strip(expression)
    return isEnvironment(from) || (ts.isIdentifier(from) && aliases.has(from.text))
  }
  const nameIn = (key: ts.Expression): string =>
    ts.isStringLiteral(key) ? key.text : `[${key.getText(source)}]`
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAccessExpression(node) && reads(node.expression)) names.add(node.name.text)
    if (ts.isElementAccessExpression(node) && reads(node.expression)) {
      const { argumentExpression: key } = node
      names.add(nameIn(key))
    }
    // `'A' in process.env`, `Object.hasOwn(process.env, 'A')`
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.InKeyword &&
      reads(node.right)
    )
      names.add(nameIn(node.left))
    if (
      ts.isCallExpression(node) &&
      node.expression.getText(source) === 'Object.hasOwn' &&
      node.arguments.length === 2 &&
      reads(node.arguments[0]!)
    )
      names.add(nameIn(node.arguments[1]!))
    ts.forEachChild(node, visit)
  }
  visit(source)
  return [...names].sort()
}

const DEFAULTS = new Set([
  ts.SyntaxKind.QuestionQuestionToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken,
])
const LOGIC = new Set([
  ts.SyntaxKind.AmpersandAmpersandToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken,
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.BarBarEqualsToken,
])
const COMPARES = new Set([
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.LessThanToken,
  ts.SyntaxKind.LessThanEqualsToken,
  ts.SyntaxKind.GreaterThanToken,
  ts.SyntaxKind.GreaterThanEqualsToken,
])

/**
 * The settings a file decides by: a member of something called `config` (`nextConfig`, `daemonConfig`) in a condition or a
 * comparison, on either side of `??`, `&&` or `||`, or under a name of its own there. Handing one on is no decision.
 */
export function decidingSettings(source: ts.SourceFile): string[] {
  const isSettings = (expression: ts.Expression): boolean => {
    const from = strip(expression)
    const name = ts.isIdentifier(from)
      ? from.text
      : ts.isPropertyAccessExpression(from)
        ? from.name.text
        : ''
    return /(?:^c|C)onfig$/.test(name)
  }
  const named = new Map<string, string>()
  const settingOf = (expression: ts.Expression): string | null => {
    const at = strip(expression)
    if (ts.isPropertyAccessExpression(at) && isSettings(at.expression)) return at.name.text
    if (ts.isElementAccessExpression(at) && isSettings(at.expression))
      return ts.isStringLiteral(at.argumentExpression)
        ? at.argumentExpression.text
        : `[${at.argumentExpression.getText(source)}]`
    return ts.isIdentifier(at) ? (named.get(at.text) ?? null) : null
  }
  const collect = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && node.initializer !== undefined) {
      const setting = settingOf(node.initializer)
      if (ts.isIdentifier(node.name) && setting !== null) named.set(node.name.text, setting)
      if (ts.isObjectBindingPattern(node.name) && isSettings(node.initializer))
        for (const { name, propertyName } of node.name.elements)
          if (ts.isIdentifier(name)) named.set(name.text, (propertyName ?? name).getText(source))
    }
    ts.forEachChild(node, collect)
  }
  collect(source)

  const found = new Set<string>()
  const everyOne = (node: ts.Node): void => {
    if (ts.isExpression(node)) {
      const setting = settingOf(node)
      if (setting !== null) found.add(setting)
    }
    ts.forEachChild(node, everyOne)
  }
  const visit = (node: ts.Node): void => {
    if (
      ts.isIfStatement(node) ||
      ts.isWhileStatement(node) ||
      ts.isDoStatement(node) ||
      ts.isSwitchStatement(node)
    )
      everyOne(node.expression)
    if (ts.isForStatement(node) && node.condition !== undefined) everyOne(node.condition)
    // A comparison decides, whatever its answer is called: `const dark = config.theme === 'dark'`.
    if (ts.isBinaryExpression(node) && COMPARES.has(node.operatorToken.kind)) everyOne(node)
    if (ts.isConditionalExpression(node)) everyOne(node.condition)
    if (
      ts.isBinaryExpression(node) &&
      (DEFAULTS.has(node.operatorToken.kind) || LOGIC.has(node.operatorToken.kind))
    )
      for (const side of [node.left, node.right]) {
        const setting = settingOf(side)
        if (setting !== null) found.add(setting)
        else if (LOGIC.has(node.operatorToken.kind)) everyOne(side)
      }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return [...found].sort()
}

const SQL = [
  /(?:^|[\s(])(?:SELECT|INSERT INTO|UPDATE|DELETE FROM|CREATE|DROP|ALTER|TRUNCATE|PRAGMA)\s/,
  /^\s*(?:select\s.+\sfrom|insert\s+into|update\s+\S+\s+set|delete\s+from)\s/i,
]
/** Members that reach a database client directly. */
const DATABASE_CALLS = new Set(['unsafe', 'query', 'providerPool'])

/**
 * What nothing in `bootstrap/` may contain, the program included: SQL and the calls that take it, the errors of the domain, and
 * the permissions of whoever asks. Each belongs to the module whose rule it is.
 */
export function moduleWorkFindings(source: ts.SourceFile): ProgramFinding[] {
  const { found, say } = finder(source)
  const visit = (node: ts.Node): void => {
    if (
      (ts.isStringLiteralLike(node) ||
        ts.isTemplateHead(node) ||
        ts.isTemplateMiddle(node) ||
        ts.isTemplateTail(node)) &&
      SQL.some((pattern) => pattern.test(node.text))
    )
      say('sql', node)
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      DATABASE_CALLS.has(node.expression.name.text)
    )
      say('database-call', node)
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      node.moduleSpecifier.text === '@/platform/errors/domainErrors' &&
      node.importClause?.isTypeOnly !== true
    )
      say('domain-error', node)
    if (
      (ts.isPropertyAccessExpression(node) && node.name.text === 'permissions') ||
      (ts.isElementAccessExpression(node) &&
        ts.isStringLiteral(node.argumentExpression) &&
        node.argumentExpression.text === 'permissions') ||
      (ts.isBindingElement(node) &&
        (node.propertyName ?? node.name).getText(source) === 'permissions')
    )
      say('permissions', node)
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}
