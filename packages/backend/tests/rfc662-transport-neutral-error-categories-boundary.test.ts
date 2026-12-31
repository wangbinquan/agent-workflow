// RFC-662 (RFC-294 W9-C, first step) — DomainError carries a transport-neutral
// category; the HTTP status comes only from `platform/http/errorStatus.ts` (the table and its
// two lookups) and is rendered by `platform/http/errorResponse.ts` (the Hono handler).
//
// Why this file exists: before RFC-662 `DomainError` took Hono's ContentfulStatusCode
// (so domain / application depended on Hono through platform/errors, invisible to the
// direct-import layer gates), and HTTP statuses lived in two tables (the DomainError
// constructors and the UserAccessError kind table in the handler). This file locks:
//   AC-1  platform/errors imports no `hono`; DomainError has no `status` member;
//   AC-2  one category → HTTP status table in src/, and an exact set of its readers;
//   AC-3  the census of every DomainError construction, mapped through the table, equals
//         the oracle frozen from HEAD 45a816527's literal statuses (per code, per status,
//         per site count) — the oracle is never derived from the new table;
//   AC-4  the CrewStation helper wire keeps `status` and round-trips every category, the
//         persisted repository-preparation receipt keeps `status` (rows of either release stay
//         readable), and the handler / operation pipeline answer exactly as before. (The
//         statistics worker's event carries the category: `rfc633-statistics-read-worker.test.ts`.)
// Every structural rule runs its detector on a synthetic negative control first.

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import ts from 'typescript'
import { Hono } from 'hono'
import { DrizzleQueryError } from 'drizzle-orm'
import { backendUnits } from './architecture/census'
import {
  ConflictError,
  DomainError,
  ForbiddenError,
  GoneError,
  NotFoundError,
  UnauthorizedError,
  ValidationError,
} from '@/platform/errors/domainErrors'
import { APP_ERROR_CATEGORIES, type AppErrorCategory } from '@/platform/errors/errorCategory'
import { errorHandler } from '@/platform/http/errorResponse'
import {
  categoryOfHttpStatus,
  HTTP_STATUS_BY_CATEGORY,
  httpStatusOf,
} from '@/platform/http/errorStatus'
import {
  parseWorkspaceHelperOutcome,
  workspaceHelperFailureOf,
  workspaceHelperValue,
} from '@/platform/crewstation/workspaceProtocol'
import { invokeOperation, OperationContractViolation } from '@/platform/operations/invoke'
import {
  decodeWorkspacePreparationReceipt,
  encodeWorkspacePreparationReceipt,
} from '@/modules/source-control/infrastructure/workspaceMaterializer'
import { defineQueryOperation } from '@/platform/operations/definitions'
import { UserAccessError } from '@/modules/identity-access/domain/userAccessError'
import { z } from 'zod'
import {
  censusOfSources,
  censusOfTree,
  censusOfUnits,
  oracleOf,
  type CensusCounts,
  type CensusOracle,
} from './architecture/errorCategoryCensus'
import oracle from './fixtures/rfc662-error-code-status-oracle.json'

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..')
const SRC = join(import.meta.dir, '../src')
const TABLE_FILE = 'platform/http/errorStatus.ts'
const HANDLER_FILE = 'platform/http/errorResponse.ts'
const SRC_PREFIX = 'packages/backend/src/'

const BACKEND_ENTRIES = backendUnits(REPO_ROOT)
  .filter((unit) => unit.path.endsWith('.ts') && !unit.path.endsWith('.d.ts'))
  .map(
    (unit) =>
      [
        unit.path.startsWith(SRC_PREFIX) ? unit.path.slice(SRC_PREFIX.length) : unit.path,
        unit,
      ] as const,
  )
const BACKEND_UNITS = BACKEND_ENTRIES.map(([, unit]) => unit)
const SOURCES = new Map<string, string>(BACKEND_ENTRIES.map(([rel, unit]) => [rel, unit.text]))
const PARSED_BY_REL = new Map<string, ts.SourceFile>(
  BACKEND_ENTRIES.map(([rel, unit]) => [rel, unit.source]),
)

function parseSource(path: string, text: string): ts.SourceFile {
  const cached = PARSED_BY_REL.get(path)
  if (cached !== undefined && SOURCES.get(path) === text) return cached
  return ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
}

// --- AC-1 -------------------------------------------------------------------------------------------

function honoImports(sources: ReadonlyMap<string, string>, prefix: string): string[] {
  const hits: string[] = []
  for (const [path, text] of sources) {
    if (!path.startsWith(prefix)) continue
    const sf = parseSource(path, text)
    const visit = (node: ts.Node): void => {
      const specifier =
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier
          ? (node.moduleSpecifier as ts.StringLiteral).text
          : ts.isCallExpression(node) &&
              node.expression.kind === ts.SyntaxKind.ImportKeyword &&
              node.arguments[0] &&
              ts.isStringLiteral(node.arguments[0])
            ? node.arguments[0].text
            : ts.isImportTypeNode(node) &&
                ts.isLiteralTypeNode(node.argument) &&
                ts.isStringLiteral(node.argument.literal)
              ? node.argument.literal.text
              : null
      if (specifier !== null && (specifier === 'hono' || specifier.startsWith('hono/')))
        hits.push(`${path}: ${specifier}`)
      ts.forEachChild(node, visit)
    }
    visit(sf)
  }
  return hits
}

