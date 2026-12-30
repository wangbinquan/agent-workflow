// RFC-738 — what a skill is, what may be done with it and in which order lives in resource-catalog's domain and
// application; the rows, the locks and the files live in its infrastructure.
//
// Until RFC-738 the skill use cases stood in `infrastructure/legacy/`, statements, file reads and refusals woven into one
// another, and each took the local file stores wherever a caller had left one out. This guard keeps:
// ① the folder gone, and unnamed by the backend, the shared package, scripts and the architecture registers;
// ② each use case declared once, in application, and each rule once, in domain; they reach no database and no file
//    system, neither by a package nor by a platform module;
// ③ the write scene (record, lock, staging, commit) in two hands: the write store the use cases go through, and the
//    version a fusion adds in a transaction of its own;
// ④ no store chosen because none was given: the files that make or hand on a skill store are listed, a store stands in
//    for a missing one in none of them, and where the content lies is stated, not assumed;
// ⑤ the skill files in the `skills/` folders, none at the top level of `domain/` or `infrastructure/`.
// Every judgement has a negative control.

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, test } from 'bun:test'
import ts from 'typescript'

import {
  backendBoundaryFiles,
  boundaryDeclaredNames,
  boundarySpecifiers,
  parseBackendBoundarySource,
  type BackendBoundaryFile,
} from './architecture/applicationBoundaryHelpers'
import { packageSrcUnits, packageUnits } from './architecture/census'

const REPO = resolve(import.meta.dir, '..', '..', '..')
const RC = 'modules/resource-catalog/'
const CORPUS_TIMEOUT = 60_000
const corpus = backendBoundaryFiles()
type Source = Pick<BackendBoundaryFile, 'abs' | 'rel' | 'text'>
const source = (rel: string, text: string): Source => ({ abs: `/made-up/${rel}.ts`, rel, text })

/** Where each use case and each rule is declared. */
const HOME: Readonly<Record<string, readonly string[]>> = {
  [`${RC}application/skills/skillApplication`]: ['createSkillApplication'],
  [`${RC}application/skills/skillContentQueries`]: ['createSkillContentQueries'],
  [`${RC}application/skills/skillWrites`]: [
    'createSkillWrites',
    'currentSkillToken',
    'skillWriteFence',
  ],
  [`${RC}application/skills/skillVersions`]: ['createSkillVersions'],
  [`${RC}application/skills/skillZipImport`]: ['createSkillZipImportParticipant'],
  [`${RC}application/skills/skillZipPreview`]: ['previewSkillZip'],
  [`${RC}application/skills/skillZipCommit`]: ['commitSkillZip'],
  [`${RC}domain/skills/skillToken`]: [
    'encodeSkillToken',
    'decodeSkillToken',
    'skillTokenMatches',
    'skillTokenFence',
  ],
  [`${RC}domain/skills/skillMarkdown`]: [
    'renderSkillMarkdown',
    'preserveSkillMarkdownBytes',
    'skillMarkdownView',
    'savedSkillDocument',
    'skillMainDescription',
  ],
  [`${RC}domain/skills/skillConflicts`]: ['skillNameInUse', 'skillChanged'],
  // The rule for a name itself is `shared/skill-path.ts`: the pages ask it too.
  [`${RC}domain/skills/skillFiles`]: [
    'skillFilePathInvalid',
    'skillFilePathConflict',
    'skillMainFileProtected',
    'placeSkillFile',
    'isInsideSkillDirectory',
    'withSkillFile',
    'withoutSkillFile',
  ],
  [`${RC}domain/skills/skillTreeDiff`]: ['gitStyleDirDiff'],
  [`${RC}domain/skills/skillTreeDigest`]: ['digestSortedTree'],
  [`${RC}domain/skills/skillVersionHistory`]: ['skillHistoryDefect'],
}

