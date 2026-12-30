// RFC-629: shared TypeScript program guards.
//
// Consolidates 6 live-corpus type-checked / multi-package AST guards onto 2 TypeScript programs:
//   1. One pure-.ts `backend + shared` ts.Program (packages/backend/tsconfig.json) serving:
//      - RFC-359 W5-T18 bare `db.transaction(`
//      - RFC-359 W5 unattended `void <promise>`
//      - RFC-395 I-b neutral query boundary
//      - Scheduler audit S-10 & RFC-317 T37 decorative async / raw SQLite transactions
//      - RFC-374 NodeRun mint order guard (backend + shared, full R1-R6 with real TypeChecker)
//   2. One dedicated `frontend` ts.Program (packages/frontend/tsconfig.json) serving:
//      - RFC-374 NodeRun mint order guard (frontend, full R1-R6 with real TypeChecker)
//   3. RFC-395 D4 mint order boundary reuses the already-parsed SourceFiles from both programs.
//   4. RFC-653 (RFC-294 S16) transaction-callback effects reuse the backend + shared program and
//      its checker (`transactionEffects.ts`; fixtures in `rfc653-transaction-effects.test.ts`).
//   5. RFC-734: `bootstrap/` reads no request and builds no answer (`bootstrapRequests.ts`; fixtures in
//      `rfc734-bootstrap-requests.test.ts`).
//   6. RFC-053 / RFC-097 / RFC-144 / RFC-739: who writes a task's or a node run's row directly (`tests/helpers/directWrites.ts`;
//      fixtures in `rfc739-direct-writes.test.ts`).
//   7. RFC-294 §3 / §5.3 / §6.2 / §7.1 / §12: which statement names which table (`tests/helpers/tableStatements.ts`; fixtures
//      in `rfc739-direct-writes.test.ts` too), whether it is called or written as text: a statement stands in a store, a table
//      is used by its owner only, a node run is inserted in one place, and who writes the claim on a task and the rows of a
//      resource is listed.
//   8. RFC-746 D: who writes a column that PostgreSQL parses as JSON, and makes its text fit for that
//      (`tests/helpers/parsedJsonColumns.ts`; fixtures in `rfc746-parsed-json-columns.test.ts`).
//
// Each original guard file retains its isolated negative fixtures, unit tests and behavior proofs.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import ts from 'typescript'
import { persistenceSchema } from '@/bootstrap/persistenceSchema'
import { requestDecisions } from './bootstrapRequests'
import { sourceUnit } from './census'
import { exactAllowlist } from './rfc294Gates'
import {
  EFFECT_TARGET_ROWS,
  TRANSACTION_EFFECT_ALLOWANCES,
  TRANSACTION_EFFECT_EXCEPTIONS,
  TRANSACTION_OUTER_ACCUMULATION_EXCEPTIONS,
  scanTransactionEffects,
  transactionEffectKey,
  transactionOuterAccumulationKey,
} from './transactionEffects'
import {
  evaluateRfc199ValidationContextRatchet,
  RFC199_EXPECTED_SEMANTIC_READS,
  RFC199_EXPECTED_SEMANTIC_SOURCES,
} from '../helpers/rfc199ValidationContextRatchet'
import {
  inserts,
  MERGE_STATE_WRITES,
  NODE_RUN_STATUS_WRITES,
  OTHER_TASK_WRITES,
  TASK_STATUS_WRITES,
  tableWrites,
  type TableWrite,
  updates,
  updatesOthersThan,
  writesPerFile,
} from '../helpers/directWrites'
import {
  cleansStoredJson,
  columnsParsedByTheSchema,
  PARSED_JSON_COLUMNS,
  READ_IN_SQL,
  textsReadInSql,
} from '../helpers/parsedJsonColumns'
import {
  aliasesCalledLikeATable,
  BESIDE_THE_RESOURCES,
  NODE_RUN_INSERTS,
  RESOURCE_WRITES,
  TABLE_LEFT_TO_THE_CALLER,
  TABLES_OF_ANOTHER_OWNER,
  TAKES_A_TABLE,
  TAKES_A_TABLE_INSIDE,
  TASK_OWNER_WRITES,
  TAKERS_KEPT,
  takersKept,
  takersOfAnyTable,
  tableStatements,
  statementsOutsideTheStores,
  usesOfForeignTables,
  writeCounts,
  writesOf,
  WRITTEN_UPDATES_OF_A_RUN,
} from '../helpers/tableStatements'
import {
  BARE_TRANSACTION_DEBT,
  EXPECTED_ASYNC_TX_SITES,
  MINT_ORDER_EXCEPTIONS,
  MINT_ORDER_MIGRATION_PREFIX,
  NODE_RUN_ORDER_EXCEPTIONS,
  RAW_TRANSACTION_SITES,
  RUN_ORDER_TEXT,
  TRANSACTION_PRIMITIVES,
  UNATTENDED_VOID_PROMISE_DEBT,
  checkNodeRunOrderExceptions,
  countBareTransactions,
  countNonCommentMatches,
  countUnattendedVoidPromises,
  detectNodeRunIdOrder,
  isNeutralQueryWiringPath,
  mintOrderHits,
  nodeRunOrderVirtualProgram,
  sqliteQueryFindings,
  sqliteTransactionSource,
  withoutConversionTargetTransactions,
  withoutNeutralSessionTransactions,
} from '../helpers/rfc629SharedProgramRules'

const REPO_ROOT = resolve(import.meta.dir, '../../../..')
const BACKEND_ROOT = resolve(REPO_ROOT, 'packages/backend')
const BACKEND_SRC = join(BACKEND_ROOT, 'src')
const SHARED_SRC = resolve(REPO_ROOT, 'packages/shared/src')
const FRONTEND_ROOT = resolve(REPO_ROOT, 'packages/frontend')
const FRONTEND_SRC = join(FRONTEND_ROOT, 'src')