function domainErrorStatusMembers(text: string): string[] {
  const sf = ts.createSourceFile('domainErrors.ts', text, ts.ScriptTarget.Latest, true)
  const hits: string[] = []
  for (const statement of sf.statements) {
    if (!ts.isClassDeclaration(statement) || statement.name?.text !== 'DomainError') continue
    for (const member of statement.members) {
      if (ts.isConstructorDeclaration(member)) {
        for (const param of member.parameters)
          if (param.name.getText(sf) === 'status') hits.push('constructor parameter status')
      } else if (member.name?.getText(sf) === 'status') hits.push('member status')
    }
  }
  return hits
}

test('corpus: every backend source file is scanned (an empty walk would pass every rule)', () => {
  expect(SOURCES.size).toBeGreaterThanOrEqual(3500)
})

describe('AC-1: platform/errors is free of Hono and DomainError of HTTP statuses', () => {
  test('negative controls: the detectors see an import of hono and a status member', () => {
    const synthetic = new Map([
      [
        'platform/errors/x.ts',
        "import type { ContentfulStatusCode } from 'hono/utils/http-status'",
      ],
      ['platform/errors/y.ts', "type S = import('hono').Context"],
      ['platform/http/z.ts', "import type { ErrorHandler } from 'hono'"],
    ])
    expect(honoImports(synthetic, 'platform/errors/')).toEqual([
      'platform/errors/x.ts: hono/utils/http-status',
      'platform/errors/y.ts: hono',
    ])
    expect(
      domainErrorStatusMembers(
        'export class DomainError extends Error { constructor(readonly code: string, readonly status: number) { super(code) } }',
      ),
    ).toEqual(['constructor parameter status'])
    expect(
      domainErrorStatusMembers('export class DomainError extends Error { status = 400 }'),
    ).toEqual(['member status'])
  })

  test('no file under platform/errors imports hono', () => {
    // domainErrors, publicError, the category vocabulary (errorCategory), RFC-713's maintenance answer for a request the
    // application's work admission refused (databaseMaintenance), the code a failure is logged under (errorCode,
    // RFC-294 AC-17) and what a failure says (errorText, RFC-739).
    expect([...SOURCES.keys()].filter((path) => path.startsWith('platform/errors/')).length).toBe(6)
    expect(honoImports(SOURCES, 'platform/errors/')).toEqual([])
  })

  test('DomainError declares no status and carries its category at run time', () => {
    expect(domainErrorStatusMembers(SOURCES.get('platform/errors/domainErrors.ts')!)).toEqual([])
    const error = new DomainError('x', 'm', 'conflict')
    expect(error).not.toHaveProperty('status')
    expect(error.category).toBe('conflict')
    // Compile-time half (tsgo): `status` is not a key of DomainError.
    const noStatus: 'status' extends keyof DomainError ? never : true = true
    expect(noStatus).toBe(true)
  })
})

// --- AC-2 -------------------------------------------------------------------------------------------

const CATEGORY_NAMES: ReadonlySet<string> = new Set(APP_ERROR_CATEGORIES)
const isStatusLiteral = (node: ts.Node | undefined): boolean =>
  node !== undefined &&
  ts.isNumericLiteral(node) &&
  Number(node.text) >= 100 &&
  Number(node.text) <= 599

