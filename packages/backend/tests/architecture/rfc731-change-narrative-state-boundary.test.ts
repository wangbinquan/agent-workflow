// RFC-731 — a change narrative generation is decided by its row, never by what this process remembers.
//
// Why this guard exists: until RFC-731 three maps of the process held which task was generating, which generation had
// failed and which request was being checked. A restart lost them (a cut-off generation read as "never generated") and a
// second application never saw them (one task was generated twice). The record now decides (design §1, §2); one table
// may stay in memory, the abort controllers of the generations running here (design §2, step 3). `rfc546` only sees module-level
// state, so a table added inside a factory would come back unseen. Locks:
// ① the only collection of the narrative's files and this module's compositions that outlives the call building it is
//    that table; a collection local to one call is not listed;
// ② the table answers no question: every member returns nothing or the attempt's abort signal;
// ③ it is built in one place, once per composition of the workspace insight, not per call;
// ④ the retired names of the in-memory state and of the old narrative files' writer stay gone from this module;
// ⑤ negative controls feed forged sources to the same functions.
//
// Coverage (RFC-294 C12): ③ reads every backend source file; ① reads workspace-insight's `changeNarrative*` files and its
// compositions; ② reads the table's interface; ④ reads workspace-insight. It says nothing about any other module.
// Not recognised by ①: state held in a plain object, an array or a `let`; a collection that leaves its function inside an
// array, a conditional, a property read or another call's result, or that is handed to somebody else as an argument. A
// collection built inside a function that is itself returned counts as outliving, although it may not.
// The behaviour (conditional updates, two applications, restart) is in the `rfc731-change-narrative-*` suites.
import { describe, expect, test } from 'bun:test'
import { resolve } from 'node:path'
import ts from 'typescript'
import { backendUnits, sourceUnit, type SourceUnit } from './census'

const REPO = resolve(import.meta.dir, '../../../..')
const SRC = 'packages/backend/src/'
const WI = SRC + 'modules/workspace-insight/'
const SCOPE =
  /^(?:(?:application|application\/ports|domain|infrastructure)\/changeNarrative\w*\.ts|composition(?:\.ts|\/.+\.ts))$/
const RUNNING_FILE = WI + 'application/changeNarrativeRuns.ts'
const RUNNING = 'RunningNarratives'
const FACTORY = 'createRunningNarratives'
const COLLECTIONS = new Set(['Map', 'Set', 'WeakMap', 'WeakSet'])
const RETIRED = [
  'ChangeNarrativeState',
  'createChangeNarrativeState',
  'getChangeNarrativeStatus',
  'inflightTrigger',
  'readNarrative',
  'writeNarrative',
]
/** `<file> <function> <collection>`: what outlives the call that builds it. */
const EXPECTED = ['application/changeNarrativeRuns.ts createRunningNarratives Map']

function walk(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node)
  node.forEachChild((child) => walk(child, visit))
}

/** The named function or class a node is written in; an arrow function at module level counts as `top level`. */
function owner(node: ts.Node): string {
  for (let at: ts.Node | undefined = node.parent; at !== undefined; at = at.parent)
    if ((ts.isFunctionDeclaration(at) || ts.isClassDeclaration(at)) && at.name !== undefined)
      return at.name.text
  return 'top level'
}

const own = (units: readonly SourceUnit[]) => units.filter(({ path }) => path.startsWith(WI))
const place = (unit: SourceUnit): string =>
  unit.path.slice((unit.path.startsWith(WI) ? WI : SRC).length)

/**
 * Whether a collection outlives the call that builds it: module level, a class, or reachable from what its function
 * returns (directly, through a local constant, inside an object, or captured by a returned function).
 */
