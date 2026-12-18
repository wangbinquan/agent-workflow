// RFC-720 (RFC-294 S21 step 2) — the employee case membership rules are digital-employee's application, not bootstrap's.
//
// Why this guard exists: until RFC-720 `bootstrap/daemonModules/digitalEmployee.ts` held four rules of the case
// membership (RFC-330 D19 / D20; RFC-671 and RFC-674 left them to digital-employee's successor): the active-account
// check (`members-user-invalid`), the members panel (owner, members, `canManage`, `canOperate`), the replacement (gate,
// check, planner, write, before ∪ after audience, announcement, panel) and the graph design's "case changed" audience.
// RFC-720 moves them verbatim to `modules/digital-employee/application/caseMembership.ts` behind three ports the root
// binds (identity-access's user directory, Collaboration's replacement rule, the tasks-list topic). This guard locks:
// ① no bootstrap file holds a membership rule: no call of the replacement rule, no case member read or write, no
//    `visibleUserIds` built, no `members-user-invalid` / owner-gate error, no system-user or manage-gate reference in the
//    employee bundle — over every bootstrap file (corpus witness);
// ② the use case is declared once, in digital-employee's application, with its four operations and both error sites;
//    it and its port file import no other module, no infrastructure / inbound / composition and no persistence;
// ③ the replacement keeps its order (gate → active check → current rows → planner → one write → audience →
//    announcement → panel) and the graph design's announcement stays fire-and-forget with the `.catch` that logs
//    `graph design refresh unavailable`;
// ④ the root binds it exactly once (the employee bundle): directory, planner and the two frames there; the route
//    persistence and the graph design's `changed` forward to it.
// Every criterion has a negative control on altered text.
import { describe, expect, test } from 'bun:test'
import { resolve } from 'node:path'
import ts from 'typescript'
import { backendUnits, sourceUnit, type SourceUnit } from './architecture/census'

const REPO_ROOT = resolve(import.meta.dir, '../../..')
const SRC = 'packages/backend/src/'
const BUNDLE = `${SRC}bootstrap/daemonModules/digitalEmployee.ts`
const USE_CASE = `${SRC}modules/digital-employee/application/caseMembership.ts`
const PORTS = `${SRC}modules/digital-employee/application/ports/caseMembership.ts`
const CORPUS_TIMEOUT = 60_000

const visit = (node: ts.Node, fn: (node: ts.Node) => void): void => {
  fn(node)
  ts.forEachChild(node, (child) => visit(child, fn))
}
const flat = (text: string) => text.replace(/\s+/g, ' ').trim()
const calleeText = (call: ts.CallExpression, source: ts.SourceFile) =>
  flat(call.expression.getText(source))
const lastName = (expression: ts.Expression): string | null =>
  ts.isIdentifier(expression)
    ? expression.text
    : ts.isPropertyAccessExpression(expression)
      ? expression.name.text
      : null

/** Calls, by the callee's last name, that read or write the case membership (only the use case and case access may). */
const MEMBER_ACCESS = new Set(['listCaseMembers', 'replaceCaseMembers', 'getCaseMemberRole'])

/** ①: membership rules found in bootstrap files. */
export function bootstrapRuleFindings(units: readonly SourceUnit[]): string[] {
  const findings: string[] = []
  for (const { path, source } of units) {
    if (!path.startsWith(`${SRC}bootstrap/`)) continue
    const at = (node: ts.Node) =>
      `${path.slice(SRC.length)}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`
    visit(source, (node) => {
      if (ts.isCallExpression(node)) {
        const name = lastName(node.expression)
        if (name === 'planMembersReplacement')
          findings.push(`${at(node)}: calls the replacement rule`)
        if (name !== null && MEMBER_ACCESS.has(name)) findings.push(`${at(node)}: calls ${name}`)
        if (name === 'lookup' && path === BUNDLE) findings.push(`${at(node)}: looks accounts up`)
      }
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.name.text === 'visibleUserIds'
      )
        findings.push(`${at(node)}: builds visibleUserIds`)
      if (
        (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
        node.text === 'members-user-invalid'
      )
        findings.push(`${at(node)}: raises members-user-invalid`)
      if (path !== BUNDLE) return
      if (ts.isNewExpression(node) && lastName(node.expression) === 'Set')
        findings.push(`${at(node)}: builds a set`)
      if (
        ts.isIdentifier(node) &&
        ['SYSTEM_USER_ID', 'canManageCaseMembers', 'ForbiddenError', 'ValidationError'].includes(
          node.text,
        )
      )
        findings.push(`${at(node)}: names ${node.text}`)
    })
  }
  return [...new Set(findings)].sort()
}