const slash = (path: string) => path.replaceAll('\\', '/')

function walkSources(dir: string, pattern: RegExp): string[] {
  const out: string[] = []
  const visit = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) visit(full)
      else if (entry.isFile() && pattern.test(entry.name)) out.push(full)
    }
  }
  visit(dir)
  return out.sort()
}

function readCompilerOptions(pkgRoot: string): ts.CompilerOptions {
  const configPath = resolve(pkgRoot, 'tsconfig.json')
  const config = ts.readConfigFile(configPath, ts.sys.readFile)
  if (config.error !== undefined) {
    throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, '\n'))
  }
  // The config path makes `types: ["bun"]` resolve from the package, whatever the working directory.
  return ts.parseJsonConfigFileContent(config.config, ts.sys, pkgRoot, undefined, configPath)
    .options
}

const BACKEND_FILES = walkSources(BACKEND_SRC, /\.ts$/)
const SHARED_FILES = walkSources(SHARED_SRC, /\.[cm]?tsx?$/)
const FRONTEND_FILES = walkSources(FRONTEND_SRC, /\.[cm]?tsx?$/)

// RFC-653 live-scan floors (measured 2026-12-05). RFC-681 (measured 2026-12-09): the task route commands' four
// transactions became inline callbacks of the commands' runner port (still four scopes) and the runner's three members
// forward inline to the primitives (three more scopes, three forwarders, nine entry declarations: 601 -> 604, 162 ->
// 171, 67 -> 70; unresolved callbacks unchanged). RFC-683 (measured 2026-12-10): the clarify seal's transaction became
// an inline callback of the seal store's runner port (still one scope) and the runner forwards inline to
// `databaseSessionFor(db).transaction` (one more scope, one forwarder, three entry declarations: 604 -> 605, 171 -> 174,
// 70 -> 71; unresolved callbacks unchanged). RFC-684 (measured 2026-12-10): the cross-clarify short circuit's and the
// autonomous dismissal's transactions became inline callbacks of the clarify round runner's two members (still two
// scopes) and each member forwards inline to its primitive (`withTaskExecutionWrite`, `databaseSessionFor(db).transaction`:
// two more scopes, two forwarders, six entry declarations: 605 -> 607, 174 -> 180, 71 -> 73; unresolved callbacks
// unchanged). RFC-685 (measured 2026-12-10): the review decision's transaction and the rerun plan's snapshot read became
// inline callbacks of the decision runner's two members (still two scopes) and each member forwards inline to its
// primitive (`databaseSessionFor(db).transaction`, `.snapshotRead`: two more scopes, two forwarders, six entry
// declarations: 607 -> 609, 180 -> 186, 73 -> 75; unresolved callbacks unchanged). RFC-688 (measured 2026-12-11): the
// question board's four transactions and the manual question open's serializable transaction became inline callbacks of
// the board store's and the open store's runners (still five scopes) and each runner forwards inline to its primitive
// (`databaseSessionFor(db).transaction`, `.serializable`: two more scopes, two forwarders, six entry declarations:
// 609 -> 611, 186 -> 192, 75 -> 77; unresolved callbacks unchanged). RFC-686 (measured 2026-12-11): the review comment
// add / edit / delete and the multi-document selection transactions became inline callbacks of the review route runner
// (still four scopes) and its one member forwards inline to `databaseSessionFor(db).transaction` (one more scope, one
// forwarder, three entry declarations: 611 -> 612, 192 -> 195, 77 -> 78; unresolved callbacks unchanged). RFC-689
// (measured 2026-12-11, on RFC-686): the question dispatch's transaction became an inline callback of the dispatch
// store's runner port (still one scope) and the runner forwards inline to `databaseSessionFor(db).transaction` (one more
// scope, one forwarder, three entry declarations: 612 -> 613, 195 -> 198, 78 -> 79; unresolved callbacks unchanged).
// RFC-687 (measured 2026-12-11, on RFC-686 and RFC-689): the review dispatch's snapshot read and three write transactions
// became inline callbacks of the dispatch runner's two members (still four scopes) and each member forwards inline to its
// primitive (`databaseSessionFor(db).snapshotRead`, `withTaskExecutionWrite`: two more scopes, two forwarders, six entry
// declarations: 613 -> 615, 198 -> 204, 79 -> 81; unresolved callbacks unchanged). RFC-693 (measured 2026-12-11, on
// RFC-687): the terminal sweep's, the draft save's and the follow-up append's transactions became inline callbacks of
// their runner ports (still three scopes) and each runner forwards inline to `databaseSessionFor(db).transaction` (three
// more scopes, three forwarders, nine entry declarations: 615 -> 618, 204 -> 213, 81 -> 84; unresolved callbacks
// unchanged); the answer write port's draft write runs on its caller's transaction (no scope of its own).
// RFC-692 (measured 2026-12-11, on RFC-693): the task cancel's serializable transaction and the task delete's
// transaction became inline callbacks of the cancel store's and the deletion store's runners (still two scopes) and each
// runner forwards inline to its primitive (`withSerializableTaskExecution`, `databaseSessionFor(db).transaction`: two
// more scopes, two forwarders, six entry declarations: 618 -> 620, 213 -> 219, 84 -> 86; unresolved callbacks unchanged).
// RFC-695 (measured 2026-12-11, on RFC-692): the child launch's and the fusion launch's serializable transactions became
// inline callbacks of the one launch runner (still two scopes) and its member forwards inline to
// `withSerializableTaskExecution` (one more scope, one forwarder, three entry declarations: 620 -> 621, 219 -> 222,
// 86 -> 87; unresolved callbacks unchanged).
// RFC-694 (measured 2026-12-11, on RFC-695): the resume's three transactions (its admission, the drive's intent read and
// the rollback's snapshot read; the two durable-command transactions were deleted with the dead option) and the
// repository preparation retry's admission became inline callbacks of the continuation runner's two members (six HEAD
// scopes became four) and each member forwards inline to its primitive (`withSerializableTaskExecution`,
// `databaseSessionFor(db).snapshotRead`: two more scopes, two forwarders, six entry declarations: 621 -> 621,
// 222 -> 228, 87 -> 89; unresolved callbacks unchanged).
// RFC-294 dated review 2026-12-16 (F50 / R41): the floors had fallen behind the measured counts — feature work that is not
// an RFC-294 successor added transaction callbacks without tightening them (RFC-701～703 `87c8b09b1` +27 scopes,
// +8 entry declarations, +5 forwarders; their later fixes with RFC-704 / 705 +2 / +1 / 0; RFC-707 / 708 `82e3b5f13` +1
// scope; per the review's per-commit scan), so a scanner that lost 30 callbacks would still have passed. Measured
// 2026-12-16 on `712a0a6d7` and again with RFC-711 applied: 621 -> 651, 228 -> 237, 89 -> 94; unresolved callbacks 25.
// RFC-294 dated review 2026-12-22 (F65 / R55): behind again by RFC-715 (+2 scopes) and RFC-718 (+1). Measured on
// `df820f1c1`: 651 -> 654; the other three unchanged. A floor only catches a scanner that stopped seeing callbacks, so each
// dated review tightens it (plan §0 item 9); a feature that adds a transaction does not have to.
// RFC-733 step 3: the aggregate transaction only tests opened left production: 654 -> 653, 237 -> 236, 94 -> 93.
// RFC-733 step 4: the second task-status writer's three transactions and the owned-write wrapper only it used: 653 -> 650.
// RFC-734: the second node-run status writer's two transactions, and the one in which the task-status writer stamped a missing
// folder: 650 -> 648 -> 647.
// RFC-735 (A1): three more transactions that only tests opened left production: the synchronous transaction, the one around
// the installation of a conversion head and the insert of a user turn without a reservation: 647 -> 644, 236 -> 235, 93 -> 92;
// unresolved callbacks and every other scope unchanged. RFC-735 (T2): twenty transactions left with the operations nobody
// called, in twelve files of eight modules; none came: 644 -> 624, the other three unchanged.
// Before the closing of RFC-294, measured on `114ceb308`: 624 -> 626, 235 -> 237, 92 -> 93; unresolved callbacks unchanged.
// RFC-749: twelve transactions left with the code that only took further what a release before v0.20.0 had left open in a
// skill, in five files of two modules; none came: 626 -> 614, the other three unchanged.
const SCOPES_FLOOR = 614
const ENTRY_DECLARATIONS_FLOOR = 237
const FORWARDERS_FLOOR = 93
const UNRESOLVED_CALLBACKS_CEILING = 25

