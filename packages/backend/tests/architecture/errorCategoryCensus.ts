// RFC-662 — census of every `DomainError` construction in the backend source.
//
// Symbolically evaluates `new <DomainError family>(…)`: the family is every class
// that extends `DomainError` (transitively), each class's `super(…)` arguments are
// substituted with its constructor parameters, conditionals on a literal are
// decided, and constant codes are resolved through `const` declarations and
// named imports (one object-literal property deep).
//
// The same census runs in two modes:
//   - `status`   on HEAD `45a816527` (third DomainError argument = HTTP status, default 400):
//                `bun tests/architecture/errorCategoryCensus.ts <srcRoot>` printed the frozen
//                oracle `tests/fixtures/rfc662-error-code-status-oracle.json` once;
//   - `category` on the current tree (third argument = AppErrorCategory, required): the RFC-662
//                guard maps each category through `HTTP_STATUS_BY_CATEGORY` and compares.
// The oracle is therefore never derived from the new table.
//
// RFC-737: a code that is not written where the error is made is looked up one step further (`handed`): the literals its
// callers give for the parameter it stands behind (in the same file and in the files that import the function), the `case`
// it is made in, and the literals a local constant chooses between. Any other form (a template, a constant's member, a
// code read off another error) is only counted as a form in `dynamicCodes`; which codes it can be is not known here.

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import ts from 'typescript'
import { backendUnits, portable, type SourceUnit } from './census'

export type CensusMode = 'status' | 'category'
type Value =
  | { readonly kind: 'lit'; readonly value: string | number }
  | { readonly kind: 'dyn'; readonly text: string; readonly name?: ts.Identifier }
type Sym = readonly Value[]

export interface CensusSite {
  readonly file: string
  readonly line: number
  readonly cls: string
  readonly code: Sym
  readonly value: Sym
}

/** RFC-737 — a code found behind a name, once per call (or `case`, or branch) that chooses it. */
export interface HandedCode {
  readonly code: string
  readonly value: Sym
}

export interface Census {
  readonly family: ReadonlySet<string>
  readonly sites: readonly CensusSite[]
  readonly handed: readonly HandedCode[]
}

/** Value → number of construction sites (a conditional site counts once per branch). */
export type CensusCounts = Readonly<Record<string, number>>

export interface CensusOracle {
  /** Literal code → status (or category) → sites. */
  readonly codes: Readonly<Record<string, CensusCounts>>
  /** `Class|code expression` of a non-literal code → status (or category) → sites. */
  readonly dynamicCodes: Readonly<Record<string, CensusCounts>>
  /** `Class|code expression` of the sites that forward a status / category they did not choose → sites. */
  readonly passThrough: CensusCounts
  /** RFC-737: code found behind a name → status (or category) → calls that give it. */
  readonly handedCodes: Readonly<Record<string, CensusCounts>>
}

const ROOT = 'DomainError'

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) walk(path, out)
    else if (path.endsWith('.ts') && !path.endsWith('.d.ts')) out.push(path)
  }
  return out
}

interface ClassInfo {
  readonly base: string
  readonly params: readonly { readonly name: string; readonly init?: ts.Expression }[] | null
  readonly superArgs: readonly ts.Expression[]
  readonly sf: ts.SourceFile
}