/** The function declarations within a node (nested ones included), by name. */
const functionsOf = (root: ts.Node): Map<string, ts.FunctionDeclaration> => {
  const out = new Map<string, ts.FunctionDeclaration>()
  visit(root, (node) => {
    if (ts.isFunctionDeclaration(node) && node.name !== undefined) out.set(node.name.text, node)
  })
  return out
}

const OPERATIONS = [
  'assertActiveMembers',
  'getCaseMembers',
  'updateCaseMembers',
  'announceCaseChanged',
]
/** What the use case and its ports may import (the context's own files are relative). */
const ALLOWED_IMPORTS = [
  '@agent-workflow/shared',
  '@/platform/errors/domainErrors',
  '@/platform/logging/logger',
  './caseAccess',
  './ports/caseMembership',
]

/** ②: where the use case is declared and what it and its ports import. */
export function placementFindings(units: readonly SourceUnit[]): string[] {
  const findings: string[] = []
  const declaring: string[] = []
  for (const { path, source } of units) {
    for (const statement of source.statements)
      if (ts.isFunctionDeclaration(statement) && statement.name?.text === 'createCaseMembership')
        declaring.push(path.slice(SRC.length))
  }
  if (declaring.join() !== USE_CASE.slice(SRC.length))
    findings.push(`createCaseMembership declared in: ${declaring.sort().join(', ') || '-'}`)
  const useCase = units.find((unit) => unit.path === USE_CASE)
  const ports = units.find((unit) => unit.path === PORTS)
  if (useCase === undefined || ports === undefined)
    return [...findings, 'use case or ports missing']
  const factory = functionsOf(useCase.source).get('createCaseMembership')
  const inner = factory === undefined ? new Map() : functionsOf(factory)
  for (const name of OPERATIONS) if (!inner.has(name)) findings.push(`operation missing: ${name}`)
  const errors: string[] = []
  visit(useCase.source, (node) => {
    if (
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.arguments?.[0] !== undefined &&
      ts.isStringLiteral(node.arguments[0])
    )
      errors.push(`${node.expression.text}:${node.arguments[0].text}`)
  })
  if (errors.sort().join() !== 'ForbiddenError:forbidden,ValidationError:members-user-invalid')
    findings.push(`use case error sites: ${errors.join(', ') || '-'}`)
  for (const unit of [useCase, ports])
    for (const statement of unit.source.statements)
      if (
        (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) &&
        statement.moduleSpecifier !== undefined &&
        ts.isStringLiteral(statement.moduleSpecifier) &&
        !ALLOWED_IMPORTS.includes(statement.moduleSpecifier.text)
      )
        findings.push(`${unit.path.slice(SRC.length)} imports ${statement.moduleSpecifier.text}`)
  return findings.sort()
}

/** The flattened statements of a function body, each with its index. */
const statementsOf = (fn: ts.FunctionDeclaration | undefined): string[] =>
  fn?.body === undefined ? [] : fn.body.statements.map((s) => flat(s.getText(fn.getSourceFile())))

/** In order, one statement each (by prefix). */
const UPDATE_ORDER = [
  'if (!canManageCaseMembers(viewer, row)) {',
  'await assertActiveMembers(body)',
  'const current = await runtime.queries.listCaseMembers(row.id)',
  'const plan = deps.planner({',
  'const committed = await runtime.commands.replaceCaseMembers({',
  'const visibleUserIds = new Set<string>()',
  'deps.announcements.membersChanged(',
  'return await getCaseMembers(viewer, runtime, { ...row, ownerUserId: plan.nextOwner })',
]

/** ③: the replacement's order and the graph design announcement's shape. */
export function orderFindings(useCase: SourceUnit): string[] {
  const findings: string[] = []
  const factory = functionsOf(useCase.source)
  const update = statementsOf(factory.get('updateCaseMembers'))
  let previous = -1
  for (const marker of UPDATE_ORDER) {
    const hits = update.flatMap((statement, index) => (statement.startsWith(marker) ? [index] : []))
    if (hits.length !== 1) findings.push(`updateCaseMembers: ${hits.length} × ${marker}`)
    else if (hits[0]! <= previous) findings.push(`updateCaseMembers: ${marker} out of order`)
    else previous = hits[0]!
  }
  const writes = update.join('\n').split('replaceCaseMembers(').length - 1
  if (writes !== 1) findings.push(`updateCaseMembers: ${writes} writes`)
  if (!update.includes('deps.announcements.membersChanged(row.id, visibleUserIds)'))
    findings.push('updateCaseMembers: the announcement does not carry the case and its audience')
  const announce = factory.get('announceCaseChanged')
  const body = statementsOf(announce)
  if (body.length !== 1 || !body[0]!.startsWith('void Promise.all('))
    findings.push('announceCaseChanged: not one unawaited statement')
  else if (
    !body[0]!.includes(
      ".catch((error) => deps.log.warn('graph design refresh unavailable', { caseId, error: String(error) }),",
    ) ||
    !body[0]!.includes('deps.announcements.caseChanged(caseId, visibleUserIds)')
  )
    findings.push('announceCaseChanged: announcement or logged catch missing')
  if (announce !== undefined) {
    let awaited = false
    visit(announce, (node) => {
      if (ts.isAwaitExpression(node)) awaited = true
    })
    if (awaited || announce.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword))
      findings.push('announceCaseChanged: awaits')
  }
  return findings
}

