// RFC-395 II-pre：锁定测试专用入口与 GC 副本的删除，保留生产启动、历史读取和共享进程租约。
import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import ts from 'typescript'
import { backendTestUnits, backendUnits, type SourceUnit } from './architecture/census'

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..')
const BACKEND = resolve(import.meta.dir, '..')
const BACKEND_PREFIX = 'packages/backend/'
const RETIRED_IDENTIFIERS = new Set([
  'startTaskWithLocalRepo',
  'startTask',
  'startTaskImpl',
  'StartTaskDeps',
  'getTaskNodeRuns',
  'PreCreatedWorktree',
  'WorkflowLaunchCommitHookEvent',
  'resolveTaskGitCommitIdentity',
  'rootLaunchOriginFromDeps',
  'convergeIntentApplyJournal',
  'codeRoundLaunch',
])
const RETIRED_MODULES = [
  '@/services/gc',
  '@/platform/persistence/sqlite/systemWorkspaceGc',
  '@/services/users',
  '@/modules/identity-access/composition/legacyUserService',
  '@/modules/identity-access/infrastructure/legacyUserService',
]

/** A text without a match cannot refer to a retired name, so its file is not parsed; an escaped name always means parsing. */
const RETIRED_HINT = new RegExp(
  [
    ...RETIRED_IDENTIFIERS,
    ...RETIRED_MODULES.map((path) => path.slice('@/'.length)),
    String.raw`\\u`,
    String.raw`\b(?:from|import)\s*\(?\s*['"][^'"\n]*\\`,
  ].join('|'),
)

function isRetiredModule(specifier: string): boolean {
  const normalized = specifier.replace(/^(?:\.\.\/)+src\//, '@/').replace(/\.ts$/, '')
  return RETIRED_MODULES.includes(normalized)
}

function retiredReferences(text: string, unit?: SourceUnit): string[] {
  const found: string[] = []
  if (!RETIRED_HINT.test(text)) return found
  const source =
    unit?.source ?? ts.createSourceFile('fixture.ts', text, ts.ScriptTarget.Latest, true)
  function visit(node: ts.Node): void {
    if (ts.isIdentifier(node) && RETIRED_IDENTIFIERS.has(node.text)) found.push(node.text)
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      isRetiredModule(node.moduleSpecifier.text)
    )
      found.push(node.moduleSpecifier.text)
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments[0] !== undefined &&
      ts.isStringLiteral(node.arguments[0]) &&
      isRetiredModule(node.arguments[0].text)
    )
      found.push(node.arguments[0].text)
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

const readSource = (path: string): string => readFileSync(join(BACKEND, 'src', path), 'utf8')

describe('RFC-395 II-pre deletion locks', () => {
  test('src and tests have no executable references to the retired admission, projection or facade', () => {
    const units = [...backendUnits(REPO_ROOT), ...backendTestUnits(REPO_ROOT)].filter((unit) =>
      unit.path.endsWith('.ts'),
    )
    expect(units.length).toBeGreaterThan(1000)
    expect(
      units.flatMap((unit) => {
        const rel = unit.path.startsWith(BACKEND_PREFIX)
          ? unit.path.slice(BACKEND_PREFIX.length)
          : unit.path
        return retiredReferences(unit.text, unit).map((name) => `${rel}: ${name}`)
      }),
    ).toEqual([])
  }, 60_000)

  test('the AST scanner catches imports, declarations, type references and property calls but ignores historical prose', () => {
    expect(
      retiredReferences(
        "import { startTask } from '@/services/task'; const deps: StartTaskDeps = {}; api.startTaskWithLocalRepo(deps); export { materializingSpaces } from '@/services/gc'",
      ),
    ).toEqual(['startTask', 'StartTaskDeps', 'startTaskWithLocalRepo', '@/services/gc'])
    expect(
      retiredReferences(
        "import('../src/services/users'); export * from '@/modules/identity-access/composition/legacyUserService'; import type { SearchInput } from '@/modules/identity-access/infrastructure/legacyUserService'",
      ),
    ).toEqual([
      '../src/services/users',
      '@/modules/identity-access/composition/legacyUserService',
      '@/modules/identity-access/infrastructure/legacyUserService',
    ])
    expect(retiredReferences("// startTask()\nconst historical = 'getTaskNodeRuns';")).toEqual([])
    // RFC-294 R50: a file is parsed only when its text can hold a retired name; an escaped spelling still counts.
    expect(retiredReferences('\\u0073tartTask()')).toEqual(['startTask'])
    expect(retiredReferences("import '@/services/\\x67c'")).toEqual(['@/services/gc'])
    expect(retiredReferences("await import('../src/services/us\\ers.ts')")).toEqual([
      '../src/services/users.ts',
    ])
  })

  test('the GC and user compatibility modules stay deleted; the process lease is a platform leaf', () => {
    for (const path of [
      'services/gc.ts',
      'platform/persistence/sqlite/systemWorkspaceGc.ts',
      'services/users.ts',
      'modules/identity-access/composition/legacyUserService.ts',
      'modules/identity-access/infrastructure/legacyUserService.ts',
    ])
      expect(existsSync(join(BACKEND, 'src', path))).toBe(false)
    const lease = readSource('platform/workspace/materializingSpaces.ts')
    // RFC-710 (RFC-294 S20): the lease table is a factory the deployment profile calls (host state), not a module map.
    expect(lease).toContain(
      'export function createMaterializingSpaces(): MaterializingSpaces {\n  return new Map<string, MaterializingSpace>()\n}',
    )
    expect(lease).not.toContain('export const materializingSpaces')
    expect(lease).not.toMatch(/\bimport\b/)
    expect(readSource('modules/source-control/application/workspaceMaintenance.ts')).toContain(
      'createWorkspaceMaintenanceCommand',
    )
  })

  test('only the production convergence and live bundle contracts remain', () => {
    expect(readSource('modules/intent/infrastructure/intentApplyEngine.ts')).not.toMatch(
      /\bconverge\s*\(/,
    )
    expect(readSource('modules/intent/infrastructure/intentApplyRecovery.ts')).toContain(
      'createIntentApplyRecoveryScene',
    )
    expect(readSource('platform/atomic-apply/convergence.ts')).toContain(
      'decideAtomicApplyConverge',
    )
    const bundle = readSource('modules/resource-catalog/domain/bundlePlan.ts')
    for (const name of [
      'BundleApplyState',
      'StagedSkillVersionLike',
      'BundleArtifact',
      'BundleApplyProvider',
      'BundlePendingSeams',
      'pendingSeamsFor',
      'BundleApplyInput',
      'opAction',
    ])
      expect(bundle).not.toMatch(new RegExp(`\\b${name}\\b`))
    for (const name of ['opSlug', 'planBundleOps', 'resourceTypeOfOp', 'BundleReceipt'])
      expect(bundle).toContain(name)
  })
})
