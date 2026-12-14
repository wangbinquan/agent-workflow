// RFC-624: reduce repeated preparation without changing discovery, isolation or retry budgets.
import { describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import ts from 'typescript'
import playwrightConfig from '../../../playwright.config'
import { runTestCommand } from './helpers/testCommand'

const root = resolve(import.meta.dir, '../../..')
const require = createRequire(import.meta.url)
const independentSpecs = [
  ['e2e/rfc294-human-gate-restart.spec.ts', 1, ['default'], [] as string[]],
  ['e2e/rfc294-human-gate-restart-review.spec.ts', 2, ['parallel'], [] as string[]],
  ['e2e/crash-recovery.spec.ts', 2, ['parallel'], [] as string[]],
  ['e2e/crash-recovery-sigterm.spec.ts', 1, ['default'], [] as string[]],
  // RFC-631 / RFC-635 / RFC-704: task-lifecycle-states shares a file-level read-only fixture repo
  // (beforeAll/afterAll) and one nested beforeAll/afterAll daemon across its 4 slow exit-0 cases
  // while keeping independent isolated-daemon cases in parallel and retaining all 7 cases.
  [
    'e2e/task-lifecycle-states.spec.ts',
    7,
    ['default', 'parallel'],
    ['test.beforeAll', 'test.afterAll', 'test.beforeAll', 'test.afterAll'],
  ],
] as const
const nodeGuards = [
  'tests/canvas-corner-theming-source.test.ts',
  'tests/canvas-wrapper-styles.test.ts',
  'tests/btn-variants-styles.test.ts',
  'tests/tabs-modifier-styles.test.ts',
].sort()

function retryModesAndCases(path: string) {
  const source = ts.createSourceFile(
    path,
    readFileSync(join(root, path), 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  )
  const modes: string[] = []
  const hooks: string[] = []
  let cases = 0
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node)) {
      const callee = node.expression.getText(source)
      if (callee === 'test') cases++
      if (/^test\.(beforeAll|beforeEach|afterAll|afterEach)$/.test(callee)) hooks.push(callee)
      if (callee === 'test.describe.configure') {
        const options = node.arguments[0]
        if (options && ts.isObjectLiteralExpression(options)) {
          for (const property of options.properties) {
            if (
              ts.isPropertyAssignment(property) &&
              property.name.getText(source) === 'mode' &&
              ts.isStringLiteral(property.initializer)
            )
              modes.push(property.initializer.text)
          }
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return { modes, hooks, cases }
}

test('independent restart suites retain all 13 cases and per-case retry units', () => {
  for (const [file, cases, modes, hooks] of independentSpecs) {
    expect(retryModesAndCases(file)).toEqual({
      modes: [...modes],
      hooks: [...hooks],
      cases,
    })
  }
  expect(playwrightConfig.fullyParallel ?? false).toBe(false)
  expect(playwrightConfig.workers).toBe(4)
  expect(playwrightConfig.retries).toBe(process.env.CI ? 1 : 0)
})

interface ExecutionRecord {
  title: string
  retry: number
}

async function retryProbe(mode: 'default' | 'serial'): Promise<ExecutionRecord[]> {
  const directory = mkdtempSync(join(tmpdir(), 'aw-rfc624-retry-'))
  try {
    const events = join(directory, 'events.jsonl')
    const playwright = JSON.stringify(require.resolve('@playwright/test'))
    writeFileSync(
      join(directory, 'playwright.config.cjs'),
      `module.exports = { testDir: ${JSON.stringify(directory)}, testMatch: '**/retry.spec.js', fullyParallel: false, workers: 1, retries: 1, timeout: 5000, reporter: 'list', outputDir: ${JSON.stringify(join(directory, 'results'))} };\n`,
    )
    writeFileSync(
      join(directory, 'retry.spec.js'),
      `const { test, expect } = require(${playwright});
const { appendFileSync } = require('node:fs');
test.describe.configure({ mode: ${JSON.stringify(mode)} });
for (const title of ['first', 'second', 'flaky']) {
  test(title, async ({}, info) => {
    appendFileSync(${JSON.stringify(events)}, JSON.stringify({ title, retry: info.retry }) + '\\n');
    if (title === 'flaky') expect(info.retry).toBe(1);
  });
}
`,
    )
    await runTestCommand(
      [
        'node',
        require.resolve('@playwright/test/cli'),
        'test',
        '--config',
        join(directory, 'playwright.config.cjs'),
      ],
      {
        cwd: directory,
        timeoutMs: 30_000,
        // The probe owns its output and has no browser fixture or repository global setup.
        env: { ...process.env, FORCE_COLOR: '0', PLAYWRIGHT_JSON_OUTPUT_NAME: undefined },
        label: `Playwright ${mode} retry contract`,
      },
    )
    return readFileSync(events, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as ExecutionRecord)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

test('native Playwright keeps order and retries only the failing independent case', async () => {
  const initial = ['first', 'second', 'flaky'].map((title) => ({ title, retry: 0 }))
  expect(await retryProbe('default')).toEqual([...initial, { title: 'flaky', retry: 1 }])
  // Positive control: the same injected failure in serial mode repeats passed neighbors.
  expect(await retryProbe('serial')).toEqual([
    ...initial,
    ...['first', 'second', 'flaky'].map((title) => ({ title, retry: 1 })),
  ])
}, 70_000)

describe('frontend source guards retain their original discovery and budgets', () => {
  function parseVitestConfigAst() {
    const filePath = join(root, 'packages/frontend/vitest.config.ts')
    const source = ts.createSourceFile(
      filePath,
      readFileSync(filePath, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    )
    const stringArrays = new Map<string, string[]>()
    const evalStrings = (expr: ts.Expression): string[] => {
      if (ts.isIdentifier(expr)) return stringArrays.get(expr.text) ?? []
      if (ts.isArrayLiteralExpression(expr)) {
        const out: string[] = []
        for (const el of expr.elements) {
          if (ts.isSpreadElement(el)) out.push(...evalStrings(el.expression))
          else if (ts.isStringLiteral(el) || ts.isNoSubstitutionTemplateLiteral(el))
            out.push(el.text)
        }
        return out
      }
      return []
    }
    const evalPrimitive = (expr: ts.Expression): unknown => {
      if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return expr.text
      if (ts.isNumericLiteral(expr)) return Number(expr.text)
      if (expr.kind === ts.SyntaxKind.TrueKeyword) return true
      if (expr.kind === ts.SyntaxKind.FalseKeyword) return false
      if (ts.isArrayLiteralExpression(expr)) return evalStrings(expr)
      if (ts.isObjectLiteralExpression(expr)) {
        const obj: Record<string, unknown> = {}
        for (const prop of expr.properties) {
          if (!ts.isPropertyAssignment(prop)) continue
          const key = ts.isIdentifier(prop.name)
            ? prop.name.text
            : ts.isStringLiteral(prop.name)
              ? prop.name.text
              : prop.name.getText(source)
          obj[key] = evalPrimitive(prop.initializer)
        }
        return obj
      }
      if (ts.isIdentifier(expr) && stringArrays.has(expr.text)) return stringArrays.get(expr.text)
      return expr.getText(source)
    }

    let rootConfigObj: ts.ObjectLiteralExpression | null = null
    for (const stmt of source.statements) {
      if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name) && decl.initializer) {
            if (
              ts.isArrayLiteralExpression(decl.initializer) ||
              (ts.isAsExpression(decl.initializer) &&
                ts.isArrayLiteralExpression(decl.initializer.expression))
            ) {
              const arr = ts.isAsExpression(decl.initializer)
                ? decl.initializer.expression
                : decl.initializer
              stringArrays.set(decl.name.text, evalStrings(arr))
            }
          }
        }
      } else if (ts.isExportAssignment(stmt)) {
        let expr = stmt.expression
        if (ts.isCallExpression(expr) && expr.arguments.length >= 1) {
          expr = expr.arguments[0]!
        }
        if (ts.isObjectLiteralExpression(expr)) rootConfigObj = expr
      }
    }
    expect(rootConfigObj).not.toBeNull()
    const propOf = (obj: ts.ObjectLiteralExpression, name: string): ts.Expression | undefined => {
      for (const prop of obj.properties) {
        if (!ts.isPropertyAssignment(prop)) continue
        const key = ts.isIdentifier(prop.name)
          ? prop.name.text
          : ts.isStringLiteral(prop.name)
            ? prop.name.text
            : ''
        if (key === name) return prop.initializer
      }
      return undefined
    }
    return { source, rootConfigObj: rootConfigObj!, propOf, evalPrimitive, evalStrings }
  }

  test('4-project Vitest layout keeps strict disjoint completeness and exact include/exclude parity', () => {
    const { rootConfigObj, propOf, evalPrimitive } = parseVitestConfigAst()
    expect(propOf(rootConfigObj, 'resolve')).toBeDefined()
    const testExpr = propOf(rootConfigObj, 'test')
    expect(testExpr && ts.isObjectLiteralExpression(testExpr)).toBe(true)
    const testObj = testExpr as ts.ObjectLiteralExpression

    expect(evalPrimitive(propOf(testObj, 'testTimeout')!)).toBe(30_000)
    expect(evalPrimitive(propOf(testObj, 'hookTimeout')!)).toBe(30_000)
    expect(evalPrimitive(propOf(testObj, 'css')!)).toBe(false)
    expect(evalPrimitive(propOf(testObj, 'globals')!)).toBe(false)
    expect(propOf(testObj, 'setupFiles')).toBeUndefined()
    expect(propOf(testObj, 'environment')).toBeUndefined()

    const projectsExpr = propOf(testObj, 'projects')
    expect(projectsExpr && ts.isArrayLiteralExpression(projectsExpr)).toBe(true)
    const projectObjs = (projectsExpr as ts.ArrayLiteralExpression).elements.map((el) => {
      expect(ts.isObjectLiteralExpression(el)).toBe(true)
      const proj = el as ts.ObjectLiteralExpression
      const projTest = propOf(proj, 'test') as ts.ObjectLiteralExpression
      return {
        extends: evalPrimitive(propOf(proj, 'extends')!),
        test: evalPrimitive(projTest) as Record<string, unknown>,
        rawTest: projTest,
      }
    })

    expect(projectObjs).toHaveLength(4)
    expect(projectObjs.every((project) => project.extends === true)).toBe(true)
    const sourceGuards = projectObjs.find((project) => project.test.name === 'source-guards')?.test
    const nodeIsolated = projectObjs.find((project) => project.test.name === 'node-isolated')?.test
    const domIsolated = projectObjs.find((project) => project.test.name === 'dom-isolated')?.test
    const domShared = projectObjs.find((project) => project.test.name === 'dom-shared')?.test

    expect(sourceGuards?.environment).toBe('node')
    expect(sourceGuards?.pool).toBe('threads')
    expect(sourceGuards?.isolate).toBe(false)
    expect(sourceGuards?.setupFiles ?? []).toEqual([])
    const sourceGuardFiles = [...(sourceGuards?.include as string[])]
    expect(sourceGuardFiles.length).toBeGreaterThanOrEqual(200)
    expect(new Set(sourceGuardFiles).size).toBe(sourceGuardFiles.length)
    for (const file of nodeGuards) expect(sourceGuardFiles).toContain(file)
    for (const file of sourceGuardFiles) {
      expect(file.endsWith('.test.ts')).toBe(true)
      expect(existsSync(join(root, 'packages/frontend', file))).toBe(true)
    }

    expect(nodeIsolated?.environment).toBe('node')
    expect(nodeIsolated?.pool).toBe('forks')
    expect(nodeIsolated?.isolate).toBe(true)
    expect(nodeIsolated?.setupFiles ?? []).toEqual([])
    const nodeIsolatedFiles = [...(nodeIsolated?.include as string[])]
    expect(nodeIsolatedFiles).toEqual(['tests/e2e-harness.test.ts'])

    expect(domIsolated?.environment).toBe('happy-dom')
    expect(domIsolated?.pool).toBe('vmThreads')
    expect(domIsolated?.isolate).toBe(true)
    expect(domIsolated?.setupFiles).toEqual(['./tests/setup.ts'])
    expect(domIsolated?.environmentOptions).toEqual({ happyDOM: { url: 'http://localhost/' } })
    const domIsolatedFiles = [...(domIsolated?.include as string[])]
    expect(domIsolatedFiles.length).toBeGreaterThanOrEqual(30)
    expect(new Set(domIsolatedFiles).size).toBe(domIsolatedFiles.length)
    for (const file of domIsolatedFiles) {
      expect(existsSync(join(root, 'packages/frontend', file))).toBe(true)
    }

    expect(domShared?.environment).toBe('happy-dom')
    expect(domShared?.pool).toBe('threads')
    expect(domShared?.isolate).toBe(false)
    expect(domShared?.setupFiles).toEqual(['./tests/setup.ts'])
    expect(domShared?.environmentOptions).toEqual({ happyDOM: { url: 'http://localhost/' } })
    const domExclude = domShared?.exclude as string[]
    const domCustomExclude = domExclude.filter(
      (entry) => entry.startsWith('tests/') || entry.startsWith('src/'),
    )
    const explicitUnion = [...sourceGuardFiles, ...nodeIsolatedFiles, ...domIsolatedFiles]
    expect(new Set(explicitUnion).size).toBe(explicitUnion.length)
    expect([...domCustomExclude].sort()).toEqual([...explicitUnion].sort())
    expect(domShared?.include).toBeUndefined()
  })
})