/** ④: the root's one binding and the two forwards. */
export function bindingFindings(units: readonly SourceUnit[]): string[] {
  const findings: string[] = []
  const factoryCalls: string[] = []
  for (const { path, source } of units)
    visit(source, (node) => {
      if (ts.isCallExpression(node) && lastName(node.expression) === 'createCaseMembership')
        factoryCalls.push(path.slice(SRC.length))
    })
  if (factoryCalls.join() !== BUNDLE.slice(SRC.length))
    findings.push(`createCaseMembership() called in: ${factoryCalls.sort().join(', ') || '-'}`)
  const bundle = units.find((unit) => unit.path === BUNDLE)
  if (bundle === undefined) return [...findings, 'employee bundle missing']
  const text = flat(bundle.text)
  const expected = [
    'directory: input.core.userDirectory,',
    'planner: planMembersReplacement,',
    "membersChanged: (caseId, visibleUserIds) => input.tasksList.publish( { type: 'employee-case.members.changed', caseId }, { kind: 'employee-case.members-changed-audience', caseId, visibleUserIds }, ),",
    "caseChanged: (caseId, visibleUserIds) => input.tasksList.publish( { type: 'employee-case.changed', caseId }, { kind: 'employee-case.members-changed-audience', caseId, visibleUserIds }, ),",
    'changed: (caseId) => caseMembership.announceCaseChanged(module.runtime, caseId),',
    'getCaseMembers: input.caseMembership.getCaseMembers,',
    'updateCaseMembers: input.caseMembership.updateCaseMembers,',
    'assertMembersUsersActive: input.caseMembership.assertActiveMembers,',
  ]
  for (const binding of expected) {
    const count = text.split(binding).length - 1
    if (count !== 1) findings.push(`employee bundle: ${count} × ${binding}`)
  }
  let publishes = 0
  visit(bundle.source, (node) => {
    if (ts.isCallExpression(node) && calleeText(node, bundle.source) === 'input.tasksList.publish')
      publishes += 1
  })
  if (publishes !== 2) findings.push(`employee bundle: ${publishes} tasks-list publishes`)
  return findings
}

const corpus = (): SourceUnit[] => backendUnits(REPO_ROOT)
const unitOf = (units: readonly SourceUnit[], path: string) => units.find((u) => u.path === path)!
const swap = (units: readonly SourceUnit[], path: string, from: string, to: string) =>
  units.map((u) => {
    if (u.path !== path) return u
    expect(u.text, `${path}: ${from}`).toContain(from)
    return sourceUnit(path, u.text.replace(from, to))
  })