interface LoadedBackendProgram {
  readonly backendSharedProgram: ts.Program
  readonly backendChecker: ts.TypeChecker
}

interface LoadedFrontendProgram {
  readonly frontendProgram: ts.Program
  readonly frontendChecker: ts.TypeChecker
}

// RFC-691 T1c / H5: Cache only immutable file text and file-existence probes across the two
// concurrent TypeScript programs. Mutable `ts.SourceFile` objects are NEVER shared between
// `backendSharedProgram` and `frontendProgram` because `bindSourceFile` mutates `.symbol`/`.locals`.
const SHARED_TEXT_CACHE = new Map<string, string | undefined>()
const SHARED_EXISTS_CACHE = new Map<string, boolean>()

function createTextCachedCompilerHost(options: ts.CompilerOptions): ts.CompilerHost {
  const base = ts.createCompilerHost(options)
  const originalFileExists = base.fileExists.bind(base)
  const originalReadFile = base.readFile.bind(base)
  base.fileExists = (fileName) => {
    const cached = SHARED_EXISTS_CACHE.get(fileName)
    if (cached !== undefined) return cached
    const exists = originalFileExists(fileName)
    SHARED_EXISTS_CACHE.set(fileName, exists)
    return exists
  }
  base.readFile = (fileName) => {
    if (SHARED_TEXT_CACHE.has(fileName)) return SHARED_TEXT_CACHE.get(fileName)
    const text = originalReadFile(fileName)
    SHARED_TEXT_CACHE.set(fileName, text)
    return text
  }
  return base
}

let loadedBackend: LoadedBackendProgram | undefined
let loadedFrontend: LoadedFrontendProgram | undefined
let released = false

// The two programs serve every test of this file, in whatever order they run, and the shared CI unit runs other files in
// this process afterwards: they are released behind the last test, not before. Released behind the first group, they were
// loaded a second time for the groups behind it, next to what was left of the first ones: on a macOS runner two minutes,
// more than a test may take (nightly of 2026-12-27).
beforeAll(() => {
  requireBackendLoaded()
}, 120_000)
afterAll(() => {
  loadedBackend = undefined
  loadedFrontend = undefined
  released = true
})
const refuseSecondLoad = (): void => {
  if (released)
    throw new Error('the shared programs are released already: release them behind the last test')
}

function requireBackendLoaded(): LoadedBackendProgram {
  if (loadedBackend === undefined) {
    refuseSecondLoad()
    const options = readCompilerOptions(BACKEND_ROOT)
    const backendSharedProgram = ts.createProgram(
      [...BACKEND_FILES, ...SHARED_FILES],
      options,
      createTextCachedCompilerHost(options),
    )
    loadedBackend = {
      backendSharedProgram,
      backendChecker: backendSharedProgram.getTypeChecker(),
    }
  }
  return loadedBackend
}