function misplaced(files: readonly Source[]): string[] {
  const declared = new Map<string, string[]>()
  const names = new Set(Object.values(HOME).flat())
  for (const { rel, text } of files) {
    if (![...names].some((name) => text.includes(name))) continue
    for (const name of boundaryDeclaredNames(rel, text))
      if (names.has(name)) declared.set(name, [...(declared.get(name) ?? []), rel])
  }
  return Object.entries(HOME).flatMap(([home, own]) =>
    own
      .filter((name) => (declared.get(name) ?? []).join() !== home)
      .map((name) => `${name}: ${(declared.get(name) ?? ['nowhere']).join(', ')}`),
  )
}

/** Packages and platform modules a use case or a rule has no business with. */
const OUTWARD =
  /^(?:drizzle-orm|bun(?::|$)|(?:node:)?(?:fs|child_process|os)(?:\/|$)|platform\/(?:persistence|workspace|process)\/|modules\/[^/]+\/(?:infrastructure|inbound|composition)(?:\/|$))/
const outward = (files: readonly Source[]): string[] =>
  files
    .filter(
      ({ rel }) =>
        rel.startsWith(`${RC}application/skills/`) || rel.startsWith(`${RC}domain/skills/`),
    )
    .flatMap(({ abs, rel, text }) =>
      boundarySpecifiers(abs, text)
        .filter((specifier) => OUTWARD.test(specifier))
        .map((specifier) => `${rel} -> ${specifier}`),
    )

/** The files that name something in code, its own declaration aside: used, imported or handed on, under any later name. */
const namers = (files: readonly Source[], names: RegExp): string[] =>
  files
    .filter(({ rel, text }) => {
      if (!names.test(text)) return false
      const named = (node: ts.Node): boolean =>
        (ts.isIdentifier(node) &&
          names.test(node.text) &&
          !(ts.isFunctionDeclaration(node.parent) && node.parent.name === node)) ||
        (ts.forEachChild(node, named) ?? false)
      return named(parseBackendBoundarySource(rel, text))
    })
    .map(({ rel }) => rel)
    .sort()

const SCENE = /\bcreateSkillApplyScene\b/
/** What makes a skill store: of files, of rows, or of the kind a record names. */
const STORE = /\b(?:create(?:File|Database)Skill\w*|skillContentOfKind)\b/

/** Where a kind of storage is assumed because none was stated: the default of a value, a parameter or a member. */
function assumedKinds({ rel, text }: Source): string[] {
  if (!/'(?:local-file|database-bytes)'/.test(text)) return []
  const found: string[] = []
  const isKind = (node: ts.Expression | undefined): boolean =>
    node !== undefined &&
    ts.isStringLiteral(node) &&
    (node.text === 'local-file' || node.text === 'database-bytes')
  const visit = (node: ts.Node): void => {
    if (
      (ts.isBinaryExpression(node) &&
        [
          ts.SyntaxKind.QuestionQuestionToken,
          ts.SyntaxKind.BarBarToken,
          ts.SyntaxKind.QuestionQuestionEqualsToken,
          ts.SyntaxKind.BarBarEqualsToken,
        ].includes(node.operatorToken.kind) &&
        isKind(node.right)) ||
      ((ts.isParameter(node) || ts.isBindingElement(node)) && isKind(node.initializer))
    )
      found.push(`${rel}: ${node.getText()}`)
    ts.forEachChild(node, visit)
  }
  visit(parseBackendBoundarySource(rel, text))
  return found
}

/**
 * Where a skill store stands in for one that was not given: behind `??` or `||`; as the default of a parameter or of a
 * destructured member; on the other side of a condition that asks for the given one, as a branch or after an early
 * return; under a later spread that replaces what it has; after an attempt that failed. One taken under another name is
 * reported too: the rest would not know it. A store made at its first use and kept (a variable of the function's own that
 * starts empty) was not left out by anybody.
 *
 * Not seen, and not claimed: a store put into a constant first and taken from there (`const usual = createFileSkillStore(…)`,
 * then `given ?? usual`), and one a helper of another file hands out under a name that says nothing of a store. The list of
 * files that make a store is what shows either.
 */