function outlivesTheCall(collection: ts.NewExpression): boolean {
  let fn: ts.Node | undefined = collection.parent
  while (fn !== undefined && !ts.isFunctionDeclaration(fn) && !ts.isClassDeclaration(fn))
    fn = fn.parent
  if (fn === undefined || ts.isClassDeclaration(fn)) return true

  let name: string | null = null
  for (let at: ts.Node = collection.parent; at !== fn && !ts.isFunctionLike(at); at = at.parent)
    if (ts.isVariableDeclaration(at) && ts.isIdentifier(at.name)) name = at.name.text

  const locals = new Map<string, ts.Expression>()
  const returned: ts.Expression[] = []
  const scan = (node: ts.Node): void => {
    if (node !== fn && ts.isFunctionLike(node)) return
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer !== undefined
    )
      locals.set(node.name.text, node.initializer)
    if (ts.isReturnStatement(node) && node.expression !== undefined) returned.push(node.expression)
    node.forEachChild(scan)
  }
  scan(fn)

  const seen = new Set<string>()
  const keeps = (value: ts.Node): boolean => {
    if (value === collection) return true
    if (ts.isIdentifier(value)) {
      if (value.text === name) return true
      const initializer = locals.get(value.text)
      if (initializer === undefined || seen.has(value.text)) return false
      seen.add(value.text)
      return keeps(initializer)
    }
    if (ts.isFunctionLike(value)) {
      let found = false
      walk(value, (node) => {
        if (node === collection || (ts.isIdentifier(node) && node.text === name)) found = true
      })
      return found
    }
    if (ts.isObjectLiteralExpression(value))
      return value.properties.some((property) => {
        if (ts.isShorthandPropertyAssignment(property)) return keeps(property.name)
        if (ts.isPropertyAssignment(property)) return keeps(property.initializer)
        if (ts.isSpreadAssignment(property)) return keeps(property.expression)
        return keeps(property)
      })
    if (
      ts.isParenthesizedExpression(value) ||
      ts.isAsExpression(value) ||
      ts.isSatisfiesExpression(value)
    )
      return keeps(value.expression)
    // `Object.freeze({…})` hands its argument on; another call's callbacks (`groups.filter(…)`) end with the call.
    if (ts.isCallExpression(value) && value.expression.getText() === 'Object.freeze')
      return value.arguments.some(keeps)
    return false
  }
  return returned.some(keeps)
}

/** ① `<file> <function> <collection>` of every collection in scope that outlives its call. */
function lastingCollections(units: readonly SourceUnit[]): string[] {
  const found: string[] = []
  for (const unit of own(units)) {
    if (!SCOPE.test(place(unit))) continue
    walk(unit.source, (node) => {
      if (
        ts.isNewExpression(node) &&
        ts.isIdentifier(node.expression) &&
        COLLECTIONS.has(node.expression.text) &&
        outlivesTheCall(node)
      )
        found.push(`${place(unit)} ${owner(node)} ${node.expression.text}`)
    })
  }
  return found.sort()
}

/** ② The members of the table's interface that tell the caller something; `gone` when there is no such interface. */
function answers(units: readonly SourceUnit[]): string[] {
  const found: string[] = []
  let declared = false
  for (const unit of units.filter(({ path }) => path === RUNNING_FILE))
    walk(unit.source, (node) => {
      if (!ts.isInterfaceDeclaration(node) || node.name.text !== RUNNING) return
      declared = true
      for (const member of node.members) {
        const type = ts.isMethodSignature(member) ? member.type?.getText(unit.source) : undefined
        if (type !== 'void' && type !== 'AbortSignal') found.push(member.getText(unit.source))
      }
    })
  return declared ? found : ['gone']
}

/** ③ Every use of the factory but its declaration and its plain imports; `per call` when a nested function holds it. */
function constructions(units: readonly SourceUnit[]): string[] {
  const found: string[] = []
  for (const unit of units) {
    if (!unit.text.includes(FACTORY)) continue
    walk(unit.source, (node) => {
      if (!ts.isIdentifier(node) || node.text !== FACTORY) return
      const { parent } = node
      if (ts.isFunctionDeclaration(parent)) return
      if (ts.isImportSpecifier(parent) && parent.propertyName === undefined) return
      let fn: ts.Node | undefined = parent
      while (fn !== undefined && !ts.isFunctionLike(fn)) fn = fn.parent
      const nested = fn !== undefined && !ts.isFunctionDeclaration(fn)
      found.push(`${place(unit)} ${owner(node)}${nested ? ' per call' : ''}`)
    })
  }
  return found.sort()
}

