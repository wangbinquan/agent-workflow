// RFC-735 (RFC-733 design §1.3) — who reads the names a backend file exports.
//
// Syntax only, no type check: a name is read where an import, an `import('…')`, a member of a whole-module import or a module
// augmentation names it. A re-export passes a reading on to the file it takes the name from and is none by itself. The count is
// exact enough to delete by: with every unread name taken out, the backend compiled without an error (RFC-733 design gate, RFC-735).
import ts from 'typescript'
import type { SourceUnit } from './census'
import { FORWARDING_PLACES, NAMED_FORWARDING_FILES } from './forwardingPlaces'
import { BACKEND_PREFIX, literal, resolveImport, walk } from './rfc294Gates'

/** `all`: the module is taken as a whole and nobody can say which names. */
type Names = readonly string[] | 'all'

interface Reading {
  readonly target: string
  readonly names: Names
  /** Only a type is made of it. */
  readonly asType?: boolean
}

interface FileNames {
  readonly path: string
  /** Name offered → where it comes from; `from` is absent when the file declares it. */
  readonly offered: ReadonlyMap<string, { readonly from?: string; readonly name: string }>
  readonly stars: readonly string[]
  readonly readings: readonly Reading[]
  /** Names this file itself uses, each one outside its own declaration. */
  readonly ownUses: ReadonlySet<string>
  /** The functions it declares: a type made of one (`ReturnType<typeof create>`) does not call it. */
  readonly functions: ReadonlySet<string>
}

export interface ExportReaders {
  /** `<path>#<name>`: declared here and read by nothing — no production file, script or end-to-end test, nor its own file. */
  readonly unread: string[]
  /** The unread ones whose name says that a test uses it (`…ForTests`). */
  readonly testSeams: string[]
  /** `<path>#<name>`: a second name (a re-export) that nobody takes. */
  readonly untaken: string[]
  /** `<path>#<name>`: re-exported where neither a contract nor an assembly stands. */
  readonly forwardedElsewhere: string[]
}

/** Where a backend name can be read besides the product itself. */
export const EXPORT_READER_ROOTS = [
  'scripts',
  'e2e',
  'packages/backend/scripts',
  'packages/system-mocks',
] as const

/** The sources of the released upgrade paths. They change with no refactoring, so nothing in them is counted. */
export const FROZEN_SOURCES =
  /^(?:platform\/persistence\/migration|modules\/task-execution\/infrastructure\/migration)\//
/** What production offers to tests alone says so in its name. */
export const TEST_SEAM = /ForTest(?:s|ing)?$/

const isExported = (node: ts.Node): boolean =>
  ts.canHaveModifiers(node) &&
  (ts.getModifiers(node) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword)

const boundNames = (name: ts.BindingName): string[] =>
  ts.isIdentifier(name)
    ? [name.text]
    : name.elements.flatMap((element) =>
        ts.isBindingElement(element) ? boundNames(element.name) : [],
      )

/** The members taken from a pattern such as `{ a, b: c }`. */
const patternNames = (pattern: ts.ObjectBindingPattern): Names => {
  if (pattern.elements.some((element) => element.dotDotDotToken !== undefined)) return 'all'
  return pattern.elements.map((element) => (element.propertyName ?? element.name).getText())
}

/** The members of `binding` that a type in `scope` names: `typeof a.make`, `a.Name`. */
function memberTypes(binding: ts.Identifier, scope: ts.Node): string[] {
  const names: string[] = []
  walk(scope, (node) => {
    if (ts.isQualifiedName(node) && node.left.getText() === binding.text)
      names.push(node.right.text)
  })
  return names
}

