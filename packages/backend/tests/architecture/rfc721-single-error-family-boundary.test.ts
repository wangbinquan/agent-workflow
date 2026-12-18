// RFC-721 (RFC-294 W9-C2 step 1) — the decidable exit gates of "one error family, platform's http / errors without
// business words" (design §0 item 9). G1 is the extended vocabulary scan (`rfc719-platform-business-vocabulary-boundary`),
// G4 the behaviour comparison (`tests/rfc721-single-error-family-behaviour.test.ts`), G5 the RFC-662 oracle
// (`tests/rfc662-transport-neutral-error-categories-boundary.test.ts`). This file locks:
//   G2 `EXEMPT_MOUNTS` holds only the platform's own mounts; the owner-declared exact-path middleware mounts of the
//      composed application are exactly task-execution's `/api/tasks/:id`, with a reason; the coverage check lets a
//      declared mount's ALL row through and nothing else (an undeclared exact `/api/` ALL mount still fails the boot);
//   G3 `UserAccessError` is a `DomainError` whose category is its kind; `errorResponse.ts` has the domain branch and the
//      internal fallback only; identity-access's inbound layer converts no account error; the shared state machine is
//      called only through task-execution's translation;
//   G6 the multipart launch parser is task-execution's (`inbound/http/multipartLaunch.ts`), imported by exactly its two
//      users, and `platform/http` holds no copy;
//   G7 `toPublicError` / `PublicErrorDTO` exist nowhere in `packages/backend/src`; `publicError.ts` exports only the
//      declarable codes and their definitions (G7's other half, "no second category → status table", is the existing
//      RFC-662 AC-2 test in `tests/rfc662-transport-neutral-error-categories-boundary.test.ts`).
// Every structural predicate runs on forged negative fixtures first.
//
// Coverage (C12): G3's call-site and inbound scans and G6 / G7 read every source file of `packages/backend/src` (corpus
// floor 3000); G2's runtime half composes the real application (`buildContractHarness`).
import { describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { posix, resolve } from 'node:path'
import ts from 'typescript'
import { Hono } from 'hono'
import { ValidationError, DomainError } from '@/platform/errors/domainErrors'
import {
  EXEMPT_MOUNTS,
  registerRouteMiddleware,
  routeMetaCoverage,
} from '@/platform/http/routeRegistry'
import { declaredExactPathMiddleware } from '@/platform/operations/boundOperationInvoker'
import { UserAccessError } from '@/modules/identity-access/domain/userAccessError'
import { nodeRunTransitionTarget } from '@/modules/task-execution/domain/nodeRunTransitionRefusal'
import { buildContractHarness } from '../contracts/harness'
import { useScopedRouteRegistry } from '../helpers/scopedRouteRegistry'
import { backendUnits, sourceUnit, type SourceUnit } from './census'

const REPO = resolve(import.meta.dir, '..', '..', '..', '..')
const SRC = 'packages/backend/src/'
const units = backendUnits(REPO)
const byPath = new Map(units.map((unit) => [unit.path, unit]))
const unitAt = (rel: string): SourceUnit => {
  const unit = byPath.get(`${SRC}${rel}`)
  if (unit === undefined) throw new Error(`missing ${rel}`)
  return unit
}
const fabricated = (rel: string, text: string): SourceUnit => sourceUnit(`${SRC}${rel}`, text)

function walk(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node)
  node.forEachChild((child) => walk(child, visit))
}

/** Module specifiers of a file (static imports, re-exports, dynamic imports), resolved to `src`-relative paths. */
function importTargets(unit: SourceUnit): string[] {
  const from = posix.dirname(unit.path.slice(SRC.length))
  const targets: string[] = []
  walk(unit.source, (node) => {
    let specifier: string | undefined
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier)
    )
      specifier = node.moduleSpecifier.text
    else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments[0] !== undefined &&
      ts.isStringLiteralLike(node.arguments[0])
    )
      specifier = node.arguments[0].text
    if (specifier === undefined) return
    if (specifier.startsWith('@/')) targets.push(specifier.slice(2).replace(/\.ts$/, ''))
    else if (specifier.startsWith('.'))
      targets.push(posix.normalize(posix.join(from, specifier)).replace(/\.ts$/, ''))
  })
  return targets
}

// ---------------------------------------------------------------------------------------------------------------------
// G2