let readWrites: readonly (TableWrite & { readonly file: string })[] | undefined
/** Every direct write of `src/`, read once: two inventories ask for it. */
function directWrites(): readonly (TableWrite & { readonly file: string })[] {
  if (readWrites === undefined) {
    const { backendSharedProgram, backendChecker } = requireBackendLoaded()
    readWrites = BACKEND_FILES.flatMap((file) => {
      const rel = slash(relative(BACKEND_SRC, file))
      const source = backendSharedProgram.getSourceFile(file)
      if (source === undefined) throw new Error(`direct-write corpus missing ${rel}`)
      return tableWrites(source, backendChecker).map((write) => ({ file: rel, ...write }))
    })
  }
  return readWrites
}

// RFC-705 T2c: Prune frontend TypeScript program roots to files that can match `detectNodeRunIdOrder`
// (plus every `.d.ts` and `declare module` declaration file and escape sequences) so we never pay
// full TSX type-checking across unrelated UI components, while keeping `FRONTEND_FILES` intact for
// corpus floor checks and syntax-only scans.
function selectFrontendNodeRunOrderCandidates(files: readonly string[]): string[] {
  const candidates: string[] = []
  for (const file of files) {
    if (file.endsWith('.d.ts')) {
      candidates.push(file)
      continue
    }
    let text = SHARED_TEXT_CACHE.get(file)
    if (text === undefined) {
      text = readFileSync(file, 'utf8')
      SHARED_TEXT_CACHE.set(file, text)
    }
    if (
      text.includes('declare module') ||
      RUN_ORDER_TEXT.test(text) ||
      text.includes('runId') ||
      text.includes('RunId') ||
      text.includes('localeCompare') ||
      text.includes('orderBy') ||
      text.includes('nodeRuns') ||
      text.includes('\\u') ||
      text.includes('\\x')
    ) {
      candidates.push(file)
    }
  }
  return candidates
}

let cachedFrontendCandidates: string[] | undefined
function getFrontendCandidateFiles(): string[] {
  if (cachedFrontendCandidates === undefined) {
    cachedFrontendCandidates = selectFrontendNodeRunOrderCandidates(FRONTEND_FILES)
  }
  return cachedFrontendCandidates
}

function requireFrontendLoaded(): LoadedFrontendProgram {
  if (loadedFrontend === undefined) {
    refuseSecondLoad()
    const options = readCompilerOptions(FRONTEND_ROOT)
    const frontendProgram = ts.createProgram(
      getFrontendCandidateFiles(),
      options,
      createTextCachedCompilerHost(options),
    )
    loadedFrontend = {
      frontendProgram,
      frontendChecker: frontendProgram.getTypeChecker(),
    }
  }
  return loadedFrontend
}

