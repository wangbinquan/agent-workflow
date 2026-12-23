// RFC-735 — which operations of a port, a service or a class production calls.
//
// Syntax only, no type check: an operation is called where its name stands after a dot, in brackets or in an object pattern. A
// common name (`list`, `close`) can therefore hide one that nobody calls; only the type checker tells those apart, and it needs a
// minute. RFC-735 went through them once with it, this count keeps the rest at zero.
import ts from 'typescript'
import type { SourceUnit } from './census'
import { FROZEN_SOURCES, TEST_SEAM } from './exportReaders'
import { BACKEND_PREFIX, literal, walk } from './rfc294Gates'

export interface OperationCallers {
  /** `<path>#<type or class>.<operation>`: declared here and called by no production file, script or end-to-end test. */
  readonly uncalled: string[]
  /** The uncalled ones whose name says that a test uses it (`…ForTests`). */
  readonly testSeams: string[]
}

/** A function, one of several alternatives, or one that may be missing: `(() => void) | null`. */
function isFunctionType(type: ts.TypeNode | undefined): boolean {
  if (type === undefined) return false
  if (ts.isParenthesizedTypeNode(type)) return isFunctionType(type.type)
  return (
    ts.isFunctionTypeNode(type) || (ts.isUnionTypeNode(type) && type.types.some(isFunctionType))
  )
}

const isFunctionValue = (node: ts.Node | undefined): boolean =>
  node !== undefined && (ts.isArrowFunction(node) || ts.isFunctionExpression(node))

/**
 * A value whose type nobody wrote down, so that the literal itself declares the members: `const paths = { … }`, the result of
 * `function createLock() { return { … } }`, and what stands inside such a value.
 */
function declaresMembers(value: ts.Node): boolean {
  let node: ts.Node = value.parent
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) node = node.parent
  if (ts.isReturnStatement(node)) while (!ts.isFunctionLike(node)) node = node.parent
  if (ts.isFunctionLike(node)) {
    if (node.type !== undefined) return false
    if (ts.isFunctionDeclaration(node) || ts.isClassLike(node.parent)) return true
    if (!ts.isMethodDeclaration(node)) node = node.parent
  }
  if (ts.isMethodDeclaration(node) || ts.isPropertyAssignment(node))
    return declaresMembers(node.parent)
  return ts.isVariableDeclaration(node) && node.type === undefined
}

const memberName = (node: ts.Node): string | null => {
  const { name } = node as ts.NamedDeclaration
  return name !== undefined && (ts.isIdentifier(name) || ts.isStringLiteral(name))
    ? name.text
    : null
}

/**
 * The name of an operation that a type, a class or an untyped value declares; any other object literal only provides one. A
 * getter counts as well: it is code that somebody keeps up.
 */
function declaredOperation(node: ts.Node): string | null {
  if (!ts.isTypeElement(node) && !ts.isClassElement(node) && !ts.isPropertyAssignment(node))
    return null
  if (ts.isObjectLiteralExpression(node.parent) && !declaresMembers(node.parent)) return null
  const callable =
    ts.isMethodSignature(node) || ts.isMethodDeclaration(node) || ts.isGetAccessor(node)
      ? true
      : ts.isPropertySignature(node)
        ? isFunctionType(node.type)
        : ts.isPropertyDeclaration(node)
          ? isFunctionType(node.type) || isFunctionValue(node.initializer)
          : ts.isPropertyAssignment(node) && isFunctionValue(node.initializer)
  return callable ? memberName(node) : null
}

/** The names around a declaration, outermost first: `OidcProvidersService`, or `createRunner` for an option of its input. */
function holderOf(node: ts.Node): string {
  const names: string[] = []
  for (let at = node.parent; !ts.isSourceFile(at); at = at.parent) {
    const { name } = at as ts.NamedDeclaration
    if (name !== undefined && ts.isIdentifier(name) && !ts.isParameter(at)) names.unshift(name.text)
  }
  return names.join('.')
}

/** `{ settle: store.settle }` offers the operation once more, which is no call yet. */
const passesOn = ({ parent, name }: ts.PropertyAccessExpression): boolean =>
  ts.isPropertyAssignment(parent) && memberName(parent) === name.text

/** The member this node takes from a value. */
function takenMember(node: ts.Node): string | null {
  if (ts.isPropertyAccessExpression(node)) return passesOn(node) ? null : node.name.text
  if (ts.isElementAccessExpression(node)) return literal(node.argumentExpression)
  if (!ts.isBindingElement(node) || !ts.isObjectBindingPattern(node.parent)) return null
  const name = node.propertyName ?? node.name
  return ts.isIdentifier(name) || ts.isStringLiteral(name) ? name.text : null
}

/** `owned` declares the operations; `owned` and `readers` call them. */
export function operationCallers(
  owned: readonly SourceUnit[],
  readers: readonly SourceUnit[] = [],
): OperationCallers {
  const called = new Set<string>()
  const declared: { readonly id: string; readonly name: string }[] = []
  for (const unit of owned) {
    const path = unit.path.slice(BACKEND_PREFIX.length)
    walk(unit.source, (node) => {
      const member = takenMember(node)
      if (member !== null) called.add(member)
      if (FROZEN_SOURCES.test(path)) return
      const name = declaredOperation(node)
      if (name !== null) declared.push({ id: `${path}#${holderOf(node)}.${name}`, name })
    })
  }
  for (const unit of readers)
    walk(unit.source, (node) => {
      const member = takenMember(node)
      if (member !== null) called.add(member)
    })
  const idle = [...new Set(declared.filter(({ name }) => !called.has(name)).map(({ id }) => id))]
  return {
    uncalled: idle.filter((id) => !TEST_SEAM.test(id)).sort(),
    testSeams: idle.filter((id) => TEST_SEAM.test(id)).sort(),
  }
}