describe('RFC-720 ① bootstrap holds no case membership rule', () => {
  test(
    'every bootstrap file: no replacement call, member access, audience, error site or gate reference',
    () => {
      const units = corpus()
      expect(units.length).toBeGreaterThanOrEqual(3000)
      expect(units.filter((u) => u.path.startsWith(`${SRC}bootstrap/`)).length).toBeGreaterThan(50)
      expect(bootstrapRuleFindings(units)).toEqual([])
    },
    CORPUS_TIMEOUT,
  )

  test('negative controls: the rules put back are reported (forged bootstrap files only)', () => {
    const forged = [
      sourceUnit(
        BUNDLE,
        [
          'export function composeDigitalEmployeeRoutePersistence(input: any, runtime: any, row: any) {',
          '  const people = input.userDirectory.lookup([])',
          '  const plan = planMembersReplacement({ prevOwner: null })',
          '  const current = runtime.queries.listCaseMembers(row.id)',
          '  const visibleUserIds = new Set<string>()',
          "  if (!canManageCaseMembers(input, row)) throw new ForbiddenError('forbidden', 'x')",
          "  throw new ValidationError('members-user-invalid', SYSTEM_USER_ID)",
          '}',
        ].join('\n'),
      ),
      sourceUnit(
        `${SRC}bootstrap/elsewhere.ts`,
        "export const leak = (runtime: any) => runtime.commands.replaceCaseMembers({})\nexport const code = 'members-user-invalid'\n",
      ),
      // Outside bootstrap the same calls are the use case's own business: not reported.
      sourceUnit(
        USE_CASE,
        "export const own = (runtime: any) => runtime.queries.listCaseMembers('case')\n",
      ),
    ]
    expect(bootstrapRuleFindings(forged)).toEqual(
      [
        'bootstrap/daemonModules/digitalEmployee.ts:2: looks accounts up',
        'bootstrap/daemonModules/digitalEmployee.ts:3: calls the replacement rule',
        'bootstrap/daemonModules/digitalEmployee.ts:4: calls listCaseMembers',
        'bootstrap/daemonModules/digitalEmployee.ts:5: builds a set',
        'bootstrap/daemonModules/digitalEmployee.ts:5: builds visibleUserIds',
        'bootstrap/daemonModules/digitalEmployee.ts:6: names ForbiddenError',
        'bootstrap/daemonModules/digitalEmployee.ts:6: names canManageCaseMembers',
        'bootstrap/daemonModules/digitalEmployee.ts:7: names SYSTEM_USER_ID',
        'bootstrap/daemonModules/digitalEmployee.ts:7: names ValidationError',
        'bootstrap/daemonModules/digitalEmployee.ts:7: raises members-user-invalid',
        'bootstrap/elsewhere.ts:1: calls replaceCaseMembers',
        'bootstrap/elsewhere.ts:2: raises members-user-invalid',
      ].sort(),
    )
  })
})

describe('RFC-720 ② the use case is digital-employee’s application', () => {
  test(
    'declared once, four operations, both error sites, imports only its ports, case access, errors, logging types and shared',
    () => {
      expect(placementFindings(corpus())).toEqual([])
    },
    CORPUS_TIMEOUT,
  )

  test('negative controls: a second declaration, a lost operation or error site and a foreign import are reported', () => {
    const units = corpus()
    const copy = [
      ...units,
      sourceUnit(`${SRC}bootstrap/copy.ts`, 'export function createCaseMembership() {}\n'),
    ]
    expect(placementFindings(copy)).toContain(
      'createCaseMembership declared in: bootstrap/copy.ts, modules/digital-employee/application/caseMembership.ts',
    )
    expect(
      placementFindings(
        swap(units, USE_CASE, 'function announceCaseChanged(', 'function announceLater('),
      ),
    ).toContain('operation missing: announceCaseChanged')
    // A forged code, not a real route code: `route-error-code-coverage` counts a code as covered when a test names it.
    expect(
      placementFindings(swap(units, USE_CASE, "'members-user-invalid'", "'rfc720-forged-code'")),
    ).toContain(
      'use case error sites: ForbiddenError:forbidden, ValidationError:rfc720-forged-code',
    )
    expect(
      placementFindings(
        swap(
          units,
          PORTS,
          "import type { AssignableTaskMemberRole, UserPublic } from '@agent-workflow/shared'",
          "import type { AssignableTaskMemberRole, UserPublic } from '@agent-workflow/shared'\nimport type { PublicUserDirectory } from '@/modules/identity-access/application/ports/userAccessRepository'",
        ),
      ),
    ).toContain(
      'modules/digital-employee/application/ports/caseMembership.ts imports @/modules/identity-access/application/ports/userAccessRepository',
    )
    expect(
      placementFindings(
        swap(
          units,
          USE_CASE,
          "import { ForbiddenError, ValidationError } from '@/platform/errors/domainErrors'",
          "import { ForbiddenError, ValidationError } from '@/platform/errors/domainErrors'\nimport { planMembersReplacement } from '@/modules/collaboration/composition'",
        ),
      ),
    ).toContain(
      'modules/digital-employee/application/caseMembership.ts imports @/modules/collaboration/composition',
    )
  })
})