function fallbacks({ rel, text }: Source): string[] {
  if (!STORE.test(text)) return []
  const root = parseBackendBoundarySource(rel, text)
  const found: string[] = []
  const ownVariables = new Set<string>()
  const collect = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer === undefined
    )
      ownVariables.add(node.name.text)
    ts.forEachChild(node, collect)
  }
  collect(root)

  const nothing = (side: ts.Expression): boolean =>
    side.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(side) && side.text === 'undefined')
  /** What a condition asks for: whether it is there at all, or whether it is of the right sort. */
  const asked = (condition: ts.Expression): string[] => {
    if (ts.isParenthesizedExpression(condition)) return asked(condition.expression)
    if (ts.isPrefixUnaryExpression(condition)) return asked(condition.operand)
    if (ts.isTypeOfExpression(condition)) return asked(condition.expression)
    if (ts.isIdentifier(condition) || ts.isPropertyAccessExpression(condition))
      return ownVariables.has(condition.getText()) ? [] : [condition.getText()]
    if (!ts.isBinaryExpression(condition)) return []
    const { left, right, operatorToken } = condition
    if (
      operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
      operatorToken.kind === ts.SyntaxKind.BarBarToken
    )
      return [...asked(left), ...asked(right)]
    if (operatorToken.kind === ts.SyntaxKind.InKeyword) return asked(right)
    if (nothing(right) || ts.isTypeOfExpression(left)) return asked(left)
    return nothing(left) ? asked(right) : []
  }
  /** A spread whose members cannot be seen where it stands; `...(log === undefined ? {} : { log })` says which it has. */
  const unseen = (spread: ts.Expression): boolean => {
    if (ts.isParenthesizedExpression(spread)) return unseen(spread.expression)
    if (ts.isConditionalExpression(spread))
      return unseen(spread.whenTrue) || unseen(spread.whenFalse)
    return !ts.isObjectLiteralExpression(spread)
  }
  const mentions = (node: ts.Node | undefined, names: readonly string[]): boolean =>
    node !== undefined &&
    (names.includes(node.getText()) ||
      (ts.forEachChild(node, (child) => mentions(child, names)) ?? false))
  const returns = (node: ts.Node, names: readonly string[]): boolean =>
    ts.isReturnStatement(node)
      ? mentions(node.expression, names)
      : (ts.forEachChild(node, (child) => returns(child, names)) ?? false)
  const assigns = (node: ts.Node, names: readonly string[]): boolean =>
    (ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      names.includes(node.left.getText())) ||
    (ts.forEachChild(node, (child) => assigns(child, names)) ?? false)

  const standsIn = (store: ts.Node): boolean => {
    for (let child = store, node = store.parent; node !== undefined; ) {
      if (ts.isBinaryExpression(node) && node.right === child) {
        const operator = node.operatorToken.kind
        if (
          operator === ts.SyntaxKind.QuestionQuestionToken ||
          operator === ts.SyntaxKind.BarBarToken
        )
          return true
        if (
          operator === ts.SyntaxKind.QuestionQuestionEqualsToken ||
          operator === ts.SyntaxKind.BarBarEqualsToken
        )
          return !(ts.isIdentifier(node.left) && ownVariables.has(node.left.text))
        if (operator === ts.SyntaxKind.AmpersandAmpersandToken && assigns(child, asked(node.left)))
          return true
      }
      if ((ts.isParameter(node) || ts.isBindingElement(node)) && node.initializer === child)
        return true
      if (ts.isCatchClause(node)) return true
      if (ts.isObjectLiteralExpression(node)) {
        const at = node.properties.findIndex((property) => property === child)
        if (
          node.properties
            .slice(at + 1)
            .some((later) => ts.isSpreadAssignment(later) && unseen(later.expression))
        )
          return true
      }
      if (ts.isConditionalExpression(node) && node.condition !== child) {
        const other = node.whenTrue === child ? node.whenFalse : node.whenTrue
        if (mentions(other, asked(node.condition))) return true
      }
      if (ts.isIfStatement(node) && node.expression !== child) {
        const other = node.thenStatement === child ? node.elseStatement : node.thenStatement
        const names = asked(node.expression)
        if (mentions(other, names) || assigns(child, names)) return true
      }
      if (ts.isBlock(node) || ts.isSourceFile(node)) {
        const at = node.statements.findIndex((statement) => statement === child)
        // `if (!given) return local()` with the given one after it, or `if (given) return given` with the local one after.
        const missing = ts.isIfStatement(child) ? asked(child.expression) : []
        if (node.statements.slice(at + 1).some((next) => returns(next, missing))) return true
        if (
          node.statements
            .slice(0, at)
            .some(
              (before) =>
                ts.isIfStatement(before) && returns(before.thenStatement, asked(before.expression)),
            )
        )
          return true
      }
      child = node
      node = node.parent
    }
    return false
  }
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && STORE.test(node.text)) {
      const handedOn = ts.isImportSpecifier(node.parent) || ts.isExportSpecifier(node.parent)
      if (handedOn ? node.parent.propertyName === node : standsIn(node))
        found.push(`${rel}: ${node.text}`)
    }
    ts.forEachChild(node, visit)
  }
  visit(root)
  return found
}