/** Runs the census over pre-parsed TypeScript `SourceFile`s (`relative path → ts.SourceFile`). */
export function censusOfParsedFiles(
  files: ReadonlyMap<string, ts.SourceFile>,
  mode: CensusMode,
): Census {
  const relBySf = new Map<ts.SourceFile, string>()
  for (const [rel, sf] of files) relBySf.set(sf, rel)
  const classes = new Map<string, ClassInfo[]>()
  for (const sf of files.values()) {
    const visit = (node: ts.Node): void => {
      if (ts.isClassDeclaration(node) && node.name) {
        const heritage = node.heritageClauses?.find((h) => h.token === ts.SyntaxKind.ExtendsKeyword)
        if (heritage) {
          const ctor = node.members.find(ts.isConstructorDeclaration)
          let superArgs: ts.Expression[] = []
          const findSuper = (n: ts.Node): void => {
            if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.SuperKeyword)
              superArgs = [...n.arguments]
            else ts.forEachChild(n, findSuper)
          }
          if (ctor?.body) findSuper(ctor.body)
          const list = classes.get(node.name.text) ?? []
          list.push({
            base: heritage.types[0]!.expression.getText(sf),
            params: ctor
              ? ctor.parameters.map((p) => ({ name: p.name.getText(sf), init: p.initializer }))
              : null,
            superArgs,
            sf,
          })
          classes.set(node.name.text, list)
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
  }
  const family = new Set<string>([ROOT])
  for (let grew = true; grew; ) {
    grew = false
    for (const [name, infos] of classes)
      if (!family.has(name) && infos.some((info) => family.has(info.base))) {
        family.add(name)
        grew = true
      }
  }

  const moduleFile = (spec: string, from: string): string | null => {
    let base: string
    if (spec.startsWith('@/')) base = spec.slice(2)
    else if (spec.startsWith('.')) base = join(from, '..', spec)
    else return null
    for (const candidate of [base, `${base}.ts`, join(base, 'index.ts')])
      if (files.has(candidate)) return candidate
    return null
  }
  const unwrap = (expr: ts.Expression): ts.Expression => {
    let current = expr
    for (;;) {
      if (
        ts.isAsExpression(current) ||
        ts.isSatisfiesExpression(current) ||
        ts.isParenthesizedExpression(current)
      )
        current = current.expression
      else if (
        ts.isCallExpression(current) &&
        current.expression.getText() === 'Object.freeze' &&
        current.arguments.length === 1
      )
        current = current.arguments[0]!
      else return current
    }
  }
  const constInit = (
    name: string,
    sf: ts.SourceFile,
    depth: number,
  ): { readonly init: ts.Expression; readonly sf: ts.SourceFile } | null => {
    if (depth > 6) return null
    for (const statement of sf.statements) {
      if (ts.isVariableStatement(statement) && statement.declarationList.flags & ts.NodeFlags.Const)
        for (const declaration of statement.declarationList.declarations)
          if (
            ts.isIdentifier(declaration.name) &&
            declaration.name.text === name &&
            declaration.initializer
          )
            return { init: declaration.initializer, sf }
      const named =
        ts.isImportDeclaration(statement) &&
        statement.importClause?.namedBindings &&
        ts.isNamedImports(statement.importClause.namedBindings)
          ? statement.importClause.namedBindings.elements
          : ts.isExportDeclaration(statement) &&
              statement.moduleSpecifier &&
              statement.exportClause &&
              ts.isNamedExports(statement.exportClause)
            ? statement.exportClause.elements
            : null
      if (named === null) continue
      for (const element of named) {
        if (element.name.text !== name) continue
        const specifier = (statement as ts.ImportDeclaration | ts.ExportDeclaration).moduleSpecifier
        const target = moduleFile(
          (specifier as ts.StringLiteral).text,
          relBySf.get(sf) ?? sf.fileName,
        )
        return target === null
          ? null
          : constInit((element.propertyName ?? element.name).text, files.get(target)!, depth + 1)
      }
    }
    return null
  }
  const resolveConst = (
    expr: ts.Expression,
    sf: ts.SourceFile,
    depth: number,
  ): string | number | null => {
    const e = unwrap(expr)
    if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return e.text
    if (ts.isNumericLiteral(e)) return Number(e.text)
    if (depth > 6) return null
    if (ts.isIdentifier(e)) {
      const found = constInit(e.text, sf, 0)
      return found ? resolveConst(found.init, found.sf, depth + 1) : null
    }
    if (ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression)) {
      const found = constInit(e.expression.text, sf, 0)
      const object = found ? unwrap(found.init) : null
      if (found && object && ts.isObjectLiteralExpression(object))
        for (const property of object.properties)
          if (
            ts.isPropertyAssignment(property) &&
            property.name.getText(found.sf).replace(/['"]/g, '') === e.name.text
          )
            return resolveConst(property.initializer, found.sf, depth + 1)
    }
    return null
  }
  const evaluate = (
    expr: ts.Expression | undefined,
    env: ReadonlyMap<string, Sym>,
    sf: ts.SourceFile,
  ): Sym => {
    if (expr === undefined) return [{ kind: 'dyn', text: '<missing>' }]
    if (
      ts.isParenthesizedExpression(expr) ||
      ts.isAsExpression(expr) ||
      ts.isSatisfiesExpression(expr)
    )
      return evaluate(expr.expression, env, sf)
    if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr))
      return [{ kind: 'lit', value: expr.text }]
    if (ts.isNumericLiteral(expr)) return [{ kind: 'lit', value: Number(expr.text) }]
    if (ts.isIdentifier(expr) && env.has(expr.text)) return env.get(expr.text)!
    if (ts.isIdentifier(expr) || ts.isPropertyAccessExpression(expr)) {
      const resolved = resolveConst(expr, sf, 0)
      if (resolved !== null) return [{ kind: 'lit', value: resolved }]
    }
    if (ts.isConditionalExpression(expr)) {
      const condition = expr.condition
      if (
        ts.isBinaryExpression(condition) &&
        (condition.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
          condition.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken)
      ) {
        const left = evaluate(condition.left, env, sf)
        const right = evaluate(condition.right, env, sf)
        if (right.length === 1 && right[0]!.kind === 'lit' && left.every((v) => v.kind === 'lit')) {
          const outcomes = new Set(
            left.map(
              (v) => (v as { value: unknown }).value === (right[0] as { value: unknown }).value,
            ),
          )
          if (outcomes.size === 1) {
            const equal =
              [...outcomes][0]! !==
              (condition.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken)
            return evaluate(equal ? expr.whenTrue : expr.whenFalse, env, sf)
          }
        }
      }
      return [...evaluate(expr.whenTrue, env, sf), ...evaluate(expr.whenFalse, env, sf)]
    }
    return [
      {
        kind: 'dyn',
        text: expr.getText(sf).replace(/\s+/g, ' '),
        ...(ts.isIdentifier(expr) ? { name: expr } : {}),
      },
    ]
  }
  const evaluateClass = (
    name: string,
    args: readonly Sym[],
    depth = 0,
  ): { code: Sym; value: Sym } => {
    if (depth > 20) throw new Error(`census: class chain too deep at ${name}`)
    if (name === ROOT)
      return {
        code: args[0] ?? [{ kind: 'dyn', text: '<missing>' }],
        value:
          args[2] ??
          (mode === 'status'
            ? [{ kind: 'lit', value: 400 }]
            : [{ kind: 'dyn', text: '<missing>' }]),
      }
    const info = (classes.get(name) ?? []).find((candidate) => family.has(candidate.base))
    if (info === undefined) throw new Error(`census: no family declaration for ${name}`)
    if (info.params === null) return evaluateClass(info.base, args, depth + 1)
    const env = new Map<string, Sym>()
    info.params.forEach((param, index) => {
      env.set(
        param.name,
        args[index] ??
          (param.init
            ? evaluate(param.init, new Map(), info.sf)
            : [{ kind: 'dyn', text: `<${param.name}>` }]),
      )
    })
    return evaluateClass(
      info.base,
      info.superArgs.map((arg) => evaluate(arg, env, info.sf)),
      depth + 1,
    )
  }

  const sites: CensusSite[] = []
  for (const [path, sf] of files) {
    const visit = (node: ts.Node): void => {
      if (ts.isNewExpression(node)) {
        const callee = node.expression
        const name = ts.isIdentifier(callee)
          ? callee.text
          : ts.isPropertyAccessExpression(callee)
            ? callee.name.text
            : null
        if (name !== null && family.has(name)) {
          const outcome = evaluateClass(
            name,
            (node.arguments ?? []).map((arg) => evaluate(arg, new Map(), sf)),
          )
          sites.push({
            file: path,
            line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
            cls: name,
            code: outcome.code,
            value: outcome.value,
          })
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
  }

  /** Does an imported (or re-exported) name stand for `declared` of `home`? */
  const standsFor = (
    element: ts.ImportSpecifier | ts.ExportSpecifier,
    specifier: string,
    sf: ts.SourceFile,
    declared: string,
    home: ts.SourceFile,
    depth = 0,
  ): boolean => {
    const target = moduleFile(specifier, relBySf.get(sf) ?? sf.fileName)
    const next = target === null || depth > 6 ? undefined : files.get(target)
    if (next === undefined) return false
    const original = (element.propertyName ?? element.name).text
    if (next === home) return original === declared
    return namesIn(next).some(
      (named) =>
        named.element.name.text === original &&
        standsFor(named.element, named.specifier, next, declared, home, depth + 1),
    )
  }
  /** The named imports and re-exports of a file. */
  const namesIn = (sf: ts.SourceFile) =>
    sf.statements.flatMap((statement) => {
      const isImport = ts.isImportDeclaration(statement)
      if (!isImport && !ts.isExportDeclaration(statement)) return []
      const from = statement.moduleSpecifier
      const named = isImport ? statement.importClause?.namedBindings : statement.exportClause
      if (from === undefined || !ts.isStringLiteral(from) || named === undefined) return []
      if (!ts.isNamedImports(named) && !ts.isNamedExports(named)) return []
      return [...named.elements].map((element) => ({ element, specifier: from.text, isImport }))
    })
  /** The names a function goes by in a file: its own at home, those it is imported under elsewhere. */
  const goesBy = (sf: ts.SourceFile, declared: string, home: ts.SourceFile): ReadonlySet<string> =>
    new Set(
      sf === home
        ? [declared]
        : namesIn(sf)
            .filter(
              ({ element, specifier, isImport }) =>
                isImport && standsFor(element, specifier, sf, declared, home),
            )
            .map(({ element }) => element.name.text),
    )
  /** What the calls of a function give for one of its parameters, a call that leaves it out giving its default. */
  const givenByCalls = (
    fn: ts.SignatureDeclaration,
    position: number,
    home: ts.SourceFile,
    depth: number,
  ): string[] => {
    const holder = ts.isVariableDeclaration(fn.parent) ? fn.parent : fn
    const name = holder.name !== undefined && ts.isIdentifier(holder.name) ? holder.name.text : null
    if (name === null) return []
    const isMethod = ts.isMethodDeclaration(fn)
    const found: string[] = []
    for (const sf of isMethod ? [home] : files.values()) {
      const names = goesBy(sf, name, home)
      if (names.size === 0) continue
      const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node)) {
          const callee = node.expression
          const calls = isMethod
            ? ts.isPropertyAccessExpression(callee) && callee.name.text === name
            : ts.isIdentifier(callee) && names.has(callee.text)
          const given = node.arguments[position] ?? fn.parameters[position]!.initializer
          if (calls && given !== undefined) found.push(...literalsOf(given, sf, depth + 1))
        }
        ts.forEachChild(node, visit)
      }
      visit(sf)
    }
    return found
  }
  /** The literals an expression can be, as far as names lead to them. */
  const literalsOf = (expr: ts.Expression, sf: ts.SourceFile, depth: number): string[] =>
    evaluate(expr, new Map(), sf).flatMap((value) => {
      if (value.kind === 'lit') return typeof value.value === 'string' ? [value.value] : []
      return value.name === undefined ? [] : behind(value.name, sf, depth)
    })
  /** The literals behind a name that is no constant of the module. */
  const behind = (name: ts.Identifier, sf: ts.SourceFile, depth = 0): string[] => {
    if (depth > 4) return []
    for (let at: ts.Node = name; at.parent !== undefined; at = at.parent) {
      const around = at.parent
      if (
        ts.isCaseClause(around) &&
        ts.isIdentifier(around.parent.parent.expression) &&
        around.parent.parent.expression.text === name.text &&
        around.expression !== at
      ) {
        // `case 'a': case 'b': throw new …(code)`
        const clauses = around.parent.clauses
        const own = clauses.indexOf(around)
        let first = own
        while (first > 0 && clauses[first - 1]!.statements.length === 0) first -= 1
        return clauses
          .slice(first, own + 1)
          .flatMap((clause) =>
            ts.isCaseClause(clause) ? literalsOf(clause.expression, sf, depth + 1) : [],
          )
      }
      if (ts.isBlock(around) || ts.isSourceFile(around))
        for (const statement of around.statements)
          if (ts.isVariableStatement(statement))
            for (const local of statement.declarationList.declarations)
              if (ts.isIdentifier(local.name) && local.name.text === name.text)
                return local.initializer === undefined
                  ? []
                  : literalsOf(local.initializer, sf, depth + 1)
      if (ts.isFunctionLike(around)) {
        const position = around.parameters.findIndex(
          (parameter) => ts.isIdentifier(parameter.name) && parameter.name.text === name.text,
        )
        if (position !== -1) return givenByCalls(around, position, sf, depth)
      }
    }
    return []
  }
  const handed = sites.flatMap((site) =>
    site.value.some((value) => value.kind !== 'lit')
      ? []
      : site.code.flatMap((code) =>
          code.kind === 'dyn' && code.name !== undefined
            ? behind(code.name, files.get(site.file)!).map((literal) => ({
                code: literal,
                value: site.value,
              }))
            : [],
        ),
  )
  return { family, sites, handed }
}

/** Runs the census over in-memory sources (`relative path → text`). */
export function censusOfSources(sources: ReadonlyMap<string, string>, mode: CensusMode): Census {
  const files = new Map<string, ts.SourceFile>()
  for (const [path, text] of sources)
    files.set(path, ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true))
  return censusOfParsedFiles(files, mode)
}