/** Tables keyed by categories (or identity-access kinds) whose values are HTTP statuses. */
function statusTables(sources: ReadonlyMap<string, string>): string[] {
  const hits: string[] = []
  for (const [path, text] of sources) {
    if (!/\b[1-5]\d\d\b/.test(text)) continue
    const sf = parseSource(path, text)
    const at = (node: ts.Node) =>
      `${path}:${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1}`
    const visit = (node: ts.Node): void => {
      if (ts.isObjectLiteralExpression(node)) {
        const keyed = node.properties.filter(
          (p): p is ts.PropertyAssignment =>
            ts.isPropertyAssignment(p) &&
            CATEGORY_NAMES.has(p.name.getText(sf).replace(/['"]/g, '')),
        )
        if (keyed.length >= 2 && keyed.every((p) => isStatusLiteral(p.initializer)))
          hits.push(`${at(node)} object`)
      }
      if (
        ts.isSwitchStatement(node) &&
        /(?:^|\.)(?:category|kind)$/.test(node.expression.getText(sf))
      ) {
        const returnsStatus = node.caseBlock.clauses.some(
          (clause) =>
            ts.isCaseClause(clause) &&
            ts.isStringLiteral(clause.expression) &&
            CATEGORY_NAMES.has(clause.expression.text) &&
            clause.statements.some(
              (statement) =>
                ts.isReturnStatement(statement) && isStatusLiteral(statement.expression),
            ),
        )
        if (returnsStatus) hits.push(`${at(node)} switch`)
      }
      if (
        ts.isConditionalExpression(node) &&
        /(?:^|\.)(?:category|kind)\s*[!=]==/.test(node.condition.getText(sf)) &&
        (isStatusLiteral(node.whenTrue) || isStatusLiteral(node.whenFalse))
      )
        hits.push(`${at(node)} conditional`)
      ts.forEachChild(node, visit)
    }
    visit(sf)
  }
  return hits
}

/** Files that import the table / its two lookups (`errorStatus`) or the handler (`errorResponse`). */
const TABLE_READERS: ReadonlySet<string> = new Set([
  // the inbound adapters: REST mount and the in-process MCP / operation chain take the handler
  'bootstrap/httpApplication.ts -> errorResponse',
  'platform/operations/boundOperationInvoker.ts -> errorResponse',
  'platform/http/errorResponse.ts -> errorStatus',
  // formats that carry an HTTP status across a process or release boundary
  'platform/crewstation/workspaceProtocol.ts -> errorStatus',
  'modules/source-control/infrastructure/local/fileRepositoryPreparationEffects.ts -> errorStatus',
  'modules/source-control/infrastructure/repositoryPreparationBridge.ts -> errorStatus',
  // the 500 detail that embeds the attach error's established status
  'modules/source-control/infrastructure/local/gitRepository.ts -> errorStatus',
])

function tableReaders(sources: ReadonlyMap<string, string>): string[] {
  const out: string[] = []
  for (const [path, text] of sources) {
    if (path === TABLE_FILE) continue
    for (const match of text.matchAll(
      /from ['"](?:@\/platform\/http\/|(?:\.\.?\/)+(?:platform\/)?http\/|\.\/)(errorStatus|errorResponse)['"]/g,
    ))
      if (path.startsWith('platform/http/') || !match[0].includes("'./"))
        out.push(`${path} -> ${match[1]}`)
  }
  return out.sort()
}

describe('AC-2: one category → HTTP status table', () => {
  test('negative controls: an object, a switch and a conditional status table are seen', () => {
    const synthetic = new Map([
      ['modules/a/infrastructure/x.ts', "const S = { conflict: 409, 'not-found': 404 }"],
      [
        'modules/b/inbound/y.ts',
        "function s(e: { kind: string }) { switch (e.kind) { case 'forbidden': return 403 } return 500 }",
      ],
      ['platform/z.ts', "const s = (e: { category: string }) => e.category === 'gone' ? 410 : 400"],
      ['platform/ok.ts', "const fine = { conflict: 'conflict', 'not-found': 'not-found' }"],
    ])
    expect(statusTables(synthetic)).toEqual([
      'modules/a/infrastructure/x.ts:1 object',
      'modules/b/inbound/y.ts:1 switch',
      'platform/z.ts:1 conditional',
    ])
    expect(
      tableReaders(
        new Map([
          [
            'modules/c/application/u.ts',
            "import { httpStatusOf } from '@/platform/http/errorStatus'",
          ],
          [
            'modules/d/inbound/v.ts',
            "import { errorHandler } from '@/platform/http/errorResponse'",
          ],
        ]),
      ),
    ).toEqual([
      'modules/c/application/u.ts -> errorStatus',
      'modules/d/inbound/v.ts -> errorResponse',
    ])
  })

  test('the only table is HTTP_STATUS_BY_CATEGORY, and it covers every category', () => {
    expect(statusTables(SOURCES).map((hit) => hit.replace(/:\d+ /, ' '))).toEqual([
      `${TABLE_FILE} object`,
    ])
    expect(Object.keys(HTTP_STATUS_BY_CATEGORY).sort()).toEqual([...APP_ERROR_CATEGORIES].sort())
    expect(SOURCES.has(HANDLER_FILE)).toBe(true)
  })

  test('the table, its lookups and the handler have an exact set of readers', () => {
    expect(tableReaders(SOURCES)).toEqual([...TABLE_READERS].sort())
  })

  test('the table keeps every established status (pinned literally, not derived)', () => {
    expect(HTTP_STATUS_BY_CATEGORY).toEqual({
      'invalid-request': 400,
      unauthenticated: 401,
      forbidden: 403,
      'not-found': 404,
      conflict: 409,
      stale: 409,
      gone: 410,
      'payload-too-large': 413,
      'unsupported-media-type': 415,
      'range-not-satisfiable': 416,
      validation: 422,
      'rate-limited': 429,
      internal: 500,
      'upstream-failed': 502,
      unavailable: 503,
      'upstream-timeout': 504,
    })
  })
})

// --- AC-3 -------------------------------------------------------------------------------------------

interface Drift {
  readonly key: string
  readonly expected: CensusCounts | undefined
  readonly actual: CensusCounts | undefined
}

function driftOf(frozen: CensusOracle, now: CensusOracle): Drift[] {
  const out: Drift[] = []
  const same = (a: CensusCounts | undefined, b: CensusCounts | undefined) =>
    JSON.stringify(a) === JSON.stringify(b)
  for (const [key, expected] of Object.entries(frozen.codes))
    if (!same(expected, now.codes[key])) out.push({ key, expected, actual: now.codes[key] })
  for (const [key, expected] of Object.entries(frozen.dynamicCodes))
    if (!same(expected, now.dynamicCodes[key]))
      out.push({ key: `dynamic ${key}`, expected, actual: now.dynamicCodes[key] })
  for (const [key, expected] of Object.entries(frozen.handedCodes))
    if (!same(expected, now.handedCodes[key]))
      out.push({ key: `handed ${key}`, expected, actual: now.handedCodes[key] })
  if (!same(frozen.passThrough, now.passThrough))
    out.push({ key: 'pass-through', expected: frozen.passThrough, actual: now.passThrough })
  return out
}

const toStatus = (value: string | number) => {
  if (typeof value !== 'string' || !CATEGORY_NAMES.has(value))
    throw new Error(`census: '${String(value)}' is not a category`)
  return HTTP_STATUS_BY_CATEGORY[value as AppErrorCategory]
}

// Both AC-3 cases run the census over the whole source tree (the negative control twice), so they carry an explicit limit
// like the other whole-tree scans (`tests/architecture/rfc395-fixture-direct-writes.test.ts`). Without one they took CI's
// 15 s default (`scripts/ci/run-backend-shard.ts` MULTI_WORKER_TEST_TIMEOUT_MS): under the nightly's coverage
// instrumentation the negative control ran 10.1 s, 15.9 s and 15.5 s (backend-full-nightly runs 47804059770, 48062054195,
// 48318582180; the last two timed out) and the census case 3.9–8.5 s.
const WHOLE_TREE_CENSUS_TIMEOUT_MS = 60_000

describe('AC-3: every DomainError keeps its HEAD status per code (oracle frozen from HEAD 45a816527)', () => {
  const frozen = oracle as unknown as CensusOracle

  test(
    'negative control: one changed category at a single-status code and at a multi-status code is red',
    () => {
      const swap = (path: string, from: string, to: string) => {
        const text = SOURCES.get(path)!
        expect(text.includes(from)).toBe(true)
        const overrides = new Map([[path, text.replace(from, to)]])
        return driftOf(
          frozen,
          oracleOf(censusOfUnits(BACKEND_UNITS, 'category', overrides), toStatus),
        ).map((d) => d.key)
      }
      expect(
        swap(
          'platform/crewstation/workspaceProtocol.ts',
          "      'payload-too-large',",
          "      'invalid-request',",
        ),
      ).toEqual(['hosted-command-input-too-large'])
      // task-not-found is 404 × 56 and 409 × 2: one more 409 site changes the counts, not the set.
      const path = [...SOURCES.keys()].find((p) =>
        /new NotFoundError\(\s*'task-not-found'/.test(SOURCES.get(p)!),
      )!
      const overrides = new Map([
        [
          path,
          SOURCES.get(path)!.replace(
            /new NotFoundError\(\s*'task-not-found'/,
            "new ConflictError('task-not-found'",
          ),
        ],
      ])
      expect(
        driftOf(
          frozen,
          oracleOf(censusOfUnits(BACKEND_UNITS, 'category', overrides), toStatus),
        ).map((d) => d.key),
      ).toEqual(['task-not-found'])
    },
    WHOLE_TREE_CENSUS_TIMEOUT_MS,
  )

  test(
    'the census maps every code to the frozen statuses',
    () => {
      const census = censusOfTree(SRC, 'category')
      // A site whose category is not a literal must be one of the frozen forwarding sites.
      expect(driftOf(frozen, oracleOf(census, toStatus))).toEqual([])
      // RFC-715: three restore codes left with the legacy pending markers and coordinator (restore-already-pending,
      // postgresql-restore-generation-mismatch, postgresql-restore-operation-mismatch); 1140 → 1137.
      // RFC-718: + backup-archive-damaged (the hosted verify's damaged archive, 409); 1137 → 1138.
      // RFC-721: identity-access's account error joined the family (its kind is the category, the status unchanged), so its
      // construction sites count now (the census reads `new UserAccessError`; the two aliased `AccessError` sites of
      // createManagedUser.ts stay invisible to it, as before): the five codes they share with other domain errors grow (identity-not-found 404
      // 1 → 3, provider-config-changed 409 1 → 2, system-user-immutable 422 1 → 2, user-not-found 404 4 → 10,
      // username-taken 409 2 → 4; the account-only codes are not in the oracle); task-execution's translation of the
      // state machine's refusal adds illegal-node-run-transition 422 × 1 (the 409 × 2 of setNodeRunStatusTx stay); the
      // two deleted route mappers take their eight forwarding sites (dynamic ConflictError / NotFoundError / ValidationError
      // `error.code` 4 → 2, 4 → 2, 9 → 7, ForbiddenError `error.code` 2 → gone). Code count unchanged.
      // RFC-733: the second copy of the task-status writer left production with its nine construction sites
      // (concurrent-task-transition 7 → 6, illegal-task-transition 5 → 4, task-execution-stale-owner 27 → 26, task-not-found
      // 404 56 → 55, task-source-terminal-closed / -merged 6 → 5, workspace-pruned 5 → 3, workspace-pruning 4 → 3). Every
      // status and the code count are unchanged.
      // RFC-734: so did the second copy of the node-run status writes (node-run-not-found 404 21 → 19,
      // task-source-terminal-closed / -merged 5 → 4), and the task-status writer refuses to bring a terminal task back instead
      // of admitting it (concurrent-task-transition 6 → 5, illegal-task-transition 4 → 5, task-source-terminal-closed / -merged
      // 4 → 3, workspace-pruned 3 → 1, workspace-pruning 3 → 2); statuses and code count again unchanged.
      // RFC-735: names only tests read left production with their construction sites (acl-missing-refs 7 → 6,
      // employee-type-ref-invalid 3 → 1, intent-session-not-found 21 → 20, intent-turn-in-flight 11 → 10, mcp-config-invalid
      // 2 → 1, mcp-name-in-use 3 → 2, mcp-not-found and workflow-not-found 404 11 → 10, user-not-found 10 → 9).
      // structural-diff-refs-failed (500) had its one site in gitChangedFilesBetween, which nothing called; 1138 → 1137. No
      // status changed.
      // RFC-735: the operations nobody calls left with theirs. Fourteen codes had no other site: ten skill-migration-* of the
      // finished skill identity move (path-unreadable 2 → 1 stays), employee-case-state-invalid, node-run-node-mismatch,
      // node-run-task-mismatch, task-id-filesystem-unsafe; 1137 → 1123. Fewer sites: identity-not-found 3 → 2,
      // intent-session-not-found 20 → 19, intent-turn-in-flight 10 → 9, mcp-not-found 404 10 → 9, source-task-not-replayable
      // 4 → 2, task-continuation-conflict 20 → 19. No status changed.
      // RFC-359 boot recovery: two watermark, two node projection and one attempt-history
      // conflict now report task-execution-recovery-required (409, 11 → 16). No new code.
      // RFC-370: what a start cannot read of one task keeps that task back as a conflict in its records does:
      // task-continuation-stale (409, 18 → 19). No new code.
      // RFC-737: webhook-ingress-unavailable (409) answered for a replay without its dispatcher, which the application's
      // composition now always gives; 1123 → 1122. The two request-size limits throw their error instead of writing its answer:
      // + review-body-too-large (413), zip-limit-exceeded + 413 × 1; 1122 → 1123.
      // RFC-738: the use cases of skills say each refusal in one place (skill-in-use 2 → 1, skill-not-found 404 20 → 9,
      // skill-operation-payload-invalid 6 → 1, skill-token-invalid 5 → 1). No status and no code changed.
      // RFC-739: who is a member of a task is asked in one place per owner instead of once per route group
      // (not-task-member 403 6 → 2). No status and no code changed.
      // RFC-731: a narrative request says itself that no repository has a base commit or can be opened, before the stored
      // structural diff could answer (task-no-base-commit 409 6 → 7, task-worktree-missing 410 11 → 12). No new code: what a
      // failed generation stores (narrative-*) is data in its row, not an error a request answers.
      // RFC-308: whether the worktrees of a repository have a config of their own is asked before it is written, and an answer
      // that could not be read is refused like a write that failed (workspace-exclude-config-failed 500 1 → 2). No new code.
      // 2026-12-27: + workgroup-question-without-leader (422 × 2: when the question is given, when it is sent); 1123 → 1124.
      // The same day: a question that waits for a person no longer fails the drive (task-execution-recovery-required 409
      // 16 → 15). No new code.
      // The same day: + task-question-target-will-not-rerun, task-question-open-wrapper-behind-target (409 × 1 each) and
      // task-question-target-in-fan-out (422 × 1): a question given to a node that nothing would come of; 1124 → 1127.
      // RFC-743: a route registered by its contract refuses a request that does not fit it with the code the operations already
      // use (validation-failed 422 4 → 5). No new code.
      // RFC-746 A: an update check installs with the ordinary installer, so its own copy of the installation left
      // (plugin-install-failed 422 10 → 7); a hosted installation reports a missing npm and a timeout under the codes of the
      // local one instead of as internal errors (npm-unavailable 2 → 3, plugin-install-timeout 1 → 3); the revision that the
      // plugin operations name is read in one place (plugin-operation-invalid 2 → 1). No new code.
      // RFC-746 D: + text-nul-character (422 × 1, the check of every route); a package that holds the character is refused at
      // its own place (package-invalid 422 42 → 43); the size limit of the diagram route counts what arrives and says its
      // refusal once (plantuml-source-too-large 413 2 → 1); 1127 → 1128. + database-migration-source-text (409 × 1, a move
      // that would meet a text PostgreSQL cannot store); 1128 → 1129.
      // RFC-746 E, the names of skill files: + skill-file-path-conflict (409 × 1), a file that would take the name of a folder,
      // lie below a file or differ from another in its case only; 1129 → 1130. A fusion whose agent left such a name says so
      // itself (fusion-proposal-invalid 422 2 → 3).
      // RFC-747: + workspace-directory-not-removed (500 × 1), a directory the clean-up could not take away, named among the
      // background jobs that keep failing; 1130 → 1131.
      // RFC-748: + graph-repair-already-requested, graph-repair-busy, graph-repair-evidence-unreadable,
      // graph-repair-nothing-to-repair, graph-repair-verification-outdated, graph-case-expired and graph-case-terminal
      // (409 × 1 each): what a request to repair a failed candidate, or a request to a finished task, is answered; 1131 → 1138.
      // The same request adds graph-design-not-found (404 3 → 4) and graph-request-invalid (422 2 → 3).
      // RFC-749: the recovery of the skill operations a release before RFC-401 left behind is gone, and its codes with it:
      // skill-operation-inactive, skill-operation-identity-mismatch, skill-operation-payload-invalid,
      // skill-migration-operation-authority-invalid and skill-migration-path-unreadable; 1138 → 1133. An installation or a
      // backup from before the floor: + source-version-unsupported (422 × 1); 1133 → 1134. The plan and the restore refuse a
      // PostgreSQL target in one place (postgresql-restore-target-not-empty 409 2 → 1).
      // RFC-751: an open wrapper behind the node that gets a question stands aside, so the question is taken
      // (- task-question-open-wrapper-behind-target); 1134 → 1133.
      // 2026-12-31: an operation that needs what another one broke off on is told so instead of waiting for the end of the drive
      // (task-execution-recovery-required 409 15 → 16). No new code.
      // The same day: + task-stopped (409 × 1), an answer or a decision for a task that has failed or was interrupted;
      // 1133 → 1134.
      expect(Object.keys(frozen.codes).length).toBe(1134)
      // RFC-737: the codes behind a name, `structural-diff-refs-failed` (500) among them, which RFC-735 took for gone when
      // its one written-out site left.
      expect(Object.keys(frozen.handedCodes).length).toBe(46)
      expect(frozen.handedCodes['structural-diff-refs-failed']).toEqual({ 500: 1 })
    },
    WHOLE_TREE_CENSUS_TIMEOUT_MS,
  )

  test('a code behind a name is found at the calls, the case and the local constant that choose it', () => {
    const HELPER = [
      "import { ConflictError } from '@/platform/errors/domainErrors'",
      'export function refuse(id: string, code: string) { throw new ConflictError(code, id) }',
      "export const missing = (code = 'thing-gone') => new NotFoundError(code, 'x')",
      'export function translate(code: string) {',
      '  switch (code) {',
      "    case 'a-taken':",
      "    case 'b-taken':",
      '      return new ConflictError(code, code)',
      '    default:',
      "      return new ValidationError(code, 'neither')",
      '  }',
      '}',
      'export function choose(root: boolean) {',
      "  const code = root ? 'root-changed' : 'part-changed'",
      '  throw new ConflictError(code, code)',
      '}',
      'export function passOn(code: string) { refuse(code, code) }',
      'export function readOff(error: { code: string }) { throw new ConflictError(error.code, error.code) }',
      "export const own = () => refuse('1', 'same-file')",
    ].join('\n')
    const sources = (changed: Record<string, string> = {}) =>
      new Map(
        Object.entries({
          'platform/errors/domainErrors.ts': SOURCES.get('platform/errors/domainErrors.ts')!,
          'a/helper.ts': HELPER,
          'a/index.ts': "export { refuse as deny } from './helper'",
          'b/user.ts': [
            "import { deny } from '@/a'",
            "import { missing, passOn } from '../a/helper'",
            "export const f = () => deny('1', 'through-a-second-name')",
            'export const g = () => [missing(), missing("said")]',
            "export const h = () => passOn('two-steps')",
          ].join('\n'),
          // The same name of another module is another function.
          'c/other.ts':
            "const refuse = (id: string, code: string) => [id, code]\nrefuse('1', 'not-mine')",
          ...changed,
        }),
      )
    const read = (changed?: Record<string, string>) =>
      oracleOf(censusOfSources(sources(changed), 'category'), toStatus)
    const handed = {
      'a-taken': { 409: 1 },
      'b-taken': { 409: 1 },
      'part-changed': { 409: 1 },
      'root-changed': { 409: 1 },
      said: { 404: 1 },
      'same-file': { 409: 1 },
      'thing-gone': { 404: 1 },
      'through-a-second-name': { 409: 1 },
      'two-steps': { 409: 1 },
    }
    expect(read().handedCodes).toEqual(handed)
    // What no name leads to stays a form: a code read off another error, and a parameter nobody gives a literal.
    expect(Object.keys(read().dynamicCodes)).toEqual([
      'ConflictError|code',
      'ConflictError|error.code',
      'NotFoundError|code',
      'ValidationError|code',
    ])
    // A helper that answers another status is seen at every code its callers give.
    const changed = read({
      'a/helper.ts': HELPER.replace(
        'throw new ConflictError(code, id)',
        'throw new NotFoundError(code, id)',
      ),
    })
    expect(
      driftOf({ ...read(), codes: {}, dynamicCodes: {} }, changed).map(({ key }) => key),
    ).toEqual(['handed same-file', 'handed through-a-second-name', 'handed two-steps'])
  })
})

// --- AC-4 -------------------------------------------------------------------------------------------

describe('AC-4: cross-boundary formats and the rendered wire are unchanged', () => {
  test('the CrewStation helper wire keeps status; every category round-trips to its status', () => {
    for (const category of APP_ERROR_CATEGORIES) {
      const failure = workspaceHelperFailureOf(new DomainError('c', 'm', category, { d: 1 }))
      expect(failure).toEqual({
        code: 'c',
        message: 'm',
        status: HTTP_STATUS_BY_CATEGORY[category],
        details: { d: 1 },
      })
      const wire = parseWorkspaceHelperOutcome(JSON.stringify({ ok: false, error: failure }))
      let thrown: unknown
      try {
        workspaceHelperValue(wire)
      } catch (error) {
        thrown = error
      }
      expect(thrown).toBeInstanceOf(DomainError)
      expect(httpStatusOf(thrown as DomainError)).toBe(HTTP_STATUS_BY_CATEGORY[category])
    }
  })

  test('the persisted preparation receipt keeps status: a HEAD-written failure row decodes to its category', () => {
    const headRow = JSON.stringify({
      version: 1,
      error: {
        code: 'cached-repo-has-references',
        message: 'm',
        status: 409,
        details: { count: 1 },
      },
    })
    const stored = encodeWorkspacePreparationReceipt(headRow)
    expect(JSON.parse(stored).error.status).toBe(409)
    const decoded = decodeWorkspacePreparationReceipt('task-1', stored)
    expect(categoryOfHttpStatus(decoded.error!.status)).toBe('conflict')
    // A row without the status field (a category-only format) is not this format.
    expect(() =>
      encodeWorkspacePreparationReceipt(
        JSON.stringify({ version: 1, error: { code: 'c', message: 'm', category: 'conflict' } }),
      ),
    ).toThrow()
  })

  test('a helper status outside the table falls back by class (the declared difference)', () => {
    expect(categoryOfHttpStatus(409)).toBe('conflict')
    expect(categoryOfHttpStatus(412)).toBe('invalid-request')
    expect(categoryOfHttpStatus(418)).toBe('invalid-request')
    expect(categoryOfHttpStatus(507)).toBe('internal')
    for (const status of new Set(Object.values(HTTP_STATUS_BY_CATEGORY)))
      expect(HTTP_STATUS_BY_CATEGORY[categoryOfHttpStatus(status)]).toBe(status)
  })

  const render = async (error: unknown) => {
    const app = new Hono()
    app.get('/', () => {
      throw error
    })
    app.onError(errorHandler)
    const response = await app.request('/')
    return { status: response.status, body: (await response.json()) as unknown }
  }

  test('errorHandler answers HEAD status and body for DomainError, subclasses, wrapped, account and lifecycle errors', async () => {
    const cases: Array<[unknown, number, unknown]> = [
      [
        new DomainError('d', 'm', 'invalid-request', { x: 1 }),
        400,
        { ok: false, code: 'd', message: 'm', details: { x: 1 } },
      ],
      [
        new UnauthorizedError(),
        401,
        { ok: false, code: 'unauthorized', message: 'missing or invalid token' },
      ],
      [new ForbiddenError(), 403, { ok: false, code: 'forbidden', message: 'forbidden' }],
      [new NotFoundError('n', 'm'), 404, { ok: false, code: 'n', message: 'm' }],
      [new ConflictError('c', 'm'), 409, { ok: false, code: 'c', message: 'm' }],
      [new GoneError('g', 'm'), 410, { ok: false, code: 'g', message: 'm' }],
      [new ValidationError('v', 'm'), 422, { ok: false, code: 'v', message: 'm' }],
      [
        new DrizzleQueryError('select 1', [], new ConflictError('w', 'm')),
        409,
        { ok: false, code: 'w', message: 'm' },
      ],
      // Two builder callbacks deep (implementation gate): unwrapped by platform/persistence/queryErrorCause.ts.
      [
        new DrizzleQueryError(
          'select 2',
          [],
          new DrizzleQueryError('select 1', [], new UserAccessError('not-found', 'u2', 'm')),
        ),
        404,
        { ok: false, code: 'u2', message: 'm' },
      ],
      [
        new DrizzleQueryError('select 1', [], new Error('driver failed')),
        500,
        { ok: false, code: 'internal-error', message: 'internal server error' },
      ],
      // RFC-721: the shared state machine's refusal reaches the handler as task-execution's translation (a validation
      // error with the same code and message); the handler has no special case for it any more.
      [
        new ValidationError(
          'illegal-node-run-transition',
          "illegal node_run transition: from='done' via event='mark-running'",
        ),
        422,
        {
          ok: false,
          code: 'illegal-node-run-transition',
          message: "illegal node_run transition: from='done' via event='mark-running'",
        },
      ],
      [
        new UserAccessError('validation', 'u', 'm', { f: 1 }),
        422,
        { ok: false, code: 'u', message: 'm', details: { f: 1 } },
      ],
      [new UserAccessError('conflict', 'u', 'm'), 409, { ok: false, code: 'u', message: 'm' }],
      [new UserAccessError('forbidden', 'u', 'm'), 403, { ok: false, code: 'u', message: 'm' }],
      [new UserAccessError('not-found', 'u', 'm'), 404, { ok: false, code: 'u', message: 'm' }],
      [
        Object.assign(new Error('x'), { name: 'UserAccessError', kind: 'internal', code: 'c' }),
        500,
        { ok: false, code: 'internal-error', message: 'internal server error' },
      ],
      [
        new Error('boom'),
        500,
        { ok: false, code: 'internal-error', message: 'internal server error' },
      ],
    ]
    for (const [error, status, body] of cases) expect(await render(error)).toEqual({ status, body })
  })

  test('the operation pipeline admits a domain error by the public code its HEAD status gave', async () => {
    const HEAD_CODE: Readonly<Record<AppErrorCategory, string>> = {
      forbidden: 'forbidden',
      'not-found': 'not-found',
      conflict: 'conflict',
      stale: 'conflict',
      gone: 'conflict',
      validation: 'validation-failed',
      unavailable: 'unavailable',
      'invalid-request': 'internal-error',
      unauthenticated: 'internal-error',
      'payload-too-large': 'internal-error',
      'unsupported-media-type': 'internal-error',
      'range-not-satisfiable': 'internal-error',
      'rate-limited': 'internal-error',
      internal: 'internal-error',
      'upstream-failed': 'internal-error',
      'upstream-timeout': 'internal-error',
    }
    for (const category of APP_ERROR_CATEGORIES) {
      for (const declared of [
        'forbidden',
        'not-found',
        'conflict',
        'validation-failed',
        'unavailable',
        'internal-error',
      ] as const) {
        const thrown = new DomainError('probe', 'm', category)
        const operation = defineQueryOperation({
          id: 'rfc662.probe.v1',
          summary: 'probe',
          permissions: [],
          publicReason: 'test-only fixture',
          publicErrors: [declared],
          inputSchema: z.object({}).strict(),
          outputSchema: z.object({}).strict(),
          invoke: () => {
            throw thrown
          },
        })
        const outcome = await invokeOperation(operation, {}, {}).catch((error: unknown) => error)
        if (HEAD_CODE[category] === declared) expect(outcome).toBe(thrown)
        else expect(outcome).toBeInstanceOf(OperationContractViolation)
      }
    }
  })
  // Implementation gate: before RFC-662 any thrown object with a numeric `status` was classified by it. A foreign error
  // carrying a remote call's status (an outbound client error) still is; only DomainError moved to categories.
  test('a foreign error with an HTTP status keeps its pre-RFC-662 classification', async () => {
    const HEAD_FOREIGN: Readonly<Record<number, string>> = {
      403: 'forbidden',
      404: 'not-found',
      409: 'conflict',
      410: 'conflict',
      412: 'resource-operation-stale',
      422: 'validation-failed',
      503: 'unavailable',
      400: 'internal-error',
      500: 'internal-error',
    }
    for (const [status, code] of Object.entries(HEAD_FOREIGN)) {
      for (const declared of [code, 'internal-error'] as const) {
        const thrown = Object.assign(new Error('remote refused'), { status: Number(status) })
        const operation = defineQueryOperation({
          id: 'rfc662.foreign.v1',
          summary: 'probe',
          permissions: [],
          publicReason: 'test-only fixture',
          publicErrors: [declared as 'internal-error'],
          inputSchema: z.object({}).strict(),
          outputSchema: z.object({}).strict(),
          invoke: () => {
            throw thrown
          },
        })
        const outcome = await invokeOperation(operation, {}, {}).catch((error: unknown) => error)
        expect([status, declared, outcome === thrown]).toEqual([
          status,
          declared,
          declared === code,
        ])
      }
    }
  })
})

describe('readers of a `category` that is not the DomainError one', () => {
  // RFC-662 design §0.5: `describeFailure` in the automatic database upgrade reads RFC-626's migration failure
  // category. Before DomainError carried a `category`, a DomainError reaching it printed only its text; it still must.
  test('the auto-upgrade failure text keeps DomainError categories out', () => {
    const text = readFileSync(
      join(SRC, 'modules/system-operations/application/epochSwitch/autoUpgrade.ts'),
      'utf8',
    )
    expect(text).toMatch(/value instanceof DomainError\s*\?\s*undefined\s*:/)
  })
})