/** The members of `binding` that `scope` uses; `all` as soon as the value is handed on as a whole. */
function memberNames(binding: ts.Identifier, scope: ts.Node): Names {
  const names: string[] = []
  let whole = false
  walk(scope, (node) => {
    if (!ts.isIdentifier(node) || node === binding || node.text !== binding.text) return
    const parent = node.parent
    if (ts.isQualifiedName(parent)) return
    if (ts.isPropertyAccessExpression(parent)) {
      if (parent.expression === node) names.push(parent.name.text)
    } else if (
      ts.isVariableDeclaration(parent) &&
      parent.initializer === node &&
      ts.isObjectBindingPattern(parent.name)
    ) {
      const taken = patternNames(parent.name)
      if (taken === 'all') whole = true
      else names.push(...taken)
    } else whole = true
  })
  return whole ? 'all' : names
}

/** What a dynamic `import('…')` takes from the module: by pattern, by member, or in the callback of its `then`. */
function dynamicNames(call: ts.CallExpression): Names {
  let node: ts.Node = call.parent
  while (ts.isAwaitExpression(node) || ts.isParenthesizedExpression(node)) node = node.parent
  // Loaded for its effects: the value is dropped, so no name of it is read.
  if (ts.isExpressionStatement(node)) return []
  if (ts.isVariableDeclaration(node)) {
    if (ts.isObjectBindingPattern(node.name)) return patternNames(node.name)
    if (ts.isIdentifier(node.name)) return memberNames(node.name, node.getSourceFile())
    return 'all'
  }
  if (!ts.isPropertyAccessExpression(node)) return 'all'
  if (node.name.text !== 'then') return [node.name.text]
  const callback = ts.isCallExpression(node.parent) ? node.parent.arguments[0] : undefined
  const parameter =
    callback !== undefined && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))
      ? callback.parameters[0]
      : undefined
  if (parameter === undefined) return 'all'
  if (ts.isObjectBindingPattern(parameter.name)) return patternNames(parameter.name)
  return ts.isIdentifier(parameter.name)
    ? memberNames(parameter.name, (callback as ts.ArrowFunction).body)
    : 'all'
}

/** `import('…').Name`, `import('…')['Name']`, or the whole module type. */
function importTypeNames(node: ts.ImportTypeNode): Names {
  let name = node.qualifier
  while (name !== undefined && ts.isQualifiedName(name)) name = name.left
  if (name !== undefined) return [name.text]
  const index = ts.isIndexedAccessTypeNode(node.parent) ? literal(node.parent.indexType) : null
  return index === null ? 'all' : [index]
}

/** An identifier that reads a name in scope: no declaration, no member, no part of an import or export list. */
function isUse(node: ts.Identifier): boolean {
  const parent = node.parent
  if (ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent) || ts.isImportClause(parent))
    return false
  if (ts.isPropertyAccessExpression(parent)) return parent.expression === node
  if (ts.isQualifiedName(parent)) return parent.left === node
  if (ts.isBindingElement(parent)) return parent.initializer === node
  const named = parent as { readonly name?: ts.Node }
  return named.name !== node || ts.isShorthandPropertyAssignment(parent)
}

/** `typeof name`, or `typeof name.member`, where a type stands. */
function inTypeQuery(node: ts.Identifier): boolean {
  let at: ts.Node = node.parent
  while (ts.isQualifiedName(at)) at = at.parent
  return ts.isTypeQueryNode(at)
}

/** What a statement of the file, or one variable of it, declares. */
const declaredNames = (node: ts.Node): string[] => {
  const { name } = node as { readonly name?: ts.Node }
  if (name === undefined) return []
  return ts.isVariableDeclaration(node)
    ? boundNames(node.name)
    : ts.isIdentifier(name)
      ? [name.text]
      : []
}

/** A function that calls itself, or a type that contains itself, is not read by that. */
function inOwnDeclaration(node: ts.Identifier): boolean {
  let at: ts.Node = node
  while (
    !ts.isSourceFile(at.parent) &&
    !(ts.isVariableDeclaration(at) && ts.isSourceFile(at.parent.parent.parent))
  )
    at = at.parent
  return declaredNames(at).includes(node.text)
}

