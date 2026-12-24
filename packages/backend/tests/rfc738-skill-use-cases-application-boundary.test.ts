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
// ④ no store chosen because none was given: a deployment names its skill stores, `createFileSkill…` is nobody's fallback;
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

const callersOfScene = (files: readonly Source[]): string[] =>
  files
    .filter(({ rel, text }) => {
      if (!text.includes('createSkillApplyScene')) return false
      let called = false
      const visit = (node: ts.Node): void => {
        if (
          ts.isCallExpression(node) &&
          ts.isIdentifier(node.expression) &&
          node.expression.text === 'createSkillApplyScene'
        )
          called = true
        ts.forEachChild(node, visit)
      }
      visit(parseBackendBoundarySource(rel, text))
      return called
    })
    .map(({ rel }) => rel)

/**
 * Where a local skill store stands in for one that was not given: behind `??` or `||`, as the default of a parameter or
 * of a destructured member, or in a branch taken because something is missing. A store made at its first use and kept
 * (`kept ??= create()` on a variable of the function's own that starts empty) was not left out by anybody.
 */
function fallbacks({ rel, text }: Source): string[] {
  if (!/createFileSkill\w*/.test(text)) return []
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
  const absence = (condition: ts.Expression): boolean => {
    if (ts.isParenthesizedExpression(condition)) return absence(condition.expression)
    if (ts.isPrefixUnaryExpression(condition)) return absence(condition.operand)
    if (ts.isIdentifier(condition) || ts.isPropertyAccessExpression(condition)) return true
    return (
      ts.isBinaryExpression(condition) &&
      [condition.left, condition.right].some(
        (side) =>
          side.kind === ts.SyntaxKind.NullKeyword ||
          (ts.isIdentifier(side) && side.text === 'undefined') ||
          (ts.isStringLiteral(side) && side.text === 'undefined'),
      )
    )
  }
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
      }
      if ((ts.isParameter(node) || ts.isBindingElement(node)) && node.initializer === child)
        return true
      if (ts.isConditionalExpression(node) && node.condition !== child && absence(node.condition))
        return true
      if (ts.isIfStatement(node) && node.expression !== child && absence(node.expression))
        return true
      child = node
      node = node.parent
    }
    return false
  }
  const visit = (node: ts.Node): void => {
    if (
      ts.isIdentifier(node) &&
      node.text.startsWith('createFileSkill') &&
      !ts.isImportSpecifier(node.parent) &&
      !ts.isExportSpecifier(node.parent) &&
      standsIn(node)
    )
      found.push(`${rel}: ${node.text}`)
    ts.forEachChild(node, visit)
  }
  visit(root)
  return found
}

/** A file about skills alone; those of a resource package that carry a skill along are the package's. */
const strayed = (files: readonly Pick<Source, 'rel'>[]): string[] =>
  files
    .map(({ rel }) => rel)
    .filter((rel) =>
      /^modules\/resource-catalog\/(?:domain|infrastructure)\/(?:skill|(?:database|file|fusion|legacyIntent)Skill)[^/]*$/.test(
        rel,
      ),
    )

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
    const users = [
      `${RC}infrastructure/skills/skillTreeVersionParticipant`,
      `${RC}infrastructure/skills/skillWriteStore`,
    ]
    expect(callersOfScene(corpus).sort()).toEqual(users)
    expect(
      callersOfScene([source('a', 'const scene = createSkillApplyScene({ db, content })')]),
    ).toEqual(['a'])
    expect(callersOfScene([source('a', "export { createSkillApplyScene } from './b'")])).toEqual([])
  })

  test('④ no skill store is taken because none was given', () => {
    const makers = corpus.filter(({ text }) => text.includes('createFileSkill'))
    // The local stores, their binding, and the places that choose it.
    expect(makers.length).toBeGreaterThan(12)
    expect(makers.flatMap(fallbacks)).toEqual([])

    const caught = (text: string) => fallbacks(source('a', text)).length
    for (const text of [
      'const s = given.store ?? createFileSkillLiveFiles(home, db)',
      'const s = given.store || createFileSkillLiveFiles(home, db)',
      'given.store ??= createFileSkillLiveFiles(home, db)',
      'const s = store === undefined ? createFileSkillLiveFiles(home, db) : store',
      'const s = store ? store : createFileSkillLiveFiles(home, db)',
      'function f(store = createFileSkillLiveFiles(home, db)) { return store }',
      'const { store = createFileSkillLiveFiles(home, db) } = given',
      'function f(s) { if (!s) return createFileSkillLiveFiles(home, db); return s }',
      'const make = given.make ?? createFileSkillLiveFiles',
    ])
      expect({ text, caught: caught(text) }).toEqual({ text, caught: 1 })
    for (const text of [
      'const s = createFileSkillLiveFiles(home, db)',
      "const s = kind === 'local-file' ? createFileSkillLiveFiles(home, db) : rows",
      'let kept\nconst s = () => (kept ??= createFileSkillLiveFiles(home, db))',
      "import { createFileSkillLiveFiles } from './b'",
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
          'infrastructure/fusionSkillRows',
          'domain/skillToken',
          'infrastructure/skills/skillLocks',
          'infrastructure/resourcePackageSkillDocument',
        ].map((rel) => ({ rel: `${RC}${rel}` })),
      ),
    ).toHaveLength(4)
  })
})