describe('RFC-629 shared TypeScript program guards', () => {
  test('corpus floors: backend, shared and frontend source trees are non-empty', () => {
    expect(BACKEND_FILES.length).toBeGreaterThanOrEqual(1500)
    expect(
      BACKEND_FILES.length + SHARED_FILES.length + FRONTEND_FILES.length,
    ).toBeGreaterThanOrEqual(3000)
  })

  test('RFC-359 W5-T18: bare `db.transaction(` matches exact empty ledger and active primitives', () => {
    const { backendSharedProgram, backendChecker } = requireBackendLoaded()
    const counts = new Map<string, number>()
    const offenders: string[] = []
    for (const file of BACKEND_FILES) {
      const rel = slash(relative(BACKEND_SRC, file))
      const source = backendSharedProgram.getSourceFile(file)
      if (source === undefined) throw new Error(`RFC-359 transaction corpus missing ${rel}`)
      const count = countBareTransactions(source, backendChecker)
      counts.set(rel, count)
      if (rel in TRANSACTION_PRIMITIVES) continue
      if (count > 0) offenders.push(`${rel}: ${count}`)
    }
    expect(offenders.sort()).toEqual([...BARE_TRANSACTION_DEBT])
    for (const [rel, why] of Object.entries(TRANSACTION_PRIMITIVES)) {
      expect(rel).toMatch(/\.ts$/)
      expect(existsSync(join(BACKEND_SRC, rel))).toBe(true)
      expect(counts.get(rel) ?? 0).toBeGreaterThan(0)
      expect(why.length).toBeGreaterThan(60)
    }
  }, 30_000)

  test('RFC-359 W5: unattended `void <promise>` matches exact high-water ledger', () => {
    const { backendSharedProgram, backendChecker } = requireBackendLoaded()
    const offenders: string[] = []
    for (const file of BACKEND_FILES) {
      const rel = slash(relative(BACKEND_SRC, file))
      const source = backendSharedProgram.getSourceFile(file)
      if (source === undefined) throw new Error(`RFC-359 void-promise corpus missing ${rel}`)
      const count = countUnattendedVoidPromises(source, backendChecker)
      if (count > 0) offenders.push(`${rel}: ${count}`)
    }
    expect(offenders.sort()).toEqual([...UNATTENDED_VOID_PROMISE_DEBT])
  }, 30_000)

  test('RFC-395 I-b: no business query uses a dialect terminal or database-level raw execution', () => {
    const { backendSharedProgram, backendChecker } = requireBackendLoaded()
    const findings = BACKEND_FILES.flatMap((file) => {
      const rel = slash(relative(BACKEND_SRC, file))
      if (isNeutralQueryWiringPath(rel)) return []
      const source = backendSharedProgram.getSourceFile(file)
      if (source === undefined) throw new Error(`RFC-395 neutral-query corpus missing ${rel}`)
      return sqliteQueryFindings(source, backendChecker).map((finding) => `${rel}: ${finding}`)
    })
    expect(findings).toEqual([])
  }, 30_000)

  test('S-10 & RFC-317 T37: zero decorative async or raw SQLite transactions outside platform/persistence/sqlite/txSync.ts', () => {
    const { backendSharedProgram, backendChecker } = requireBackendLoaded()
    const asyncActual: Record<string, number> = {}
    const rawActual: Record<string, number> = {}
    for (const file of BACKEND_FILES) {
      const rel = slash(relative(BACKEND_SRC, file))
      const source = backendSharedProgram.getSourceFile(file)
      if (source === undefined) throw new Error(`S-10 transaction source missing: ${file}`)
      const sqliteSource = sqliteTransactionSource(rel, source.text)
      if (sqliteSource === null) continue
      const filtered = /\.transaction\s*\(/.test(sqliteSource)
        ? withoutNeutralSessionTransactions(
            withoutConversionTargetTransactions(source, backendChecker, BACKEND_SRC, sqliteSource),
          )
        : sqliteSource
      const asyncCount = countNonCommentMatches(filtered, /\.transaction\s*\(\s*async\b/g)
      if (asyncCount > 0) asyncActual[rel] = asyncCount
      if (rel !== 'platform/persistence/sqlite/txSync.ts') {
        const rawCount = countNonCommentMatches(filtered, /\.transaction\s*\(/g)
        if (rawCount > 0) rawActual[rel] = rawCount
      }
    }
    expect(asyncActual).toEqual(EXPECTED_ASYNC_TX_SITES)
    expect(rawActual).toEqual(
      Object.fromEntries(
        Object.entries(RAW_TRANSACTION_SITES).map(([file, site]) => [file, site.count]),
      ),
    )
  }, 30_000)

  test('RFC-374: NodeRun mint order R1-R6 across backend, shared and frontend matches exact exception ledger', () => {
    const { backendSharedProgram, backendChecker } = requireBackendLoaded()
    const { frontendProgram, frontendChecker } = requireFrontendLoaded()
    try {
      const hits = [
        ...[...BACKEND_FILES, ...SHARED_FILES].flatMap((file) => {
          const source = backendSharedProgram.getSourceFile(file)
          if (source === undefined) throw new Error(`RFC-374 backend/shared corpus missing ${file}`)
          const rel = slash(relative(REPO_ROOT, file))
          return detectNodeRunIdOrder(source, backendChecker).map((hit) => ({ ...hit, file: rel }))
        }),
        ...getFrontendCandidateFiles().flatMap((file) => {
          const source = frontendProgram.getSourceFile(file)
          if (source === undefined) throw new Error(`RFC-374 frontend corpus missing ${file}`)
          const rel = slash(relative(REPO_ROOT, file))
          return detectNodeRunIdOrder(source, frontendChecker).map((hit) => ({ ...hit, file: rel }))
        }),
      ]
      expect(checkNodeRunOrderExceptions(hits, NODE_RUN_ORDER_EXCEPTIONS)).toEqual([])
      const [firstExceptionFile] = Object.keys(NODE_RUN_ORDER_EXCEPTIONS)
      const removed = { ...NODE_RUN_ORDER_EXCEPTIONS }
      delete removed[firstExceptionFile!]
      expect(
        checkNodeRunOrderExceptions(hits, removed).some((error) =>
          error.startsWith('unregistered:'),
        ),
      ).toBe(true)
      expect(
        checkNodeRunOrderExceptions(hits, {
          ...NODE_RUN_ORDER_EXCEPTIONS,
          'never.ts': { count: 1, reason: 'stale negative fixture' },
        }).some((error) => error.startsWith('stale:')),
      ).toBe(true)
    } finally {
      // RFC-700 T3b: release the frontend ts.Program immediately after RFC-374 so RFC-653 does
      // not share the worker heap with it (RFC-395 D4 uses lightweight syntax-only parsing below).
      loadedFrontend = undefined
    }
  }, 60_000)

  test('RFC-395 D4: backend, shared and frontend sources keep no epoch-1 mint order outside the oracle', () => {
    const { backendSharedProgram } = requireBackendLoaded()
    // RFC-700 T3b: `mintOrderHits` is pure syntax (zero TypeChecker queries). Reuse the already
    // loaded backend+shared ASTs, and parse frontend files with lightweight syntax-only
    // `ts.createSourceFile` (avoiding re-loading the full frontend `ts.Program`).
    const frontendHits = FRONTEND_FILES.flatMap((file) => {
      let text = SHARED_TEXT_CACHE.get(file)
      if (text === undefined) {
        text = readFileSync(file, 'utf8')
        SHARED_TEXT_CACHE.set(file, text)
      }
      if (
        !text.includes('seq') &&
        !text.includes('NodeRun') &&
        !text.includes('nodeRun') &&
        !text.includes('\\u') &&
        !text.includes('\\x')
      ) {
        return []
      }
      const source = ts.createSourceFile(
        file,
        text,
        ts.ScriptTarget.Latest,
        false,
        file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
      )
      return mintOrderHits({ path: slash(relative(REPO_ROOT, file)), source })
    })
    const backendUnits = [...BACKEND_FILES, ...SHARED_FILES]
      .map((file) => ({
        path: slash(relative(REPO_ROOT, file)),
        source: backendSharedProgram.getSourceFile(file)!,
      }))
      .filter((unit) => !unit.path.startsWith(MINT_ORDER_MIGRATION_PREFIX))
    const hits = [...backendUnits.flatMap(mintOrderHits), ...frontendHits]
    const unexplained = hits.filter(
      (hit) => !MINT_ORDER_EXCEPTIONS.has(hit.slice(hit.indexOf(':') + 1)),
    )
    expect(unexplained).toEqual([])
    const matched = new Set(hits.map((hit) => hit.slice(hit.indexOf(':') + 1)))
    expect([...MINT_ORDER_EXCEPTIONS.keys()].filter((key) => !matched.has(key))).toEqual([])
  }, 30_000)

  test('RFC-199: validation-context semantic source ratchet reuses backendSharedProgram', () => {
    const { backendSharedProgram, backendChecker } = requireBackendLoaded()
    const result = evaluateRfc199ValidationContextRatchet(backendSharedProgram, backendChecker)
    expect(
      result.sourceRelPaths,
      'A new helper receiving inventory resources needs explicit source-boundary review',
    ).toEqual([...RFC199_EXPECTED_SEMANTIC_SOURCES])
    expect(result.readsByFamily).toEqual({
      agent: [...RFC199_EXPECTED_SEMANTIC_READS.agent],
      skill: [...RFC199_EXPECTED_SEMANTIC_READS.skill],
      mcp: [...RFC199_EXPECTED_SEMANTIC_READS.mcp],
      plugin: [...RFC199_EXPECTED_SEMANTIC_READS.plugin],
    })
    for (const [family, missing] of Object.entries(result.missingByFamily)) {
      expect(
        missing,
        `${family} semantic reads missing from validation-context projection`,
      ).toEqual([])
    }
  }, 30_000)

  test('RFC-734: bootstrap/ hands a request on; it reads nothing of it and builds no answer', () => {
    const { backendSharedProgram, backendChecker } = requireBackendLoaded()
    const decisions = (rel: string): string[] => {
      const source = backendSharedProgram.getSourceFile(join(BACKEND_SRC, rel))
      if (source === undefined) throw new Error(`RFC-734 corpus missing ${rel}`)
      return requestDecisions(source, backendChecker).map((found) => `${rel}: ${found}`)
    }
    const files = BACKEND_FILES.map((file) => slash(relative(BACKEND_SRC, file))).filter((rel) =>
      rel.startsWith('bootstrap/'),
    )
    expect(files.length).toBeGreaterThan(60)
    expect(
      files.flatMap(decisions),
      'a step that looks at a request belongs to platform/http, to the inbound HTTP of the module that owns the ' +
        'decision, or to system-operations while the database moves; bootstrap/ only puts the steps in a row',
    ).toEqual([])
    // Where those steps are now, the rule sees them: the real types of Bun and Hono still resolve.
    for (const rel of [
      'platform/http/requestLog.ts',
      'platform/http/unmatchedRequest.ts',
      'modules/identity-access/inbound/http/tokenCallRecord.ts',
      'modules/system-operations/domain/maintenanceControlRequest.ts',
      'modules/system-operations/infrastructure/databaseMaintenanceResponse.ts',
    ])
      expect([rel, decisions(rel).length > 0]).toEqual([rel, true])
  }, 60_000)

  // Last on purpose: the scan resolves nearly every call of the backend program and grows the
  // checker's heap by about 3 GB; RFC-374 and RFC-395 D4 should not run on that heap. (CI passes
  // `--randomize`, so this order only holds for unrandomized runs.)
  test('RFC-653: no transaction callback reaches an external effect before commit or accumulates across a replay (exact ledgers)', () => {
    const { backendSharedProgram, backendChecker } = requireBackendLoaded()
    const scan = scanTransactionEffects(backendSharedProgram, backendChecker, {
      sourceRoot: BACKEND_SRC,
    })
    // Floors at the measured values (2026-12-05): a smaller corpus or a weaker entry derivation
    // turns this red; unresolved callback arguments may only shrink.
    expect(scan.scopes.length).toBeGreaterThanOrEqual(SCOPES_FLOOR)
    expect(scan.entryDeclarations).toBeGreaterThanOrEqual(ENTRY_DECLARATIONS_FLOOR)
    expect(scan.forwarders.length).toBeGreaterThanOrEqual(FORWARDERS_FLOOR)
    expect(scan.unresolvedCallbacks.length).toBeLessThanOrEqual(UNRESOLVED_CALLBACKS_CEILING)
    // Every matcher row the backend calls still resolves (declaration paths in bun-types /
    // @types/node and the platform modules have not drifted), and no allowance is stale.
    for (const row of EFFECT_TARGET_ROWS.filter((item) => item.live))
      expect(scan.resolvedTargets[row.id], row.id).toBeGreaterThanOrEqual(1)
    for (const allowance of TRANSACTION_EFFECT_ALLOWANCES)
      expect(scan.allowanceHits[allowance.path], allowance.path).toBeGreaterThanOrEqual(1)
    const observed = scan.findings.map(transactionEffectKey)
    const { unregistered, stale } = exactAllowlist(
      observed,
      TRANSACTION_EFFECT_EXCEPTIONS.map(transactionEffectKey),
    )
    expect({
      unregistered: unregistered.map((key) => {
        const finding = scan.findings[observed.indexOf(key)]!
        return `${key} at ${finding.file}:${finding.line} via ${finding.chain.join(' -> ')}`
      }),
      stale,
    }).toEqual({ unregistered: [], stale: [] })
    // Replay (2026-12-11): no callback accumulates into state that outlives one attempt (a replayed
    // SQLite transaction counted the rolled-back attempt again; RFC-693 design gate O1).
    const accumulations = scan.outerAccumulations.map(transactionOuterAccumulationKey)
    const replay = exactAllowlist(
      accumulations,
      TRANSACTION_OUTER_ACCUMULATION_EXCEPTIONS.map(transactionOuterAccumulationKey),
    )
    expect({
      unregistered: replay.unregistered.map((key) => {
        const finding = scan.outerAccumulations[accumulations.indexOf(key)]!
        return `${key} at ${finding.file}:${finding.line} (scope ${finding.scope})`
      }),
      stale: replay.stale,
    }).toEqual({ unregistered: [], stale: [] })
  }, 180_000)
})

describe('RFC-053 / RFC-097 / RFC-144: a status and a merge state change through their state machines only', () => {
  test('the direct writes of a task and of a node run, known by their types, equal their ledgers', () => {
    const writes = directWrites()
    expect(writes.length).toBeGreaterThanOrEqual(600)
    // An update whose table nobody can name would be in no ledger.
    expect(writes.filter(({ tables, kind }) => kind === 'update' && tables.length === 0)).toEqual(
      [],
    )
    expect(writesPerFile(writes, 'tasks', updates('status'))).toEqual({ ...TASK_STATUS_WRITES })
    expect(writesPerFile(writes, 'tasks', updatesOthersThan('status'))).toEqual({
      ...OTHER_TASK_WRITES,
    })
    expect(writesPerFile(writes, 'node_runs', updates('status'))).toEqual({
      ...NODE_RUN_STATUS_WRITES,
    })
    expect(
      writes
        .filter(
          (write) => write.tables.includes('node_runs') && updates('status')(write) && !write.meant,
        )
        .map(({ file, line }) => `${file}:${line} does not say that it is meant`),
    ).toEqual([])
    for (const [table, expected] of [
      ['node_run_runtime_states', { ...MERGE_STATE_WRITES }],
      // The column stood here until RFC-395; a run is born without a merge state.
      ['node_runs', {}],
    ] as const)
      for (const written of [updates('mergeState'), inserts('mergeState')])
        expect([table, writesPerFile(writes, table, written)]).toEqual([table, expected])
  }, 120_000)
})

describe('RFC-746: whoever writes a column that PostgreSQL parses as JSON makes its text fit for that', () => {
  test('the columns, the readers in SQL and the writers equal their ledgers', () => {
    const { backendSharedProgram } = requireBackendLoaded()
    const sourceOf = (rel: string): ts.SourceFile => {
      const source = backendSharedProgram.getSourceFile(join(BACKEND_SRC, rel))
      if (source === undefined) throw new Error(`parsed column corpus missing ${rel}`)
      return source
    }
    const readInSql: Record<string, readonly string[]> = {}
    for (const file of BACKEND_FILES.map((path) => slash(relative(BACKEND_SRC, path)))) {
      const texts = textsReadInSql(sourceOf(file))
      if (texts.length > 0) readInSql[file] = texts
    }
    expect(
      readInSql,
      'PostgreSQL parses a text whose members are read in SQL: say which column it is, and enter who writes it',
    ).toEqual(
      Object.fromEntries(
        Object.entries(READ_IN_SQL).map(([file, reads]) => [file, reads.map(([text]) => text)]),
      ),
    )
    const parsed = new Set([
      ...columnsParsedByTheSchema(persistenceSchema.tables),
      ...Object.values(READ_IN_SQL).flatMap((reads) => reads.map(([, column]) => column)),
    ])
    expect(
      Object.keys(PARSED_JSON_COLUMNS).sort(),
      'PostgreSQL parses this column: enter who writes it, and where its text is made fit for that',
    ).toEqual([...parsed].sort())
    for (const [column, writers] of Object.entries(PARSED_JSON_COLUMNS)) {
      const [table, name] = column.split('.') as [string, string]
      const { columns } = persistenceSchema.tables.find(({ id }) => id === table)!
      const key = Object.entries(columns).find(([, definition]) => definition.name === name)![0]
      expect([
        column,
        writesPerFile(directWrites(), table, (write) => write.columns.includes(key)),
      ]).toEqual([
        column,
        Object.fromEntries(Object.entries(writers).map(([file, { writes }]) => [file, writes])),
      ])
      for (const [file, { cleanedIn = [], plain }] of Object.entries(writers)) {
        expect([column, file, cleanedIn.length > 0]).toEqual([column, file, plain === undefined])
        for (const cleaner of cleanedIn)
          expect([column, cleaner, cleansStoredJson(sourceOf(cleaner))]).toEqual([
            column,
            cleaner,
            true,
          ])
      }
    }
  }, 120_000)
})

describe('RFC-294: a statement is known by the type of the table it names', () => {
  const overAllSources = <T>(
    scan: (source: ts.SourceFile, checker: ts.TypeChecker) => readonly T[],
  ): readonly (T & { readonly file: string })[] => {
    const { backendSharedProgram, backendChecker } = requireBackendLoaded()
    return BACKEND_FILES.flatMap((file) => {
      const rel = slash(relative(BACKEND_SRC, file))
      const source = backendSharedProgram.getSourceFile(file)
      if (source === undefined) throw new Error(`table statement corpus missing ${rel}`)
      return scan(source, backendChecker).map((found) => ({ file: rel, ...found }))
    })
  }

  test('the functions that are given a table are exactly the ones the scan asks', () => {
    const declared = overAllSources(takersOfAnyTable)
    const outside = declared.filter(({ name }) => !Object.hasOwn(TAKES_A_TABLE_INSIDE, name))
    expect(
      Object.fromEntries(outside.map(({ name, at }) => [name, at])),
      'a function that takes any table and is not in TAKES_A_TABLE hides which table its statement names',
    ).toEqual(Object.fromEntries(Object.entries(TAKES_A_TABLE).map(([name, { at }]) => [name, at])))
    expect(
      Object.fromEntries(
        declared
          .filter(({ name }) => Object.hasOwn(TAKES_A_TABLE_INSIDE, name))
          .map(({ name, file }) => [name, file]),
      ),
    ).toEqual({ ...TAKES_A_TABLE_INSIDE })
    const kept: Record<string, number> = {}
    for (const { file } of overAllSources((source, checker) =>
      takersKept(source, checker).map((as) => ({ as })),
    ))
      kept[file] = (kept[file] ?? 0) + 1
    expect(kept, 'called under another name, such a function is no statement to the scan').toEqual({
      ...TAKERS_KEPT,
    })
  }, 120_000)

  test('a table is used by its owner, in a store; a node run, a claim and a resource are written where the ledgers say', () => {
    const known = new Set(persistenceSchema.tables.map(({ id }) => id))
    const statements = overAllSources((source, checker) => tableStatements(source, checker, known))
    expect(statements.length).toBeGreaterThanOrEqual(3000)
    const unnamed: Record<string, number> = {}
    for (const { file, tables } of statements)
      if (tables.length === 0) unnamed[file] = (unnamed[file] ?? 0) + 1
    expect(unnamed, 'a statement whose table nobody can name is in no ledger').toEqual({
      ...TABLE_LEFT_TO_THE_CALLER,
    })
    expect(
      statementsOutsideTheStores(statements),
      'a statement belongs to a store of its module, in `infrastructure/`; word a sentence that reads like one differently',
    ).toEqual([])
    expect(
      usesOfForeignTables(statements, persistenceSchema.tables),
      'a table of another context is reached through a port of its owner; a query names nothing of its own like a table',
    ).toEqual([...TABLES_OF_ANOTHER_OWNER])
    expect(
      aliasesCalledLikeATable(statements, persistenceSchema.tables),
      'an alias has a name that no table has',
    ).toEqual([])
    expect(
      Object.fromEntries(
        Object.entries(writesOf(statements, 'node_runs')).flatMap(([file, { insert }]) =>
          insert === undefined ? [] : [[file, insert]],
        ),
      ),
    ).toEqual({ ...NODE_RUN_INSERTS })
    expect(writesOf(statements, 'task_execution_owners')).toEqual(TASK_OWNER_WRITES)
    for (const [table, expected] of Object.entries(RESOURCE_WRITES))
      expect([table, writesOf(statements, table)]).toEqual([table, expected])
    expect(
      [...Object.keys(RESOURCE_WRITES), ...BESIDE_THE_RESOURCES].sort(),
      'a table of the catalog holds a part of a resource, and has its ledger, or stands beside the resources',
    ).toEqual(
      persistenceSchema.tables
        .flatMap(({ id, owner }) => (owner === 'resource-catalog' ? [id] : []))
        .sort(),
    )
    // The kinds whose owner and visibility the catalog can change are its resources: each has a ledger.
    const kinds = statements
      .filter(({ file, use }) => use === 'update' && file.endsWith('/resourceAclRepository.ts'))
      .flatMap(({ tables }) => tables)
    expect(kinds.length).toBe(6)
    for (const kind of kinds) expect(Object.keys(RESOURCE_WRITES)).toContain(kind)
    const written = statements.filter(
      ({ tables, use, written: text }) =>
        text !== undefined &&
        use === 'update' &&
        ['tasks', 'node_runs', 'node_run_runtime_states'].some((table) => tables.includes(table)),
    )
    expect(writeCounts(written)).toEqual(WRITTEN_UPDATES_OF_A_RUN)
    expect(
      written.filter(({ written: text }) => /\b(?:status|merge_?state)\b/i.test(text!)),
      'a status and a merge state change through their state machines',
    ).toEqual([])
  }, 120_000)
})

describe('RFC-629 shared program guard negative fixtures', () => {
  test('forged violations bite across all six shared rules', () => {
    // RFC-696 T1c: share one virtual program across both negative probe files.
    const virtualProgram = nodeRunOrderVirtualProgram({
      '/probe.ts':
        'interface Promise<T> { then(): void }\n' +
        'interface Db { select(): Query; insert(): void; update(): void; delete(): void; transaction(fn: () => void): void; all(): void; run(): void }\n' +
        'interface Query { then(): void; getSQL(): void; get(): void }\n' +
        'declare const db: Db;\n' +
        'declare function asyncWork(): Promise<number>;\n' +
        'db.transaction(() => {});\n' +
        'void asyncWork();\n' +
        'db.select().get();\n',
      '/order.ts': 'declare const runId: string; runId > "other"; runId.localeCompare("other")',
    })
    const probeSource = virtualProgram.getSourceFile('/probe.ts')!
    const probeChecker = virtualProgram.getTypeChecker()
    expect(countBareTransactions(probeSource, probeChecker)).toBe(1)
    expect(countUnattendedVoidPromises(probeSource, probeChecker)).toBe(1)
    expect(sqliteQueryFindings(probeSource, probeChecker)).toEqual(['SQLite query .get'])
    expect(
      countNonCommentMatches(
        'db.transaction(async (tx) => { await tx.select() })',
        /\.transaction\s*\(\s*async\b/g,
      ),
    ).toBe(1)

    expect(
      detectNodeRunIdOrder(virtualProgram.getSourceFile('/order.ts')!, probeChecker).map(
        (hit) => hit.rule,
      ),
    ).toEqual(['R3', 'R4'])

    expect(
      mintOrderHits(
        sourceUnit('packages/frontend/src/probe.tsx', 'if (row.seq === null) return'),
      ).map((hit) => hit.slice(0, hit.indexOf(':'))),
    ).toEqual(['seq-null-check'])
  })
})