/**
 * RFC-704 T2a: Runs the census over cached `census.ts` `SourceUnit`s, parsing only explicit
 * synthetic overrides (negative controls) while reusing pre-parsed ASTs for the rest of the tree.
 */
export function censusOfUnits(
  units: readonly SourceUnit[],
  mode: CensusMode,
  overrides?: ReadonlyMap<string, string>,
): Census {
  const prefix = 'packages/backend/src/'
  const files = new Map<string, ts.SourceFile>()
  for (const unit of units) {
    if (!unit.path.endsWith('.ts') || unit.path.endsWith('.d.ts')) continue
    const rel = unit.path.startsWith(prefix) ? unit.path.slice(prefix.length) : unit.path
    files.set(rel, unit.source)
  }
  if (overrides !== undefined) {
    for (const [rel, text] of overrides) {
      files.set(rel, ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true))
    }
  }
  return censusOfParsedFiles(files, mode)
}

const CANONICAL_REPO_ROOT = resolve(import.meta.dir, '..', '..', '..', '..')
const CANONICAL_BACKEND_SRC = resolve(CANONICAL_REPO_ROOT, 'packages', 'backend', 'src')

/** Runs the census over every `.ts` file below `srcRoot` (paths relative to it). */
export function censusOfTree(srcRoot: string, mode: CensusMode): Census {
  if (resolve(srcRoot) === CANONICAL_BACKEND_SRC) {
    return censusOfUnits(backendUnits(CANONICAL_REPO_ROOT), mode)
  }
  const sources = new Map<string, string>()
  for (const path of walk(srcRoot))
    sources.set(portable(relative(srcRoot, path)), readFileSync(path, 'utf8'))
  return censusOfSources(sources, mode)
}