/** The functions among the declarations of a file. */
const declaredFunctions = (source: ts.SourceFile): string[] =>
  source.statements.flatMap((statement) =>
    ts.isFunctionDeclaration(statement)
      ? declaredNames(statement)
      : ts.isVariableStatement(statement)
        ? statement.declarationList.declarations.flatMap((one) =>
            one.initializer !== undefined &&
            (ts.isArrowFunction(one.initializer) || ts.isFunctionExpression(one.initializer))
              ? declaredNames(one)
              : [],
          )
        : [],
  )

function fileNames(unit: SourceUnit, files: ReadonlySet<string>): FileNames {
  /** The file a specifier leads to; a package keeps its own name. */
  const origin = (specifier: ts.Node): string =>
    resolveImport(unit.path, literal(specifier) ?? '', files)
  const offered = new Map<string, { from?: string; name: string }>()
  const imported = new Map<string, { from: string; name: string }>()
  const stars: string[] = []
  const readings: Reading[] = []
  const functions = new Set(declaredFunctions(unit.source))
  const ownUses = new Set<string>()
  /** The names used for more than a type made of them. */
  const valueUses = new Set<string>()

  walk(unit.source, (node) => {
    if (ts.isIdentifier(node) && isUse(node)) {
      const asType = inTypeQuery(node)
      if (!asType) valueUses.add(node.text)
      if (!(asType && functions.has(node.text)) && !inOwnDeclaration(node)) ownUses.add(node.text)
    }
    if (ts.isImportTypeNode(node))
      readings.push({ target: origin(node.argument), names: importTypeNames(node), asType: true })
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments[0] !== undefined
    )
      readings.push({ target: origin(node.arguments[0]), names: dynamicNames(node) })
    if (
      ts.isModuleDeclaration(node) &&
      ts.isStringLiteral(node.name) &&
      node.body !== undefined &&
      ts.isModuleBlock(node.body)
    )
      readings.push({
        target: origin(node.name),
        names: node.body.statements.flatMap((statement) =>
          ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)
            ? [statement.name.text]
            : [],
        ),
      })
  })

  for (const statement of unit.source.statements) {
    if (ts.isImportDeclaration(statement)) {
      const from = origin(statement.moduleSpecifier)
      const clause = statement.importClause
      if (clause === undefined) continue
      if (clause.name !== undefined) imported.set(clause.name.text, { from, name: 'default' })
      const bindings = clause.namedBindings
      if (bindings === undefined) continue
      if (ts.isNamespaceImport(bindings))
        readings.push(
          { target: from, names: memberNames(bindings.name, unit.source) },
          { target: from, names: memberTypes(bindings.name, unit.source), asType: true },
        )
      else
        for (const element of bindings.elements)
          imported.set(element.name.text, {
            from,
            name: (element.propertyName ?? element.name).text,
          })
    } else if (ts.isExportDeclaration(statement)) {
      const clause = statement.exportClause
      const from =
        statement.moduleSpecifier === undefined ? undefined : origin(statement.moduleSpecifier)
      if (clause === undefined) stars.push(from!)
      else if (ts.isNamespaceExport(clause))
        offered.set(clause.name.text, { from: from!, name: '*' })
      else
        for (const element of clause.elements) {
          const name = (element.propertyName ?? element.name).text
          offered.set(element.name.text, from === undefined ? { name } : { from, name })
        }
    } else if (isExported(statement)) {
      const names = ts.isVariableStatement(statement)
        ? statement.declarationList.declarations.flatMap((one) => boundNames(one.name))
        : [(statement as { name?: ts.Node }).name].flatMap((name) =>
            name !== undefined && ts.isIdentifier(name) ? [name.text] : [],
          )
      for (const name of names) offered.set(name, { name })
    }
  }
  // `import { a } …` with `export { a }` is a re-export in two statements.
  for (const [name, one] of offered) {
    const source = one.from === undefined ? imported.get(one.name) : undefined
    if (source !== undefined) offered.set(name, { ...source })
  }
  const passedOn = new Set(
    unit.source.statements.flatMap((statement) =>
      ts.isExportDeclaration(statement) &&
      statement.moduleSpecifier === undefined &&
      statement.exportClause !== undefined &&
      ts.isNamedExports(statement.exportClause)
        ? statement.exportClause.elements.map((one) => (one.propertyName ?? one.name).text)
        : [],
    ),
  )
  for (const [local, { from, name }] of imported)
    if (!passedOn.has(local) || ownUses.has(local))
      readings.push({
        target: from,
        names: [name],
        asType: ownUses.has(local) && !valueUses.has(local),
      })
  return { path: unit.path, offered, stars, readings, ownUses, functions }
}