/** ④ `<file> <name>` of every retired name this module still writes. */
function retired(units: readonly SourceUnit[]): string[] {
  const found = new Set<string>()
  for (const unit of own(units))
    walk(unit.source, (node) => {
      if (ts.isIdentifier(node) && RETIRED.includes(node.text))
        found.add(`${place(unit)} ${node.text}`)
    })
  return [...found].sort()
}

describe('RFC-731 the row decides, the process only aborts', () => {
  test('one table outlives its call, it answers nothing, it is built once, and the old state is gone', () => {
    const units = backendUnits(REPO)
    expect(units.length).toBeGreaterThanOrEqual(3000)
    expect(lastingCollections(units)).toEqual(EXPECTED)
    expect(answers(units)).toEqual([])
    expect(constructions(units)).toEqual([
      'composition/taskWorkspaceInsight.ts composeTaskWorkspaceInsight',
    ])
    expect(retired(units)).toEqual([])
  }, 60_000)
})

describe('RFC-731 negative controls: each way back to in-memory state is recognised', () => {
  const NARRATIVE = WI + 'application/changeNarrative.ts'

  test('① a table a factory returns, whichever file of the narrative holds it', () => {
    expect(
      lastingCollections([
        sourceUnit(
          NARRATIVE,
          'export function createFlights() { return { byTask: new Map<string, number>() } }',
        ),
        sourceUnit(
          WI + 'infrastructure/changeNarrativeRecords.ts',
          'const known = new Set<string>()\nexport class Records { private last = new WeakMap() }',
        ),
      ]),
    ).toEqual([
      'application/changeNarrative.ts createFlights Map',
      'infrastructure/changeNarrativeRecords.ts Records WeakMap',
      'infrastructure/changeNarrativeRecords.ts top level Set',
    ])
  })

  test('① a table that leaves through a local constant, or captured by a returned method', () => {
    expect(
      lastingCollections([
        sourceUnit(
          WI + 'composition/narrative.ts',
          [
            'export function composeHeld() {',
            '  const failures = new Map<string, string>()',
            '  const state = { failures }',
            '  return Object.freeze(state)',
            '}',
            'export function composeAsked() {',
            '  const checking = new Set<string>()',
            '  return { busy(id: string) { return checking.has(id) } }',
            '}',
          ].join('\n'),
        ),
      ]),
    ).toEqual([
      'composition/narrative.ts composeAsked Set',
      'composition/narrative.ts composeHeld Map',
    ])
  })

  test('① a collection that ends with its call is no state', () => {
    expect(
      lastingCollections([
        sourceUnit(
          NARRATIVE,
          'function trim(gs: string[]) { const keys = new Set(gs); return { groups: gs.filter((g) => keys.has(g)) } }',
        ),
      ]),
    ).toEqual([])
  })

  test('② a member that answers a question, and an interface that is gone', () => {
    expect(
      answers([
        sourceUnit(
          RUNNING_FILE,
          'export interface RunningNarratives { has(id: string): boolean; readonly size: number; abort(id: string): void }',
        ),
      ]),
    ).toEqual(['has(id: string): boolean;', 'readonly size: number;'])
    expect(answers([sourceUnit(RUNNING_FILE, 'export type Other = string')])).toEqual(['gone'])
  })

  test('③ a table held by a module, built per call, or reached through another name', () => {
    expect(
      constructions([
        sourceUnit(WI + 'composition/held.ts', 'export const held = createRunningNarratives()'),
        sourceUnit(
          WI + 'composition/perCall.ts',
          'function compose() { return { cancel: () => use(createRunningNarratives()) } }',
        ),
        sourceUnit(
          SRC + 'bootstrap/other.ts',
          "import { createRunningNarratives as make } from '@/modules/workspace-insight/application/changeNarrativeRuns'",
        ),
      ]),
    ).toEqual([
      'bootstrap/other.ts top level',
      'composition/held.ts top level',
      'composition/perCall.ts compose per call',
    ])
  })

  test('④ a retired name', () => {
    expect(retired([sourceUnit(WI + 'application/x.ts', 'const inflightTrigger = 1')])).toEqual([
      'application/x.ts inflightTrigger',
    ])
  })
})