/** Folds the census into the oracle shape; `project` turns a literal value into the compared value. */
export function oracleOf(
  census: Census,
  project: (value: string | number) => string | number = (value) => value,
): CensusOracle {
  const codes = new Map<string, Map<string, number>>()
  const dynamicCodes = new Map<string, Map<string, number>>()
  const passThrough = new Map<string, number>()
  const handedCodes = new Map<string, Map<string, number>>()
  const count = (target: Map<string, Map<string, number>>, key: string, values: Sym): void => {
    const counts = target.get(key) ?? new Map<string, number>()
    for (const value of values) {
      const projected = String(project((value as { value: string | number }).value))
      counts.set(projected, (counts.get(projected) ?? 0) + 1)
    }
    target.set(key, counts)
  }
  for (const { code, value } of census.handed) count(handedCodes, code, value)
  for (const site of census.sites) {
    const literalValues = site.value.every((v) => v.kind === 'lit')
    for (const code of site.code) {
      const name = code.kind === 'lit' ? String(code.value) : code.text
      if (!literalValues) {
        const key = `${site.cls}|${name}`
        passThrough.set(key, (passThrough.get(key) ?? 0) + 1)
        continue
      }
      if (code.kind === 'lit') count(codes, name, site.value)
      else count(dynamicCodes, `${site.cls}|${name}`, site.value)
    }
  }
  const fold = (map: Map<string, Map<string, number>>) =>
    Object.fromEntries(
      [...map]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, counts]) => [
          key,
          Object.fromEntries([...counts].sort(([a], [b]) => a.localeCompare(b))),
        ]),
    )
  return {
    codes: fold(codes),
    dynamicCodes: fold(dynamicCodes),
    passThrough: Object.fromEntries([...passThrough].sort(([a], [b]) => a.localeCompare(b))),
    handedCodes: fold(handedCodes),
  }
}

if (import.meta.main) {
  const srcRoot = process.argv[2]
  if (srcRoot === undefined)
    throw new Error('usage: errorCategoryCensus.ts <srcRoot of HEAD 45a816527>')
  const census = censusOfTree(srcRoot, 'status')
  process.stdout.write(
    `${JSON.stringify(
      {
        note: 'RFC-662: frozen from HEAD 45a816527 by tests/architecture/errorCategoryCensus.ts in status mode; never regenerated from HTTP_STATUS_BY_CATEGORY.',
        source: '45a816527',
        ...oracleOf(census),
      },
      null,
      2,
    )}\n`,
  )
}