/** A file about skills above the folders made for them; `resourcePackageSkill…` is about a package that carries one. */
const strayed = (files: readonly Pick<Source, 'rel'>[]): string[] =>
  files
    .map(({ rel }) => rel)
    .filter((rel) => {
      const name = /^modules\/resource-catalog\/(?:domain|infrastructure)\/([^/]+)$/.exec(rel)?.[1]
      return name !== undefined && /skill/i.test(name) && !name.startsWith('resourcePackageSkill')
    })

const OLD_FOLDER = `${RC}infrastructure/legacy`
const naming = (files: readonly { readonly path: string; readonly text: string }[]): string[] =>
  files.filter(({ text }) => text.includes(OLD_FOLDER)).map(({ path }) => path)

describe('RFC-738 the skill use cases stay in application', () => {
  test(
    '① the old folder is gone and nothing sends anybody there',
    () => {
      expect(existsSync(join(REPO, 'packages/backend/src', OLD_FOLDER))).toBe(false)
      const registers = readdirSync(join(REPO, 'architecture'))
        .filter((name) => name.endsWith('.json'))
        .map((name) => ({
          path: `architecture/${name}`,
          text: readFileSync(join(REPO, 'architecture', name), 'utf8'),
        }))
      expect(registers.length).toBeGreaterThan(5)
      const production = (['backend', 'shared'] as const).flatMap((pkg) =>
        packageSrcUnits(REPO, pkg),
      )
      expect(production.length).toBeGreaterThan(3000)
      expect(naming([...production, ...packageUnits(REPO, 'scripts'), ...registers])).toEqual([])
      expect(
        naming([
          { path: 'a.ts', text: `see ${OLD_FOLDER}/skill.ts` },
          { path: 'b.ts', text: RC },
        ]),
      ).toEqual(['a.ts'])
    },
    CORPUS_TIMEOUT,
  )

  test(
    '② each use case and each rule has one home',
    () => {
      expect(misplaced(corpus)).toEqual([])
      const home = `${RC}domain/skills/skillToken`
      const twice = `${RC}infrastructure/skills/skillRowReads`
      expect(
        misplaced([
          ...corpus,
          source(
            twice,
            'export function encodeSkillToken(token: unknown) { return String(token) }',
          ),
        ]),
      ).toEqual([`encodeSkillToken: ${home}, ${twice}`])
      expect(misplaced(corpus.filter(({ rel }) => !rel.endsWith('/skillZipPreview')))).toEqual([
        'previewSkillZip: nowhere',
      ])
    },
    CORPUS_TIMEOUT,
  )

  test('② neither reaches a database, a file system or an adapter', () => {
    expect(outward(corpus)).toEqual([])
    const at = `${RC}application/skills/skillWrites`
    const taking = (specifier: string) => outward([source(at, `import { x } from '${specifier}'`)])
    for (const specifier of [
      'drizzle-orm',
      'node:fs',
      'fs/promises',
      'bun:sqlite',
      '@/platform/persistence/sessionTables',
      '@/platform/workspace/local/safePath',
      `@/${RC}infrastructure/skills/skillRowReads`,
    ])
      expect(taking(specifier)).toHaveLength(1)
    for (const specifier of ['@/platform/errors/domainErrors', 'yaml', './ports', 'node:buffer'])
      expect(taking(specifier)).toEqual([])
  })

  test('③ the write scene has two users', () => {
    expect(namers(corpus, SCENE)).toEqual([
      `${RC}infrastructure/skills/skillTreeVersionParticipant`,
      `${RC}infrastructure/skills/skillWriteStore`,
    ])
    for (const text of [
      'const scene = createSkillApplyScene({ db, content })',
      "import { createSkillApplyScene as scene } from './b'",
      "export { createSkillApplyScene as writeSkills } from './b'",
      "import * as writes from './b'\nwrites.createSkillApplyScene({ db, content })",
      'const make = createSkillApplyScene',
      '(createSkillApplyScene as Make)({ db, content })',
    ])
      expect({ text, named: namers([source('a', text)], SCENE) }).toEqual({ text, named: ['a'] })
    for (const text of [
      'export function createSkillApplyScene() {}',
      '// createSkillApplyScene keeps the order',
      "import { createSkillApplyRecoveryScene } from './b'",
    ])
      expect({ text, named: namers([source('a', text)], SCENE) }).toEqual({ text, named: [] })
  })

  test('④ the files that make a skill store or hand one on are these', () => {
    expect(namers(corpus, STORE)).toEqual([
      // The deployments and the command line choose.
      'bootstrap/commandBootstraps',
      'bootstrap/standalone',
      `${RC}composition/resourcePackageRuntime`,
      `${RC}composition/skillApplyMaintenance`,
      `${RC}composition/skillContentBinding`,
      // The hosted resource packages keep theirs in rows.
      `${RC}infrastructure/crewstation/crewstationArtifacts`,
      // The bindings put their stores together; the local deletion and restore reach a skill that lies in rows.
      `${RC}infrastructure/local/fileSkillContentBinding`,
      `${RC}infrastructure/local/fileSkillDeletionContentStore`,
      `${RC}infrastructure/local/fileSkillLifecycleContentStore`,
      `${RC}infrastructure/resourcePackageApplyArtifactRecovery`,
      `${RC}infrastructure/skills/databaseSkillContent`,
      // What a record names.
      `${RC}infrastructure/skills/skillCatalogBootAdapter`,
      `${RC}infrastructure/skills/skillContentOfKind`,
    ])
    for (const text of [
      'const store = given ?? createFileSkillContentBinding(db, home)',
      "import { createDatabaseSkillContent as rows } from './b'",
      "const local = skillContentOfKind(db, home)('local-file')",
    ])
      expect({ text, named: namers([source('a', text)], STORE) }).toEqual({ text, named: ['a'] })
  })

  test('④ no skill store is taken because none was given', () => {
    expect(corpus.flatMap(fallbacks)).toEqual([])

    const caught = (text: string) => fallbacks(source('a', text)).length
    for (const text of [
      'const s = given.store ?? createFileSkillLiveFiles(home, db)',
      'const s = given.store || createFileSkillLiveFiles(home, db)',
      'given.store ??= createFileSkillLiveFiles(home, db)',
      'given.store === undefined && (given.store = createFileSkillLiveFiles(home, db))',
      'const s = store === undefined ? createFileSkillLiveFiles(home, db) : store',
      'const s = store ? store : createFileSkillLiveFiles(home, db)',
      "const s = 'store' in given ? given.store : createFileSkillLiveFiles(home, db)",
      "const s = typeof given === 'object' ? given.store : createFileSkillLiveFiles(home, db)",
      'function f(store = createFileSkillLiveFiles(home, db)) { return store }',
      'const { store = createFileSkillLiveFiles(home, db) } = given',
      'function f(s) { if (!s) return createFileSkillLiveFiles(home, db); return s }',
      'function f(s) { if (s) return s; return createFileSkillLiveFiles(home, db) }',
      'function f(s) { if (s !== undefined) { return s } else { return createFileSkillLiveFiles(home, db) } }',
      'function f(s) { if (!s) s = createFileSkillLiveFiles(home, db); return s }',
      'const s = { ...createFileSkillContentBinding(db, home), ...given }',
      'const s = { liveFiles: createFileSkillLiveFiles(home, db), ...given }',
      'function f() { try { return rows() } catch { return createFileSkillLiveFiles(home, db) } }',
      'const make = given.make ?? createFileSkillLiveFiles',
      'const s = given ?? createDatabaseSkillContent({ db })',
      "const s = given ?? skillContentOfKind(db, home)('local-file')",
      "import { createFileSkillLiveFiles as local } from './b'\nconst s = given ?? local(home, db)",
    ])
      expect({ text, caught: caught(text) }).toEqual({ text, caught: 1 })
    for (const text of [
      'const s = createFileSkillLiveFiles(home, db)',
      "const s = kind === 'local-file' ? createFileSkillLiveFiles(home, db) : rows",
      'const s = hosted ? rows : createFileSkillLiveFiles(home, db)',
      'function f() { if (hosted) return rows; return createFileSkillLiveFiles(home, db) }',
      'let kept\nconst s = () => (kept ??= createFileSkillLiveFiles(home, db))',
      'let kept\nfunction f() { if (kept) return kept; return (kept = createFileSkillLiveFiles(home, db)) }',
      'const s = { ...createFileSkillContentBinding(db, home), versionContent }',
      'const s = { files: createFileSkillLiveFiles(home, db), ...(log === undefined ? {} : { log }) }',
      "import { createFileSkillLiveFiles } from './b'",
    ])
      expect({ text, caught: caught(text) }).toEqual({ text, caught: 0 })
  })

  test('④ where the content lies is stated, not assumed', () => {
    // The one exception: a record that broke off before it named an artifact has nothing to undo, wherever it lies.
    expect(corpus.filter(({ rel }) => rel.startsWith(RC)).flatMap(assumedKinds)).toEqual([
      `${RC}infrastructure/skills/skillApplyRecovery: artifacts[0]?.contentKind ?? 'local-file'`,
    ])

    const caught = (text: string) => assumedKinds(source('a', text)).length
    for (const text of [
      "const kind = staged.contentKind ?? 'local-file'",
      "const kind = given.kind || 'database-bytes'",
      "given.kind ??= 'local-file'",
      "function f(kind = 'local-file') { return kind }",
      "const { kind = 'local-file' } = given",
    ])
      expect({ text, caught: caught(text) }).toEqual({ text, caught: 1 })
    for (const text of [
      "const store = { contentKind: 'local-file' as const }",
      "if (reference?.kind === 'local-file') read()",
    ])
      expect({ text, caught: caught(text) }).toEqual({ text, caught: 0 })
  })

  test('⑤ the skill files are in the skills folders', () => {
    expect(strayed(corpus)).toEqual([])
    for (const folder of ['domain', 'infrastructure'])
      expect(corpus.some(({ rel }) => rel.startsWith(`${RC}${folder}/skills/`))).toBe(true)
    expect(
      strayed(
        [
          'infrastructure/skillLocks',
          'infrastructure/databaseSkillTrees',
          'infrastructure/legacySkillVersion',
          'infrastructure/localSkillFiles',
          'domain/createSkill',
          'infrastructure/skills/skillLocks',
          'infrastructure/local/skillPaths',
          'infrastructure/resourcePackageSkillDocument',
        ].map((rel) => ({ rel: `${RC}${rel}` })),
      ),
    ).toHaveLength(5)
  })
})