describe('RFC-721 G2 exact-path middleware mounts are declared by their owner', () => {
  test('EXEMPT_MOUNTS holds only the platform’s own mounts', () => {
    expect([...EXEMPT_MOUNTS].sort()).toEqual(['*', '/api/mcp'])
  })

  test('the composed application declares exactly task-execution’s /api/tasks/:id, with a reason', async () => {
    const harness = await buildContractHarness()
    const declared = declaredExactPathMiddleware(harness.app)
    expect(declared.map((mount) => mount.path)).toEqual(['/api/tasks/:id'])
    expect(declared.every((mount) => mount.reason.trim().length >= 20)).toBe(true)
    // The real mount table has that ALL row, and the coverage check passes with the declaration and fails without it.
    const mounted = harness.app.routes.map((route) => ({ method: route.method, path: route.path }))
    expect(mounted).toContainEqual({ method: 'ALL', path: '/api/tasks/:id' })
    expect(routeMetaCoverage(mounted, declared).undeclaredRoutes).toEqual([])
    expect(routeMetaCoverage(mounted).undeclaredRoutes).toEqual(['ALL /api/tasks/:id'])
  })

  test('only task-execution’s task routes spell an exact-path reason (static)', () => {
    const sites = units
      .filter((unit) => unit.text.includes('exactPathReason'))
      .map((unit) => unit.path.slice(SRC.length))
      .sort()
    expect(sites).toEqual([
      'modules/task-execution/inbound/http/taskRoutes.ts',
      'platform/http/routeRegistry.ts',
      'platform/operations/boundOperationInvoker.ts',
    ])
  })

  test('a declaration lets the ALL row through and nothing else; an undeclared exact ALL mount fails', () => {
    useScopedRouteRegistry({ reset: true })
    const declared = [{ path: '/api/x/:id' }]
    expect(
      routeMetaCoverage(
        [
          { method: 'ALL', path: '/api/x/:id' },
          { method: 'PATCH', path: '/api/x/:id' },
          { method: 'ALL', path: '/api/y' },
          { method: 'ALL', path: '/api/x/:id/*' },
        ],
        declared,
      ).undeclaredRoutes,
    ).toEqual(['ALL /api/y', 'PATCH /api/x/:id'])
  })

  test('a declaration needs a reason and an exact /api/ path', () => {
    const app = new Hono()
    const next = async (_c: unknown, go: () => Promise<void>) => go()
    expect(() =>
      registerRouteMiddleware(app, '/api/x/:id', next, { exactPathReason: ' ' }),
    ).toThrow()
    expect(() =>
      registerRouteMiddleware(app, '/api/x/:id/*', next, { exactPathReason: 'a wildcard' }),
    ).toThrow()
    expect(() =>
      registerRouteMiddleware(app, '/ui/x', next, { exactPathReason: 'not under /api/' }),
    ).toThrow()
    registerRouteMiddleware(app, '/api/x/:id', next, { exactPathReason: 'a gate, not an endpoint' })
    registerRouteMiddleware(app, '/api/x/:id/*', next)
    expect(declaredExactPathMiddleware(app)).toEqual([
      { path: '/api/x/:id', reason: 'a gate, not an endpoint' },
    ])
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// G3

/** `instanceof` right-hand names and string-literal comparisons of a file (the handler's branches). */
function handlerBranches(unit: SourceUnit): { instanceOf: string[]; literalComparisons: string[] } {
  const instanceOf: string[] = []
  const literalComparisons: string[] = []
  walk(unit.source, (node) => {
    if (!ts.isBinaryExpression(node)) return
    const operator = node.operatorToken.kind
    if (operator === ts.SyntaxKind.InstanceOfKeyword)
      instanceOf.push(node.right.getText(unit.source))
    if (
      (operator === ts.SyntaxKind.EqualsEqualsEqualsToken ||
        operator === ts.SyntaxKind.ExclamationEqualsEqualsToken) &&
      (ts.isStringLiteralLike(node.left) || ts.isStringLiteralLike(node.right))
    )
      literalComparisons.push(node.getText(unit.source))
  })
  return { instanceOf, literalComparisons }
}

/** Class declarations `UserAccessError` and the class each extends. */
function heritageOf(unit: SourceUnit, name: string): string | null {
  let base: string | null = null
  walk(unit.source, (node) => {
    if (ts.isClassDeclaration(node) && node.name?.text === name)
      base =
        node.heritageClauses
          ?.find((clause) => clause.token === ts.SyntaxKind.ExtendsKeyword)
          ?.types[0]?.expression.getText(unit.source) ?? null
  })
  return base
}

/**
 * Files that reach the shared state machine's `nextNodeRunStatus`: a call by that name, an import of it (aliased ones
 * included, implementation gate N6) or a member access such as `shared.nextNodeRunStatus(…)`.
 */
function stateMachineCallers(list: readonly SourceUnit[]): string[] {
  const found = new Set<string>()
  for (const unit of list)
    walk(unit.source, (node) => {
      const reaches =
        (ts.isCallExpression(node) &&
          ts.isIdentifier(node.expression) &&
          node.expression.text === 'nextNodeRunStatus') ||
        (ts.isImportSpecifier(node) &&
          (node.propertyName ?? node.name).text === 'nextNodeRunStatus') ||
        (ts.isPropertyAccessExpression(node) && node.name.text === 'nextNodeRunStatus')
      if (reaches) found.add(unit.path.slice(SRC.length))
    })
  return [...found].sort()
}

/** identity-access inbound files that name the account error (a converter, a mapper or a check). */
function inboundAccountErrorReaders(list: readonly SourceUnit[]): string[] {
  return list
    .filter((unit) => unit.path.startsWith(`${SRC}modules/identity-access/inbound/`))
    .filter((unit) => /\bUserAccessError\b/.test(unit.text))
    .map((unit) => unit.path.slice(SRC.length))
    .sort()
}

describe('RFC-721 G3 one error family', () => {
  test('corpus: every backend source file', () => {
    expect(units.length).toBeGreaterThanOrEqual(3000)
  })

  test('UserAccessError is a DomainError whose category is its kind', () => {
    expect(
      heritageOf(unitAt('modules/identity-access/domain/userAccessError.ts'), 'UserAccessError'),
    ).toBe('DomainError')
    for (const kind of ['validation', 'conflict', 'forbidden', 'not-found'] as const) {
      const error = new UserAccessError(kind, 'c', 'm')
      expect(error).toBeInstanceOf(DomainError)
      expect([error.kind, error.category, error.name]).toEqual([kind, kind, 'UserAccessError'])
    }
  })

  test('errorResponse.ts has the domain branch and the internal fallback only', () => {
    expect(handlerBranches(unitAt('platform/http/errorResponse.ts'))).toEqual({
      instanceOf: ['DomainError'],
      literalComparisons: [],
    })
  })

  test('identity-access’s inbound layer converts no account error; only task-execution’s translation calls the state machine', () => {
    expect(inboundAccountErrorReaders(units)).toEqual([])
    expect(stateMachineCallers(units)).toEqual([
      'modules/task-execution/domain/nodeRunTransitionRefusal.ts',
    ])
  })

  test('the translation keeps the code and the message and rethrows anything else', () => {
    let refusal: unknown
    try {
      nodeRunTransitionTarget('done', { kind: 'mark-running' })
    } catch (error) {
      refusal = error
    }
    expect(refusal).toBeInstanceOf(ValidationError)
    expect([
      (refusal as ValidationError).code,
      (refusal as ValidationError).message,
      (refusal as ValidationError).details,
    ]).toEqual([
      'illegal-node-run-transition',
      "illegal node_run transition: from='done' via event='mark-running' (cur is terminal)",
      undefined,
    ])
    expect(nodeRunTransitionTarget('pending', { kind: 'mark-running' })).toBe('running')
    // An event the table does not know is a refusal too; a malformed call is not, and is rethrown as it is.
    expect(() => nodeRunTransitionTarget('pending', { kind: 'no-such-event' } as never)).toThrow(
      ValidationError,
    )
    expect(() => nodeRunTransitionTarget('pending', undefined as never)).toThrow(TypeError)
  })

  test('negative fixtures: HEAD’s handler branches, a subclass of Error, a mapper and a direct caller are caught', () => {
    expect(
      handlerBranches(
        fabricated(
          'platform/http/errorResponse.ts',
          [
            'if (err instanceof DomainError) return a',
            "if (err instanceof Error && err.code === 'illegal-node-run-transition') return b",
            "if (!(err instanceof Error) || err.name !== 'UserAccessError') return false",
          ].join('\n'),
        ),
      ),
    ).toEqual({
      instanceOf: ['DomainError', 'Error', 'Error'],
      literalComparisons: [
        "err.code === 'illegal-node-run-transition'",
        "err.name !== 'UserAccessError'",
      ],
    })
    expect(
      heritageOf(
        fabricated(
          'modules/identity-access/domain/userAccessError.ts',
          'export class UserAccessError extends Error {}',
        ),
        'UserAccessError',
      ),
    ).toBe('Error')
    expect(
      inboundAccountErrorReaders([
        fabricated(
          'modules/identity-access/inbound/http/userRoutes.ts',
          'if (!(error instanceof UserAccessError)) throw error',
        ),
        fabricated('modules/identity-access/application/x.ts', 'throw new UserAccessError()'),
      ]),
    ).toEqual(['modules/identity-access/inbound/http/userRoutes.ts'])
    expect(
      stateMachineCallers([
        fabricated(
          'modules/task-execution/infrastructure/nodeRunLifecycleTransition.ts',
          "import { nextNodeRunStatus } from '@agent-workflow/shared'\nconst to = nextNodeRunStatus(from, event)",
        ),
        fabricated('modules/task-execution/infrastructure/y.ts', '// nextNodeRunStatus(a, b)'),
        fabricated(
          'modules/task-execution/infrastructure/z.ts',
          "import { nextNodeRunStatus as next } from '@agent-workflow/shared'\nconst to = next(from, event)",
        ),
        fabricated(
          'modules/task-execution/infrastructure/w.ts',
          "import * as shared from '@agent-workflow/shared'\nconst to = shared.nextNodeRunStatus(from, event)",
        ),
      ]),
    ).toEqual([
      'modules/task-execution/infrastructure/nodeRunLifecycleTransition.ts',
      'modules/task-execution/infrastructure/w.ts',
      'modules/task-execution/infrastructure/z.ts',
    ])
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// G6, G7

const PARSER = 'modules/task-execution/inbound/http/multipartLaunch'

function parserImporters(list: readonly SourceUnit[]): string[] {
  return list
    .filter((unit) => importTargets(unit).includes(PARSER))
    .map((unit) => unit.path.slice(SRC.length))
    .sort()
}

/** Declarations of, or references to, the retired second mapping. */
function retiredMapping(list: readonly SourceUnit[]): string[] {
  const found = new Set<string>()
  for (const unit of list)
    walk(unit.source, (node) => {
      if (ts.isIdentifier(node) && ['toPublicError', 'PublicErrorDTO'].includes(node.text))
        found.add(`${unit.path.slice(SRC.length)}: ${node.text}`)
    })
  return [...found].sort()
}

function exportedNames(unit: SourceUnit): string[] {
  const names: string[] = []
  for (const statement of unit.source.statements) {
    const exported =
      ts.canHaveModifiers(statement) &&
      (ts.getModifiers(statement)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false)
    if (ts.isExportDeclaration(statement) && statement.exportClause !== undefined)
      if (ts.isNamedExports(statement.exportClause))
        for (const element of statement.exportClause.elements) names.push(element.name.text)
    if (!exported) continue
    if (ts.isVariableStatement(statement))
      for (const declaration of statement.declarationList.declarations)
        if (ts.isIdentifier(declaration.name)) names.push(declaration.name.text)
    if (
      (ts.isFunctionDeclaration(statement) ||
        ts.isClassDeclaration(statement) ||
        ts.isInterfaceDeclaration(statement) ||
        ts.isTypeAliasDeclaration(statement)) &&
      statement.name !== undefined
    )
      names.push(statement.name.text)
  }
  return names.sort()
}

describe('RFC-721 G6 / G7 the parser is task-execution’s; the second mapping is gone', () => {
  test('G6: the parser lives in task-execution’s inbound layer and has exactly its two users', () => {
    expect(existsSync(resolve(REPO, SRC, 'platform/http/multipartLaunch.ts'))).toBe(false)
    expect(byPath.has(`${SRC}${PARSER}.ts`)).toBe(true)
    // No copy under another name (implementation gate N5: an exact file count would fail on any unrelated new file).
    expect(
      units
        .filter((unit) => unit.path.startsWith(`${SRC}platform/http/`))
        .filter((unit) => exportedNames(unit).includes('parseMultipartLaunch'))
        .map((unit) => unit.path),
    ).toEqual([])
    expect(parserImporters(units)).toEqual([
      'modules/task-execution/composition/taskRouteOperations.ts',
      'modules/task-execution/inbound/http/agentTaskLaunchRoutes.ts',
    ])
  })

  test('G7: no toPublicError / PublicErrorDTO; publicError.ts keeps only the declarable codes', () => {
    expect(retiredMapping(units)).toEqual([])
    expect(exportedNames(unitAt('platform/errors/publicError.ts'))).toEqual([
      'PUBLIC_ERROR_DEFINITIONS',
      'PublicErrorCode',
    ])
  })

  test('negative fixtures: an importer by alias and by relative path, and the retired names, are caught', () => {
    expect(
      parserImporters([
        fabricated(
          'modules/task-execution/inbound/http/agentTaskLaunchRoutes.ts',
          "import { parseMultipartLaunch } from './multipartLaunch'",
        ),
        fabricated(
          'modules/memory/inbound/http/x.ts',
          "import { parseMultipartLaunch } from '@/modules/task-execution/inbound/http/multipartLaunch'",
        ),
        fabricated(
          'platform/http/y.ts',
          "import { parseMultipartLaunch } from './multipartLaunch'",
        ),
      ]),
    ).toEqual([
      'modules/memory/inbound/http/x.ts',
      'modules/task-execution/inbound/http/agentTaskLaunchRoutes.ts',
    ])
    expect(
      retiredMapping([
        fabricated(
          'platform/errors/publicError.ts',
          'export function toPublicError(e: unknown) {}\nexport type PublicErrorDTO = {}',
        ),
        fabricated('platform/errors/z.ts', "const note = 'toPublicError'"),
      ]),
    ).toEqual([
      'platform/errors/publicError.ts: PublicErrorDTO',
      'platform/errors/publicError.ts: toPublicError',
    ])
  })
})