/**
 * `owned`: the files whose exports are judged, every one of them a reader too. `others`: what else counts as a reader (the scripts,
 * the end-to-end tests, the system mocks) — not the backend's own tests: a name only they read is not needed to run the product.
 */
export function exportReaders(
  owned: readonly SourceUnit[],
  others: readonly SourceUnit[] = [],
): ExportReaders {
  const files = new Set([...owned, ...others].map((unit) => unit.path))
  const byPath = new Map(owned.map((unit) => [unit.path, fileNames(unit, files)]))
  const read = new Set<string>()
  const followed = new Set<string>()
  const offers = (path: string, name: string, seen = new Set<string>()): boolean => {
    const file = byPath.get(path)
    if (file === undefined || seen.has(path)) return false
    seen.add(path)
    return file.offered.has(name) || file.stars.some((star) => offers(star, name, seen))
  }
  /** Follows a reading once as a value and once as a type. */
  const firstTime = (path: string, name: string, asType: boolean): boolean => {
    const key = `${path}#${name}${asType ? ' as a type' : ''}`
    if (followed.has(key)) return false
    followed.add(key)
    return true
  }
  const readAll = (path: string, asType: boolean): void => {
    const file = byPath.get(path)
    if (file === undefined || !firstTime(path, '*', asType)) return
    for (const name of file.offered.keys()) readOne(path, name, asType)
    for (const star of file.stars) readAll(star, asType)
  }
  const readOne = (path: string, name: string, asType: boolean): void => {
    const file = byPath.get(path)
    if (file === undefined || !firstTime(path, name, asType)) return
    const one = file.offered.get(name)
    if (one?.from !== undefined || one === undefined || !asType || !file.functions.has(one.name))
      read.add(`${path}#${name}`)
    if (one?.from !== undefined) {
      if (one.name === '*') readAll(one.from, asType)
      else readOne(one.from, one.name, asType)
    } else if (one === undefined)
      for (const star of file.stars) if (offers(star, name)) readOne(star, name, asType)
  }
  for (const file of [...byPath.values(), ...others.map((unit) => fileNames(unit, files))])
    for (const { target, names, asType = false } of file.readings)
      if (names === 'all') readAll(target, asType)
      else for (const name of names) readOne(target, name, asType)

  const result = {
    unread: [] as string[],
    testSeams: [] as string[],
    untaken: [] as string[],
    forwardedElsewhere: [] as string[],
  }
  for (const file of byPath.values()) {
    const rel = file.path.slice(BACKEND_PREFIX.length)
    if (FROZEN_SOURCES.test(rel)) continue
    const forwards =
      FORWARDING_PLACES.some((place) => place.test(rel)) ||
      Object.hasOwn(NAMED_FORWARDING_FILES, rel)
    for (const [name, one] of file.offered) {
      const id = `${rel}#${name}`
      if (one.from !== undefined && !forwards) result.forwardedElsewhere.push(id)
      if (read.has(`${file.path}#${name}`)) continue
      if (one.from !== undefined) result.untaken.push(id)
      else if (!file.ownUses.has(one.name))
        (TEST_SEAM.test(name) ? result.testSeams : result.unread).push(id)
    }
    if (!forwards)
      for (const star of file.stars)
        result.forwardedElsewhere.push(`${rel}#* (${star.replace(BACKEND_PREFIX, '')})`)
  }
  for (const ids of Object.values(result)) ids.sort()
  return result
}