describe('RFC-720 ③ the replacement’s order and the graph design announcement’s shape', () => {
  test(
    'gate → check → rows → planner → write → audience → announcement → panel; the announcement unawaited with its logged catch',
    () => {
      expect(orderFindings(unitOf(corpus(), USE_CASE))).toEqual([])
    },
    CORPUS_TIMEOUT,
  )

  test('negative controls: a moved announcement, a second write, an awaited or uncaught case announcement are reported', () => {
    const units = corpus()
    const useCase = unitOf(units, USE_CASE)
    const late = sourceUnit(
      USE_CASE,
      useCase.text
        .replace('    deps.announcements.membersChanged(row.id, visibleUserIds)\n', '')
        .replace(
          '    return await getCaseMembers(viewer, runtime, { ...row, ownerUserId: plan.nextOwner })\n',
          '    const panel = await getCaseMembers(viewer, runtime, { ...row, ownerUserId: plan.nextOwner })\n    deps.announcements.membersChanged(row.id, visibleUserIds)\n    return panel\n',
        ),
    )
    expect(orderFindings(late)).toEqual(
      expect.arrayContaining([
        'updateCaseMembers: 0 × return await getCaseMembers(viewer, runtime, { ...row, ownerUserId: plan.nextOwner })',
      ]),
    )
    const audience = sourceUnit(
      USE_CASE,
      useCase.text.replace(
        'deps.announcements.membersChanged(row.id, visibleUserIds)',
        'deps.announcements.membersChanged(row.id, new Set([viewer.user.id]))',
      ),
    )
    expect(orderFindings(audience)).toContain(
      'updateCaseMembers: the announcement does not carry the case and its audience',
    )
    const early = sourceUnit(
      USE_CASE,
      useCase.text.replace(
        '    await assertActiveMembers(body)\n',
        '    deps.announcements.membersChanged(row.id, new Set())\n    await assertActiveMembers(body)\n',
      ),
    )
    expect(orderFindings(early)).toContain(
      'updateCaseMembers: 2 × deps.announcements.membersChanged(',
    )
    const twice = sourceUnit(
      USE_CASE,
      useCase.text.replace(
        '    const visibleUserIds = new Set<string>()\n',
        '    await runtime.commands.replaceCaseMembers({ caseId: row.id, ownerUserId: null, members: [], addedBy: viewer.user.id, now: 0 })\n    const visibleUserIds = new Set<string>()\n',
      ),
    )
    expect(orderFindings(twice)).toContain('updateCaseMembers: 2 writes')
    const awaited = sourceUnit(
      USE_CASE,
      useCase.text
        .replace('  function announceCaseChanged(', '  async function announceCaseChanged(')
        .replace(
          '  ): void {\n    void Promise.all(',
          '  ): Promise<void> {\n    await Promise.all(',
        ),
    )
    expect(orderFindings(awaited)).toEqual(
      expect.arrayContaining([
        'announceCaseChanged: not one unawaited statement',
        'announceCaseChanged: awaits',
      ]),
    )
    const uncaught = sourceUnit(
      USE_CASE,
      useCase.text.replace(
        "deps.log.warn('graph design refresh unavailable'",
        "deps.log.warn('graph design refresh failed'",
      ),
    )
    expect(orderFindings(uncaught)).toContain(
      'announceCaseChanged: announcement or logged catch missing',
    )
  })
})

describe('RFC-720 ④ the root binds the use case once and forwards to it', () => {
  test(
    'one factory call, in the employee bundle: directory, planner, both frames; the graph and the routes forward',
    () => {
      expect(bindingFindings(corpus())).toEqual([])
    },
    CORPUS_TIMEOUT,
  )

  test('negative controls: a second binding, a frame built elsewhere and a lost forward are reported', () => {
    const units = corpus()
    expect(
      bindingFindings([
        ...units,
        sourceUnit(`${SRC}bootstrap/daemonApplication2.ts`, 'createCaseMembership({} as never)\n'),
      ]),
    ).toContain(
      'createCaseMembership() called in: bootstrap/daemonApplication2.ts, bootstrap/daemonModules/digitalEmployee.ts',
    )
    expect(
      bindingFindings(
        swap(
          units,
          BUNDLE,
          'changed: (caseId) => caseMembership.announceCaseChanged(module.runtime, caseId),',
          "changed: (caseId) => input.tasksList.publish({ type: 'employee-case.changed', caseId }),",
        ),
      ),
    ).toEqual(
      expect.arrayContaining([
        'employee bundle: 0 × changed: (caseId) => caseMembership.announceCaseChanged(module.runtime, caseId),',
        'employee bundle: 3 tasks-list publishes',
      ]),
    )
    expect(
      bindingFindings(
        swap(
          units,
          BUNDLE,
          'assertMembersUsersActive: input.caseMembership.assertActiveMembers,',
          'assertMembersUsersActive: async () => undefined,',
        ),
      ),
    ).toContain(
      'employee bundle: 0 × assertMembersUsersActive: input.caseMembership.assertActiveMembers,',
    )
  })
})
