// RFC-678 (RFC-294 S17 batch 12, entry G) — the workgroup task room moved from resource-catalog into task-execution.
//
// The room (its persistence, seven commands, three queries, contracts, projection, route binding with its operation refs
// and its seven MCP tools) read and wrote task-execution's four tables from resource-catalog: nine ledger keys, a public
// participant (`WorkgroupTaskRoomTaskParticipantInTx`) and the required-SPI binding `workgroup-task-room-provider` existed
// only for it. It moved into task-execution's layers unchanged; resource-catalog keeps the two parts that are its own —
// the agent visibility check for members a config update adds (new `infrastructure/workgroupRoomAgentVisibility.ts`, bound
// to the room's transaction) and the dynamic-workflow revalidation / save-as — which bootstrap hands to the room's ports.
// This guard locks:
// ① the closed crossings: the nine keys are gone from the module ledger and no ledger entry lets resource-catalog name a
//    room table (the rfc317 gate equates the live crossings with the ledger, RFC-661); the changed resource-catalog files
//    name none of the four tables, the moved files cross nothing; negative control on those files alone;
// ② the placement: the ten resource-catalog paths are gone, the room lives in task-execution's layers, resource-catalog
//    declares no room symbol and hands out exactly its two implementations, which import nothing from task-execution;
// ③ the retired required-SPI binding (the gates classify the old import as an off-DAG edge);
// ④ task-execution's public: the six room participant types withdrawn (declared once, in the room's ports), the clarify
//    half collaboration implements kept;
// ⑤ the wiring: bootstrap composes the room once with the two resource-catalog parts, the active-user directory and the
//    task topic, the route mounts from task-execution in its HEAD slot (read from the syntax tree, once, after the
//    resource packages and before the task archive), the MCP assembly takes the tools and the pending ref
//    from task-execution, the test helper binds the same factory; compile-time `satisfies` on the three port bindings;
// ⑥ the eight operation refs and the ten routes' metadata, equal to HEAD d661055b;
// ⑦ the seven MCP tools' fixture rows (owner task-execution, HEAD list / dispatch hashes) and their place in `tools/list`;
// ⑧ behaviour on both engines: the room's receipts and errors, side events in order (frames, fact changes, drives,
//    resumability checks, collaborator calls), committed-event identities (`correlationRef = eventGroupId`, operation
//    refs), task status transitions, room rows and room statements equal the HEAD goldens
//    (`fixtures/rfc678-workgroup-task-room-goldens.json`, recorded at HEAD with the resource-catalog composition); a room
//    whose agent check lets a hidden agent through is told apart.
// Every source judgement has a negative control on altered text.
//
// RFC-679 (RFC-294 S15 batch 3) moved the room's use cases on, out of task-execution's infrastructure into its
// application (`application/workgroup/taskRoomCommands.ts`, `taskRoomQueries.ts`, `taskRoomLoad.ts`; the pure rules into
// `domain/workgroup/roomRules.ts`); the infrastructure file keeps the transaction runner and the room session, the only
// code that names the four tables. ① and ② follow the files to their RFC-679 homes; ⑧'s goldens are unchanged.
import { openApplicationWork } from './helpers/applicationWorkFixture'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { beforeEach, describe, expect, test } from 'bun:test'
import { Hono } from 'hono'
import ts from 'typescript'
import goldens from './fixtures/rfc678-workgroup-task-room-goldens.json'
import moduleDebt from './fixtures/rfc395-module-table-ownership-debt.json'
import mcpSurface from './fixtures/rfc672-mcp-surface.json'
import { backendUnits, sourceUnit } from './architecture/census'
import { createGateCorpus, offDagOfferedPairs } from './architecture/rfc294Gates'
import {
  crossingKey as key,
  crossingsIn as crossings,
  MODULE_LEDGER_KEYS as ledgerKeys,
  MODULES,
  moduleUnit,
  referencedTables,
} from './helpers/closedTableCrossings'
import { describeEachProvider } from './helpers/eachProvider'
import { TEST_MEMBER_ADMISSION } from './helpers/memberAdmission'
import { taskExecutionParticipants } from './helpers/taskExecutionParticipantBindings'
import { taskMembershipSubquery } from './helpers/taskMembershipFacts'
import {
  recordRoomGolden,
  ROOM_GOLDEN_COMMAND_CONTEXT,
  ROOM_GOLDEN_SCENARIOS,
  type RoomComposer,
  type RoomGoldenRecord,
} from './helpers/workgroupTaskRoomGoldens'
import { composeMcpToolSurface } from '@/bootstrap/mcpToolContributions'
import { composeWorkgroupTaskRoomClarifyParticipantFactory } from '@/modules/collaboration/composition/workgroupTaskRoomClarify'
import {
  createWorkgroupRoomAgentVisibility,
  createWorkgroupTaskRoomDynamicWorkflow,
} from '@/modules/resource-catalog/composition'
import { mountWorkgroupTaskRoutes } from '@/modules/task-execution/composition'
import {
  WORKGROUP_ROOM_MCP_TOOLS,
  WORKGROUP_TASK_OPERATION_REFS,
} from '@/modules/task-execution/composition/mcp'
import {
  composeWorkgroupTaskRoom,
  createWorkgroupTaskRoomActiveUsers,
} from '@/modules/task-execution/composition/workgroupTaskRoom'
import { composeWorkgroupTaskRoomTaskParticipantFactory } from '@/modules/task-execution/composition/workgroupTaskRoomTask'
import type {
  WorkgroupTaskRoomActiveUserDirectory,
  WorkgroupTaskRoomAgentVisibilityInTx,
  WorkgroupTaskRoomDynamicWorkflowOperations,
} from '@/modules/task-execution/application/ports/workgroupTaskRoom'
import { allRouteMeta } from '@/platform/http/routeRegistry'
import { useScopedRouteRegistry } from './helpers/scopedRouteRegistry'

/** RFC-683: typed — the cleared module ledger's empty JSON array would infer `never[]`. */
const MODULE_DEBT: readonly Readonly<{
  table: string
  owner: string
  module: string
  file: string
  removeWhen: string
}>[] = moduleDebt.entries

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..')
const SRC = 'packages/backend/src/'
const BACKEND_UNITS = backendUnits(REPO_ROOT)
const UNIT_BY_REL = new Map(
  BACKEND_UNITS.filter((unit) => unit.path.startsWith(SRC)).map((unit) => [
    unit.path.slice(SRC.length),
    unit,
  ]),
)
const read = (rel: string) => UNIT_BY_REL.get(rel)!.text
const compact = (text: string) => text.replace(/\s+/g, '')
const parse = (path: string, text: string) => {
  const cached = UNIT_BY_REL.get(path) ?? UNIT_BY_REL.get(`modules/${path}`)
  if (cached !== undefined && cached.text === text) return cached.source
  return sourceUnit(path, text).source
}
function each(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node)
  ts.forEachChild(node, (child) => each(child, visit))
}

const RC = 'resource-catalog/'
const TE = 'task-execution/'
const ROOM_TABLES = [
  'workgroupTaskState',
  'workgroupAssignments',
  'workgroupMessages',
  'workgroupMemberCursors',
]
/** The nine cleared ledger keys (RFC-654 appendix A, row G). */
const CLEARED = [
  ['workgroupAssignments', 'resource-catalog/infrastructure/workgroupTaskRoom.ts'],
  ['workgroupAssignments', 'resource-catalog/infrastructure/workgroupTaskRoomCommands.ts'],
  ['workgroupAssignments', 'resource-catalog/infrastructure/workgroupTaskRoomQueries.ts'],
  ['workgroupMemberCursors', 'resource-catalog/infrastructure/workgroupTaskRoomCommands.ts'],
  ['workgroupMessages', 'resource-catalog/infrastructure/workgroupTaskRoomCommands.ts'],
  ['workgroupMessages', 'resource-catalog/infrastructure/workgroupTaskRoomQueries.ts'],
  ['workgroupTaskState', 'resource-catalog/infrastructure/workgroupTaskRoom.ts'],
  ['workgroupTaskState', 'resource-catalog/infrastructure/workgroupTaskRoomCommands.ts'],
  ['workgroupTaskState', 'resource-catalog/infrastructure/workgroupTaskRoomQueries.ts'],
] as const
/**
 * Where each moved file was (HEAD d661055b) and where it is (both below `src/modules/`). RFC-679: the commands, the
 * queries and the submission codec moved on into task-execution's application (their RFC-678 paths are gone).
 */
const MOVED: ReadonlyArray<readonly [string, string]> = [
  [`${RC}infrastructure/workgroupTaskRoom.ts`, `${TE}infrastructure/workgroupTaskRoom.ts`],
  [
    `${RC}infrastructure/workgroupTaskRoomCommands.ts`,
    `${TE}application/workgroup/taskRoomCommands.ts`,
  ],
  [
    `${RC}infrastructure/workgroupTaskRoomQueries.ts`,
    `${TE}application/workgroup/taskRoomQueries.ts`,
  ],
  [`${RC}infrastructure/workgroupTaskSubmission.ts`, `${TE}application/workgroup/taskRoomLoad.ts`],
  [`${RC}application/workgroups/workgroupTaskRoom.ts`, `${TE}application/workgroup/taskRoom.ts`],
  [
    `${RC}application/workgroups/taskRoomContracts.ts`,
    `${TE}application/workgroup/taskRoomContracts.ts`,
  ],
  [
    `${RC}application/workgroups/workgroupRoomProjection.ts`,
    `${TE}domain/workgroup/roomProjection.ts`,
  ],
  [`${RC}composition/workgroupTaskRoom.ts`, `${TE}composition/workgroupTaskRoom.ts`],
  [`${RC}inbound/http/workgroupTaskRoutes.ts`, `${TE}inbound/http/workgroupTaskRoutes.ts`],
  [`${RC}inbound/mcp/workgroupRoomTools.ts`, `${TE}inbound/mcp/workgroupRoomTools.ts`],
]
/** The room's new task-execution files besides the moved ones. */
const ADDED = [
  `${TE}application/ports/workgroupTaskRoom.ts`,
  `${TE}application/workgroup/taskRoomActiveUsers.ts`,
]
/** The session (`[0]`, the only file naming the four tables) and the two use-case files (RFC-679). */
const ROOM_FILES = MOVED.slice(0, 3).map(([, to]) => to)
const RC_VISIBILITY = `${RC}infrastructure/workgroupRoomAgentVisibility.ts`
const RC_DYNAMIC_WORKFLOW = `${RC}application/workgroups/taskRoomCollaborators.ts`
/** The resource-catalog files RFC-678 changed (they must name no room table). */
const RC_CHANGED = [
  RC_VISIBILITY,
  RC_DYNAMIC_WORKFLOW,
  `${RC}application/workgroups/ports.ts`,
  `${RC}composition.ts`,
  `${RC}composition/mcp.ts`,
  `${RC}inbound/http/operationRefs.ts`,
]
/** Symbols only the room has: none may be declared or named in resource-catalog. */
const ROOM_SYMBOLS = [
  'composeWorkgroupTaskRoom',
  'createWorkgroupTaskRoomApplication',
  'createWorkgroupTaskRoomCommands',
  'createWorkgroupTaskRoomQueries',
  'createWorkgroupTaskRoomTransactionRunner',
  'createWorkgroupTaskRoomSession',
  'createWorkgroupTaskRoomActiveUsers',
  'mountWorkgroupTaskRoutes',
  'WORKGROUP_TASK_OPERATION_REFS',
  'RESOURCE_CATALOG_MCP_TOOLS',
  'WORKGROUP_ROOM_MCP_TOOLS',
  'workgroupTaskSubmissionBody',
  'WorkgroupTaskRoomModule',
  'WorkgroupTaskRoomCommands',
  'WorkgroupTaskRoomQueries',
  'WorkgroupTaskRoomActiveUserDirectory',
  'WorkgroupTaskRoomTaskParticipantInTx',
  'WorkgroupTaskRoomEventIdentity',
  'WorkgroupTaskRoomSession',
  'WorkgroupTaskRoomTransactionRunner',
]
/** task-execution public withdrew these (they had no consumer outside the room). */
const WITHDRAWN = [
  'WorkgroupTaskRoomAutonomyDismissalResult',
  'WorkgroupTaskRoomEventIdentity',
  'WorkgroupTaskRoomHolderClose',
  'WorkgroupTaskRoomHostRunSnapshot',
  'WorkgroupTaskRoomTaskParticipantInTx',
  'WorkgroupTaskRoomTaskSnapshot',
]
/** …and kept these (collaboration implements the clarify half). */
const KEPT_PUBLIC = [
  'WorkgroupTaskRoomClarifyParticipantInTx',
  'WorkgroupTaskRoomClarifyProjection',
  'WorkgroupTaskRoomOpenSelfClarifyPark',
]
const PORTS = [
  'WorkgroupTaskRoomActiveUserDirectory',
  'WorkgroupTaskRoomAgentVisibility',
  'WorkgroupTaskRoomAgentVisibilityInTx',
  'WorkgroupTaskRoomDynamicWorkflowOperations',
]
const TE_PUBLIC = ['commands', 'events', 'participants', 'queries', 'types'] as const

function walk(rel: string): string[] {
  const prefix = `modules/${rel}/`
  return BACKEND_UNITS.filter(
    (unit) => unit.path.startsWith(`${SRC}${prefix}`) && unit.path.endsWith('.ts'),
  ).map((unit) => unit.path.slice(`${SRC}modules/`.length))
}

/** Identifiers a file declares or names in code (comments and strings excluded). */
export function roomSymbolsIn(path: string, text: string): string[] {
  const found = new Set<string>()
  each(parse(path, text), (node) => {
    if (ts.isIdentifier(node) && ROOM_SYMBOLS.includes(node.text)) found.add(node.text)
  })
  return [...found].sort()
}

/** Static module specifiers of a file. */
function specifiers(path: string, text: string): string[] {
  return parse(path, text)
    .statements.filter(
      (statement): statement is ts.ImportDeclaration | ts.ExportDeclaration =>
        (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) &&
        statement.moduleSpecifier !== undefined &&
        ts.isStringLiteral(statement.moduleSpecifier),
    )
    .map((statement) => (statement.moduleSpecifier as ts.StringLiteral).text)
}

/** Calls that open a transaction (`with…Serializable` / `with…Write` / `…Transaction(` / `databaseSessionFor`), compacted. */
export function transactionCalls(text: string): string[] {
  return [
    ...compact(text).matchAll(
      /(?<![A-Za-z0-9_.])(with[A-Za-z]*(?:Serializable|Write)|run[A-Za-z]*Transaction|databaseSessionFor)\(([^,)]*)[,)]/g,
    ),
  ].map((match) => `${match[1]}(${match[2]},`)
}

/** The names a file imports from one specifier (`local` or `imported as local`, `type` marked), sorted. */
export function namedImports(path: string, text: string, from: string): string[] {
  const out: string[] = []
  for (const statement of parse(path, text).statements) {
    if (
      !ts.isImportDeclaration(statement) ||
      !ts.isStringLiteral(statement.moduleSpecifier) ||
      statement.moduleSpecifier.text !== from
    )
      continue
    const bindings = statement.importClause?.namedBindings
    if (bindings !== undefined && ts.isNamedImports(bindings))
      for (const element of bindings.elements)
        out.push(
          `${element.isTypeOnly || statement.importClause?.isTypeOnly === true ? 'type ' : ''}${
            element.propertyName === undefined
              ? element.name.text
              : `${element.propertyName.text} as ${element.name.text}`
          }`,
        )
  }
  return out.sort()
}

/** Names a file declares at top level or re-exports. */
function offered(path: string, text: string): string[] {
  const names: string[] = []
  for (const statement of parse(path, text).statements) {
    if (
      (ts.isInterfaceDeclaration(statement) ||
        ts.isTypeAliasDeclaration(statement) ||
        ts.isFunctionDeclaration(statement)) &&
      statement.name !== undefined
    )
      names.push(statement.name.text)
    if (ts.isVariableStatement(statement))
      for (const declaration of statement.declarationList.declarations)
        if (ts.isIdentifier(declaration.name)) names.push(declaration.name.text)
    if (
      ts.isExportDeclaration(statement) &&
      statement.exportClause !== undefined &&
      ts.isNamedExports(statement.exportClause)
    )
      for (const element of statement.exportClause.elements) names.push(element.name.text)
  }
  return names
}

// ---------------------------------------------------------------------------------------------------------------------
// ① the closed crossings
// ---------------------------------------------------------------------------------------------------------------------

describe('RFC-678 ① the room tables are task-execution’s alone', () => {
  test('the nine keys are gone from the ledger, and no ledger entry lets resource-catalog name a room table', () => {
    expect(
      CLEARED.map(([table, file]) => key({ table, file })).filter((k) => ledgerKeys.has(k)),
    ).toEqual([])
    expect(
      MODULE_DEBT.filter(
        (entry) => entry.module === 'resource-catalog' && ROOM_TABLES.includes(entry.table),
      ),
    ).toEqual([])
    expect(
      MODULE_DEBT.filter((entry) => entry.removeWhen.startsWith('RFC-294 S17 第 12 批')),
    ).toEqual([])
  })

  test('the changed resource-catalog files name none of the four tables; the moved files and the visibility check cross nothing', () => {
    for (const file of RC_CHANGED)
      expect([
        file,
        referencedTables(moduleUnit(file)).filter((t) => ROOM_TABLES.includes(t)),
      ]).toEqual([file, []])
    const room = ROOM_FILES.map(moduleUnit)
    expect(crossings(room)).toEqual([])
    expect([...new Set(room.flatMap((unit) => referencedTables(unit)))].sort()).toEqual(
      [...ROOM_TABLES].sort(),
    )
    const visibility = moduleUnit(RC_VISIBILITY)
    expect(crossings([visibility])).toEqual([])
    expect(referencedTables(visibility)).toEqual(['agents', 'resourceGrants'])
  })

  test('negative control: the room files back at their HEAD paths reopen the room tables (the session names all four, the use cases none); a room read in resource-catalog is reported', () => {
    const rehomed = MOVED.slice(0, 3).map(([from, to]) =>
      sourceUnit(MODULES + from, moduleUnit(to).text),
    )
    expect(crossings(rehomed).sort()).toEqual(
      ROOM_TABLES.map((table) => `${table}|${RC}infrastructure/workgroupTaskRoom.ts`).sort(),
    )
    // HEAD's nine keys stay cleared: every one of them names a room table and a resource-catalog file.
    for (const [table, file] of CLEARED)
      expect([table, ROOM_TABLES.includes(table), file.startsWith(RC)]).toEqual([table, true, true])
    const probe = sourceUnit(
      MODULES + RC_VISIBILITY,
      `${moduleUnit(RC_VISIBILITY).text}\nexport const probe = (db: never) => tablesOf(db).workgroupMessages\n`,
    )
    expect(crossings([probe])).toEqual([`workgroupMessages|${RC_VISIBILITY}`])
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// ② the placement
// ---------------------------------------------------------------------------------------------------------------------

/** What resource-catalog's composition hands out from the two room implementations. */
export function roomExportsOf(path: string, text: string): string[] {
  const out: string[] = []
  for (const statement of parse(path, text).statements)
    if (
      ts.isExportDeclaration(statement) &&
      statement.moduleSpecifier !== undefined &&
      ts.isStringLiteral(statement.moduleSpecifier) &&
      statement.exportClause !== undefined &&
      ts.isNamedExports(statement.exportClause) &&
      [
        './infrastructure/workgroupRoomAgentVisibility',
        './application/workgroups/taskRoomCollaborators',
      ].includes(statement.moduleSpecifier.text)
    )
      for (const element of statement.exportClause.elements)
        out.push(`${statement.moduleSpecifier.text}#${element.name.text}`)
  return out
}

describe('RFC-678 ② the room lives in task-execution; resource-catalog keeps its two parts', () => {
  test('the ten old paths are gone; the moved and added files exist in task-execution’s layers', () => {
    for (const [from, to] of MOVED) {
      expect([from, existsSync(resolve(REPO_ROOT, SRC, 'modules', from))]).toEqual([from, false])
      expect([to, existsSync(resolve(REPO_ROOT, SRC, 'modules', to))]).toEqual([to, true])
    }
    for (const file of ADDED)
      expect([file, existsSync(resolve(REPO_ROOT, SRC, 'modules', file))]).toEqual([file, true])
    // The pure projection takes nothing but shared (task-execution's domain).
    const projection = `${TE}domain/workgroup/roomProjection.ts`
    expect(specifiers(projection, read(`modules/${projection}`))).toEqual([
      '@agent-workflow/shared',
    ])
    // One transaction primitive, task-execution's serializable one (HEAD: resource-catalog's, the same
    // `DatabaseSession.serializable`); the room files open no other transaction.
    expect(transactionCalls(read(`modules/${ROOM_FILES[0]}`))).toEqual([
      'withTaskExecutionSerializable(dependencies.db,',
    ])
    for (const file of ROOM_FILES.slice(1))
      expect([file, transactionCalls(read(`modules/${file}`))]).toEqual([file, []])
    expect(
      namedImports(ROOM_FILES[0]!, read(`modules/${ROOM_FILES[0]}`), './ownedTaskExecution'),
    ).toEqual(['type TaskExecutionTransaction', 'withTaskExecutionSerializable'])
  })

  test('no resource-catalog file declares or names a room symbol', () => {
    const files = walk('resource-catalog')
    expect(files.length).toBeGreaterThan(300)
    expect(
      files.flatMap((file) =>
        roomSymbolsIn(file, read(`modules/${file}`)).map((symbol) => `${file}: ${symbol}`),
      ),
    ).toEqual([])
  })

  test('resource-catalog hands out exactly its two implementations; neither imports task-execution', () => {
    expect(roomExportsOf('composition.ts', read(`modules/${RC}composition.ts`))).toEqual([
      './infrastructure/workgroupRoomAgentVisibility#createWorkgroupRoomAgentVisibility',
      './application/workgroups/taskRoomCollaborators#createWorkgroupTaskRoomDynamicWorkflow',
    ])
    for (const file of [RC_VISIBILITY, RC_DYNAMIC_WORKFLOW])
      expect([
        file,
        specifiers(file, read(`modules/${file}`)).filter((s) => /task-execution/.test(s)),
      ]).toEqual([file, []])
    // The visibility check keeps the HEAD refusals: hidden first, then missing, both `acl-missing-refs`.
    const visibility = compact(read(`modules/${RC_VISIBILITY}`))
    expect(visibility).toContain(
      compact(`const addedAgents = await visibleAgentRows(transaction, authority, ids)
      assertNoMissingResourceRefs(`),
    )
    expect(visibility.split("'acl-missing-refs'").length - 1).toBe(1)
  })

  test('negative control: another transaction primitive is told apart', () => {
    const room = read(`modules/${ROOM_FILES[0]}`)
    expect(
      transactionCalls(
        room.replace(
          'withTaskExecutionSerializable(dependencies.db,',
          'withTaskExecutionWrite(dependencies.db,',
        ),
      ),
    ).toEqual(['withTaskExecutionWrite(dependencies.db,'])
    expect(
      transactionCalls(`${room}\nconst probe = () => databaseSessionFor(db).transaction(body)\n`),
    ).toHaveLength(2)
    expect(
      namedImports(
        'probe.ts',
        room.replace(
          'withTaskExecutionSerializable, type TaskExecutionTransaction',
          'withTaskExecutionWrite as withTaskExecutionSerializable, type TaskExecutionTransaction',
        ),
        './ownedTaskExecution',
      ),
    ).toEqual([
      'type TaskExecutionTransaction',
      'withTaskExecutionWrite as withTaskExecutionSerializable',
    ])
  })

  test('negative controls: a room symbol in resource-catalog, an extra export, a task-execution import', () => {
    expect(
      roomSymbolsIn(
        'probe.ts',
        "// mountWorkgroupTaskRoutes in a comment\nexport { mountWorkgroupTaskRoutes } from './x'\nconst s = 'WORKGROUP_TASK_OPERATION_REFS'\n",
      ),
    ).toEqual(['mountWorkgroupTaskRoutes'])
    expect(
      roomExportsOf(
        'composition.ts',
        `${read(`modules/${RC}composition.ts`)}\nexport { visibleAgentRows } from './infrastructure/workgroupRoomAgentVisibility'\n`,
      ),
    ).toHaveLength(3)
    expect(
      specifiers(
        RC_VISIBILITY,
        `${read(`modules/${RC_VISIBILITY}`)}\nimport type { X } from '@/modules/task-execution/application/ports/workgroupTaskRoom'\n`,
      ).filter((s) => /task-execution/.test(s)),
    ).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// ③ the retired required-SPI binding
// ---------------------------------------------------------------------------------------------------------------------

describe('RFC-678 ③ the required-SPI binding `workgroup-task-room-provider` is retired', () => {
  test('the gates carry no binding list; the old import is an ordinary off-DAG edge', () => {
    for (const file of [
      'packages/backend/tests/architecture/rfc294Gates.ts',
      'packages/backend/tests/architecture/rfc294-review-offered-edge-dag.test.ts',
    ]) {
      const text = readFileSync(resolve(REPO_ROOT, file), 'utf8')
      expect([file, text.includes("'workgroup-task-room-provider'")]).toEqual([file, false])
      expect([file, text.includes('EXACT_REQUIRED_SPI_BINDINGS')]).toEqual([file, false])
    }
    const corpus = createGateCorpus([
      sourceUnit(
        `${SRC}modules/${RC}infrastructure/workgroupTaskRoom.ts`,
        "import type { WorkgroupTaskRoomEventIdentity, WorkgroupTaskRoomTaskParticipantInTx } from '@/modules/task-execution/public/commands'\n",
      ),
    ])
    expect(offDagOfferedPairs(corpus)).toEqual([
      `${SRC}modules/${RC}infrastructure/workgroupTaskRoom.ts -> task-execution`,
    ])
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// ④ task-execution's public withdrew the room participant
// ---------------------------------------------------------------------------------------------------------------------

describe('RFC-678 ④ the room participant left task-execution’s public', () => {
  test('the six names are declared once, in the room’s ports; public keeps the clarify half collaboration implements', () => {
    for (const entry of TE_PUBLIC) {
      const path = `${TE}public/${entry}.ts`
      if (!existsSync(resolve(REPO_ROOT, SRC, 'modules', path))) continue
      expect([
        entry,
        offered(path, read(`modules/${path}`)).filter((n) => WITHDRAWN.includes(n)),
      ]).toEqual([entry, []])
    }
    const commands = offered(`${TE}public/commands.ts`, read(`modules/${TE}public/commands.ts`))
    for (const name of KEPT_PUBLIC) expect([name, commands.includes(name)]).toEqual([name, true])
    const ports = offered(
      `${TE}application/ports/workgroupTaskRoom.ts`,
      read(`modules/${ADDED[0]}`),
    )
    for (const name of [...WITHDRAWN, ...PORTS])
      expect([name, ports.includes(name)]).toEqual([name, true])
    const declaring = (name: string) =>
      [...walk('task-execution'), ...walk('resource-catalog'), ...walk('collaboration')].filter(
        (file) =>
          read(`modules/${file}`).includes(name) &&
          parse(file, read(`modules/${file}`)).statements.some(
            (statement) =>
              (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) &&
              statement.name.text === name,
          ),
      )
    for (const name of WITHDRAWN) expect([name, declaring(name)]).toEqual([name, [ADDED[0]!]])
    // Collaboration's room half takes only the kept type from the public.
    const clarify = read(
      'modules/collaboration/infrastructure/workgroupTaskRoomClarifyParticipant.ts',
    )
    expect(clarify).toContain(
      "import type { WorkgroupTaskRoomClarifyParticipantInTx } from '@/modules/task-execution/public/commands'",
    )
  })

  test('negative control: a withdrawn name re-exported from public is reported', () => {
    const path = `${TE}public/commands.ts`
    expect(
      offered(
        path,
        `${read(`modules/${path}`)}\nexport type { WorkgroupTaskRoomEventIdentity } from '../application/ports/workgroupTaskRoom'\n`,
      ).filter((n) => WITHDRAWN.includes(n)),
    ).toEqual(['WorkgroupTaskRoomEventIdentity'])
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// ⑤ the wiring
// ---------------------------------------------------------------------------------------------------------------------

/** The `composeWorkgroupTaskRoom({ … })` calls of a file: each call's properties, compacted (`key=value`). */
export function roomCompositions(path: string, text: string): string[][] {
  const calls: string[][] = []
  each(parse(path, text), (node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'composeWorkgroupTaskRoom' &&
      node.arguments[0] !== undefined &&
      ts.isObjectLiteralExpression(node.arguments[0])
    )
      calls.push(
        node.arguments[0].properties.map((property) =>
          ts.isPropertyAssignment(property)
            ? `${property.name.getText()}=${compact(property.initializer.getText())}`
            : compact(property.getText()),
        ),
      )
  })
  return calls
}

const BOOTSTRAP_ROOM = [
  'db=input.db',
  'taskParticipantFactory=taskExecutionProvider.workgroupTaskRoom',
  'activeUsers=createWorkgroupTaskRoomActiveUsers({userDirectory:identityAccess.userDirectory,})',
  'dynamicWorkflow=createWorkgroupTaskRoomDynamicWorkflow({validationContext,workflows:workflowCatalog.operations.create,})',
  'agentVisibility=createWorkgroupRoomAgentVisibility',
  'systemUserId=SYSTEM_USER_ID',
  'continuation=taskExecutionProvider.roomContinuation',
  'broadcast(taskId,event){input.taskRealtime.publish(taskId,{id:-1,...event})}',
  // RFC-713: the late dismissed-humans kick runs as the application's admitted work.
  'work=input.applicationWork',
  '...(input.processFactChanges===undefined?{}:{processFactChanges:input.processFactChanges})',
]

// Compile time: the resource-catalog implementations and the active-user adapter satisfy task-execution's ports.
const _visibility =
  createWorkgroupRoomAgentVisibility satisfies WorkgroupTaskRoomAgentVisibilityInTx
const _dynamic = createWorkgroupTaskRoomDynamicWorkflow satisfies (
  input: Parameters<typeof createWorkgroupTaskRoomDynamicWorkflow>[0],
) => WorkgroupTaskRoomDynamicWorkflowOperations
const _activeUsers = createWorkgroupTaskRoomActiveUsers satisfies (
  input: Parameters<typeof createWorkgroupTaskRoomActiveUsers>[0],
) => WorkgroupTaskRoomActiveUserDirectory
void [_visibility, _dynamic, _activeUsers]

/** The `routes.<name>(app)` mount calls in `bootstrap/httpRoutes.ts`, in source order (from the syntax tree, so comments do not count). */
const routeMountOrder = (source: string): string[] => {
  const file = ts.createSourceFile(
    'httpRoutes.ts',
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  )
  const names: string[] = []
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === 'routes' &&
      node.arguments.length === 1 &&
      ts.isIdentifier(node.arguments[0]!) &&
      node.arguments[0].text === 'app'
    ) {
      names.push(node.expression.name.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return names
}
/** The room's mount with its two neighbours, or what is wrong with it (missing, or mounted more than once). */
const roomMountSlot = (source: string): readonly string[] | string => {
  const order = routeMountOrder(source)
  const count = order.filter((name) => name === 'workgroupTasks').length
  if (count !== 1) return `workgroupTasks mounted ${count} times`
  const at = order.indexOf('workgroupTasks')
  return order.slice(at - 1, at + 2)
}
/** At HEAD the room mounts after the resource packages and before the task archive (and so before `tasks`). */
const HEAD_ROOM_MOUNT_SLOT = ['resourcePackages', 'workgroupTasks', 'taskArchive']

describe('RFC-678 ⑤ the wiring', () => {
  test('bootstrap composes the room once, with resource-catalog’s two parts and the task topic', () => {
    const http = read('bootstrap/daemonHttpComposition.ts')
    expect(roomCompositions('daemonHttpComposition.ts', http)).toEqual([BOOTSTRAP_ROOM])
    expect(compact(http)).toContain(
      compact("} from '@/modules/task-execution/composition/workgroupTaskRoom'"),
    )
    // The route dependency sits in task-execution's route composition, not resource-catalog's.
    const text = compact(http)
    const start = text.indexOf('consttaskExecutionRoutes:')
    const end = text.indexOf('constcodeHostFetch', start)
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    // RFC-722: the room's command routes take the task routes' command context factory.
    expect(text.slice(start, end)).toContain(
      'workgroupTasks:Object.freeze({module:workgroupTaskRoom,authorityFor,commandContexts:taskCommandContexts,}),',
    )
    expect(text.slice(0, start)).not.toContain('workgroupTasks:Object.freeze(')
    expect(text.slice(end)).not.toContain('workgroupTasks:Object.freeze(')
  })

  test('bootstrap/httpRoutes.ts mounts the room from task-execution in its slot; the MCP assembly takes the tools and the ref from task-execution', () => {
    const server = compact(read('bootstrap/httpRoutes.ts'))
    expect(server).toContain(
      'workgroupTasks:(app:Hono)=>mountWorkgroupTaskRoutes(app,input.taskExecution.workgroupTasks),',
    )
    const taskComposition = server.split("}from'@/modules/task-execution/composition'")[0]!
    expect(taskComposition.slice(taskComposition.lastIndexOf('import{'))).toContain(
      'mountWorkgroupTaskRoutes,',
    )
    const catalogComposition = server.split("}from'@/modules/resource-catalog/composition'")[0]!
    expect(catalogComposition.slice(catalogComposition.lastIndexOf('import{'))).not.toContain(
      'mountWorkgroupTaskRoutes',
    )
    // The slot HEAD mounts it in: once, right after the resource packages and before the task archive (comments do
    // not count — the mount order is read from the syntax tree).
    expect(roomMountSlot(read('bootstrap/httpRoutes.ts'))).toEqual(HEAD_ROOM_MOUNT_SLOT)
    const mcp = compact(read('bootstrap/mcpToolContributions.ts'))
    expect(mcp).toContain(
      "import{createTaskExecutionMcpTools,WORKGROUP_ROOM_MCP_TOOLS,WORKGROUP_TASK_OPERATION_REFS,}from'@/modules/task-execution/composition/mcp'",
    )
    expect(mcp).toContain('constrooms=WORKGROUP_ROOM_MCP_TOOLS')
    expect(mcp).toContain('pendingWorkgroups:WORKGROUP_TASK_OPERATION_REFS.workgroupPendingList,')
    // The tests compose the room the way bootstrap does.
    expect(
      compact(
        readFileSync(
          resolve(REPO_ROOT, 'packages/backend/tests/helpers/workgroupTaskRoom.ts'),
          'utf8',
        ),
      ),
    ).toContain('agentVisibility:createWorkgroupRoomAgentVisibility,')
  })

  test('negative controls: a missing or swapped part and a second composition are told apart', () => {
    const http = read('bootstrap/daemonHttpComposition.ts')
    const without = http.replace(/\n\s*agentVisibility: createWorkgroupRoomAgentVisibility,/, '')
    expect(roomCompositions('h.ts', without)).not.toEqual([BOOTSTRAP_ROOM])
    const swapped = http.replace(
      'agentVisibility: createWorkgroupRoomAgentVisibility,',
      'agentVisibility: () => ({ resolveAddedAgents: async () => new Map() }),',
    )
    expect(roomCompositions('h.ts', swapped)[0]).toContain(
      'agentVisibility=()=>({resolveAddedAgents:async()=>newMap()})',
    )
    expect(roomCompositions('h.ts', `${http}\ncomposeWorkgroupTaskRoom({ db })\n`)).toHaveLength(2)
    // The mount slot: commented out, moved after `tasks`, or mounted twice is each told apart.
    const server = read('bootstrap/httpRoutes.ts')
    const mount = '\n  routes.workgroupTasks(app)\n'
    expect(server.split(mount)).toHaveLength(2)
    expect(roomMountSlot(server.replace(mount, '\n  // routes.workgroupTasks(app)\n'))).toBe(
      'workgroupTasks mounted 0 times',
    )
    expect(
      roomMountSlot(
        server
          .replace(mount, '\n')
          .replace(
            '\n  routes.tasks(app)\n',
            '\n  routes.tasks(app)\n  routes.workgroupTasks(app)\n',
          ),
      ),
    ).toEqual(['tasks', 'workgroupTasks', 'taskCatalog'])
    expect(roomMountSlot(server.replace(mount, `${mount}  routes.workgroupTasks(app)\n`))).toBe(
      'workgroupTasks mounted 2 times',
    )
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// ⑥ operation refs and route metadata, as at HEAD
// ---------------------------------------------------------------------------------------------------------------------

/**
 * The eight refs at HEAD d661055b (resource-catalog's `inbound/http/operationRefs.ts`): key, id, method, path — with
 * RFC-719's ids (`collaboration.*` → `task-execution.*`, the rest of each name unchanged).
 */
const HEAD_REFS = [
  [
    'workgroupPendingList',
    'task-execution.list-pending-workgroups.v1',
    'GET',
    '/api/workgroup-tasks/pending',
  ],
  [
    'workgroupRoomGet',
    'task-execution.get-workgroup-room.v1',
    'GET',
    '/api/workgroup-tasks/:taskId/room',
  ],
  [
    'workgroupMessagePost',
    'task-execution.post-workgroup-message.v1',
    'POST',
    '/api/workgroup-tasks/:taskId/messages',
  ],
  [
    'workgroupStepConfirm',
    'task-execution.confirm-workgroup-step.v1',
    'POST',
    '/api/workgroup-tasks/:taskId/confirm',
  ],
  [
    'workgroupDynamicWorkflowConfirm',
    'task-execution.confirm-dynamic-workflow.v1',
    'POST',
    '/api/workgroup-tasks/:taskId/dw-confirm',
  ],
  [
    'workgroupDynamicWorkflowSave',
    'task-execution.save-dynamic-workflow.v1',
    'POST',
    '/api/workgroup-tasks/:taskId/dw-save-as-workflow',
  ],
  [
    'workgroupAssignmentDeliver',
    'task-execution.deliver-workgroup-assignment.v1',
    'POST',
    '/api/workgroup-tasks/:taskId/assignments/:id/deliver',
  ],
  [
    'workgroupAssignmentCancel',
    'task-execution.cancel-workgroup-assignment.v1',
    'POST',
    '/api/workgroup-tasks/:taskId/assignments/:id/cancel',
  ],
] as const

/**
 * The ten routes' metadata at HEAD d661055b (`allRouteMeta()` of the composed application, sorted by method and path),
 * with RFC-719's operation ids.
 */
const HEAD_ROUTES = [
  {
    method: 'GET',
    path: '/api/workgroup-tasks/:taskId/room',
    operation: {
      id: 'task-execution.get-workgroup-room.v1',
      method: 'GET',
      path: '/api/workgroup-tasks/:taskId/room',
    },
    permissions: ['tasks:read'],
    tokenAccess: 'allow',
    summary: 'Workgroup task room state',
  },
  {
    method: 'GET',
    path: '/api/workgroup-tasks/pending',
    operation: {
      id: 'task-execution.list-pending-workgroups.v1',
      method: 'GET',
      path: '/api/workgroup-tasks/pending',
    },
    permissions: ['tasks:read'],
    tokenAccess: 'allow',
    summary: 'List workgroup tasks awaiting input',
  },
  {
    method: 'GET',
    path: '/api/workgroup-tasks/pending-count',
    permissions: ['tasks:read'],
    tokenAccess: 'allow',
    summary: 'Count of workgroup tasks awaiting input',
  },
  {
    method: 'POST',
    path: '/api/workgroup-tasks/:taskId/assignments/:id/cancel',
    operation: {
      id: 'task-execution.cancel-workgroup-assignment.v1',
      method: 'POST',
      path: '/api/workgroup-tasks/:taskId/assignments/:id/cancel',
    },
    observe: {
      action: 'workgroup.cancel-assignment',
      subject: { kind: 'task', param: 'taskId' },
      mode: 'each',
    },
    permissions: ['tasks:execute'],
    tokenAccess: 'allow',
    summary: 'Cancel an assignment',
  },
  {
    method: 'POST',
    path: '/api/workgroup-tasks/:taskId/assignments/:id/deliver',
    operation: {
      id: 'task-execution.deliver-workgroup-assignment.v1',
      method: 'POST',
      path: '/api/workgroup-tasks/:taskId/assignments/:id/deliver',
    },
    observe: {
      action: 'workgroup.deliver',
      subject: { kind: 'task', param: 'taskId' },
      mode: 'each',
    },
    permissions: ['tasks:execute'],
    tokenAccess: 'allow',
    summary: 'Deliver an assignment',
  },
  {
    method: 'POST',
    path: '/api/workgroup-tasks/:taskId/confirm',
    operation: {
      id: 'task-execution.confirm-workgroup-step.v1',
      method: 'POST',
      path: '/api/workgroup-tasks/:taskId/confirm',
    },
    observe: {
      action: 'workgroup.confirm',
      subject: { kind: 'task', param: 'taskId' },
      mode: 'each',
    },
    executionGroup: 'task',
    permissions: ['tasks:execute'],
    tokenAccess: 'allow',
    summary: 'Confirm a workgroup task step',
  },
  {
    method: 'POST',
    path: '/api/workgroup-tasks/:taskId/dw-confirm',
    operation: {
      id: 'task-execution.confirm-dynamic-workflow.v1',
      method: 'POST',
      path: '/api/workgroup-tasks/:taskId/dw-confirm',
    },
    observe: {
      action: 'workgroup.plan-confirm',
      subject: { kind: 'task', param: 'taskId' },
      mode: 'each',
    },
    executionGroup: 'task',
    permissions: ['tasks:execute'],
    tokenAccess: 'allow',
    summary: 'Confirm a generated dynamic workflow',
  },
  {
    method: 'POST',
    path: '/api/workgroup-tasks/:taskId/dw-save-as-workflow',
    operation: {
      id: 'task-execution.save-dynamic-workflow.v1',
      method: 'POST',
      path: '/api/workgroup-tasks/:taskId/dw-save-as-workflow',
    },
    permissions: ['tasks:execute', 'workflows:create'],
    tokenAccess: 'allow',
    summary: 'Persist a dynamic workflow as a real workflow resource',
  },
  {
    method: 'POST',
    path: '/api/workgroup-tasks/:taskId/messages',
    operation: {
      id: 'task-execution.post-workgroup-message.v1',
      method: 'POST',
      path: '/api/workgroup-tasks/:taskId/messages',
    },
    observe: {
      action: 'workgroup.message',
      subject: { kind: 'task', param: 'taskId' },
      mode: 'each',
    },
    executionGroup: 'task',
    permissions: ['tasks:execute'],
    tokenAccess: 'allow',
    summary: 'Post a room message',
  },
  {
    method: 'PUT',
    path: '/api/workgroup-tasks/:taskId/config',
    observe: {
      action: 'workgroup.config',
      subject: { kind: 'task', param: 'taskId' },
      mode: 'each',
    },
    permissions: ['tasks:update'],
    tokenAccess: 'never',
    summary: 'Update workgroup task config (members / switches)',
  },
]

describe('RFC-678 ⑥ the eight operation refs and the ten routes, as at HEAD', () => {
  beforeEach(() => {
    useScopedRouteRegistry({ reset: true })
  })

  test('task-execution’s refs are HEAD’s; ids take task-execution’s prefix (RFC-719, was `collaboration.`)', () => {
    expect(
      Object.entries(WORKGROUP_TASK_OPERATION_REFS).map(([name, ref]) => [
        name,
        ref.id,
        ref.method,
        ref.path,
      ]),
    ).toEqual(HEAD_REFS.map((row) => [...row]))
  })

  test('mounting the binding declares HEAD’s route metadata', () => {
    const stub: unknown = new Proxy(function stubbed() {}, {
      get: (_target, property) => (property === 'then' ? undefined : stub),
      apply: () => stub,
    })
    mountWorkgroupTaskRoutes(new Hono(), stub as never)
    expect(
      allRouteMeta()
        .filter((meta) => meta.path.startsWith('/api/workgroup-tasks'))
        .map((meta) => JSON.parse(JSON.stringify(meta)) as { method: string; path: string })
        .sort((a, b) => `${a.method} ${a.path}`.localeCompare(`${b.method} ${b.path}`)),
    ).toEqual(HEAD_ROUTES)
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// ⑦ the MCP tools
// ---------------------------------------------------------------------------------------------------------------------

/**
 * HEAD d661055b's `tests/fixtures/rfc672-mcp-surface.json` rows for the room's tools: name, list hash, dispatch hash.
 * RFC-719 renamed the room's ids to task-execution's prefix; the dispatch rows record the operation id, so their
 * dispatch hashes are RFC-719's (list hashes unchanged).
 */
const HEAD_MCP_ROWS = [
  [
    'get_workgroup_room',
    '47f5cd94e6d253cdead81b22ae1f62079b6e5ab5795de8536c3e3bfa6df9dfd6',
    '304f5056ff6380515c3525b3d5d0af3e0ff59a51ffa2384c32845faf54b6b78e',
  ],
  [
    'post_workgroup_message',
    '8786ff74ae5b81ecfb177ee1276e446d8a9f0001d383dfacf436db3ee82ee04b',
    'c76e4f16275c78f826cb85bd4c8069b30529f896f1ecd69650821aafca0b2df9',
  ],
  [
    'confirm_workgroup_step',
    'cbeded5c4b0cfc7e78998e25769a928089c49e4efd2d022a12355371809c1bc7',
    '65fc4b07cdad758262bd48984226ca91babccd514e54ead49d7ff02cae193feb',
  ],
  [
    'confirm_workgroup_dynamic_workflow',
    'f7169f720782dc8c2714aa6f88fbe8b3d40e3da322124f9fe751efd531646142',
    '8085b23c4a5f379a5831fd0b1fb7421e9d3c575f370357d04c53d5791b2e7e20',
  ],
  [
    'save_workgroup_dynamic_workflow',
    '993f128ff84c5a4b34d8edd6e4fb4f25e3da792661cfa9369cb9af064839ef4a',
    'a302906b643eaa6cfa68c94abcb9d8d6655a602baaddf3a963582d263d3d6a48',
  ],
  [
    'deliver_workgroup_assignment',
    '7aa3313d834b4c892bf5564bdd054e4ebbdd71b000ac432e8910ae18ca449c3b',
    'b8a5cd275ab7ef706f9da88fd37e5f4061807f30374b5c3d981cbe3b8f454205',
  ],
  [
    'cancel_workgroup_assignment',
    'eadb1987f292b9d17881fd8e7438a84a4837cc07fafd1139ce7427f2a9f587be',
    '6bef33ff973f917dadb0fe99c01eb85cf7e7243e0926abff9a92477a5a01a74b',
  ],
] as const

describe('RFC-678 ⑦ the seven MCP tools', () => {
  test('the fixture rows changed owner only (the list and dispatch hashes rfc672 checks against the live surface are HEAD’s)', () => {
    const rows = mcpSurface.tools.filter((tool) =>
      HEAD_MCP_ROWS.some(([name]) => name === tool.name),
    )
    expect(rows.map((tool) => [tool.name, tool.owner, tool.list, tool.dispatch])).toEqual(
      HEAD_MCP_ROWS.map(([name, list, dispatch]) => [name, 'task-execution', list, dispatch]),
    )
    expect(mcpSurface.tools.filter((tool) => tool.owner === 'resource-catalog')).toEqual([])
  })

  test('task-execution contributes them, in HEAD’s `tools/list` slot, bound to its refs', () => {
    expect(Object.keys(WORKGROUP_ROOM_MCP_TOOLS)).toEqual(HEAD_MCP_ROWS.map(([name]) => name))
    const names = composeMcpToolSurface().tools.map((tool) => tool.name)
    expect(names).toEqual(mcpSurface.tools.map((tool) => tool.name))
    const at = names.indexOf('save_clarify_draft')
    expect(names.slice(at, at + 9)).toEqual([
      'save_clarify_draft',
      ...HEAD_MCP_ROWS.map(([name]) => name),
      'list_fusions',
    ])
    const ids = new Set<string>(HEAD_REFS.map(([, id]) => id))
    for (const tool of Object.values(WORKGROUP_ROOM_MCP_TOOLS))
      for (const ref of Object.values(
        (tool as { operations?: Record<string, { id: string }> }).operations ?? {},
      ))
        expect([tool.name, ids.has(ref.id)]).toEqual([tool.name, true])
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// ⑧ behaviour on both engines: the HEAD goldens
// ---------------------------------------------------------------------------------------------------------------------

interface GoldenRow {
  readonly label: string
  readonly result: unknown
  readonly events: unknown[]
  readonly identities: unknown[]
  readonly taskStatus: unknown[]
  readonly roomRows: string
  readonly engines: Record<string, { roomStatements: string | null; eventAt: number[] }>
}
const GOLDENS = goldens.scenarios as unknown as Record<string, GoldenRow[]>

/** The room as bootstrap composes it (participant factories from the test bindings). */
const composeLikeBootstrap =
  (agentVisibility: WorkgroupTaskRoomAgentVisibilityInTx): RoomComposer =>
  (dependencies) =>
    composeWorkgroupTaskRoom({
      work: openApplicationWork(),
      ...dependencies,
      dynamicWorkflow: dependencies.dynamicWorkflow as never,
      broadcast: dependencies.broadcast as never,
      agentVisibility,
      taskParticipantFactory: composeWorkgroupTaskRoomTaskParticipantFactory({
        memberTaskIds: taskMembershipSubquery,
        seedMembers: TEST_MEMBER_ADMISSION.seedMembers,
        collaboration: composeWorkgroupTaskRoomClarifyParticipantFactory(taskExecutionParticipants),
      }),
    }) as never

/** A record in the fixture's shape (its engine-specific part under `engine`). */
function asGolden(record: RoomGoldenRecord): unknown {
  const events = record.events as Array<{ at: number }>
  return {
    label: record.label,
    result: record.result,
    events: events.map(({ at: _at, ...rest }) => rest),
    identities: record.identities,
    taskStatus: record.taskStatus,
    roomRows: record.roomRows,
    engine: { roomStatements: record.roomStatements, eventAt: events.map((event) => event.at) },
  }
}
/**
 * RFC-722: the one difference from HEAD's fixture — a room event's correlation ref is the command context's correlation
 * id (HEAD: the call's event group id) and its causation ref the command's operation id (HEAD: null, not recorded). The
 * operation ref, the event group id and its ordinal stay HEAD's.
 */
const fromFixture = (row: GoldenRow, engine: string): unknown => {
  const { engines, identities, ...rest } = row
  return {
    ...rest,
    identities: identities.map((identity) => {
      const recorded = identity as Readonly<Record<string, unknown>>
      if (recorded.correlationRef !== recorded.eventGroupId)
        throw new Error(`HEAD fixture: correlation ref is not the event group id (${row.label})`)
      return {
        ...recorded,
        correlationRef: ROOM_GOLDEN_COMMAND_CONTEXT.operation.correlationId,
        causationRef: ROOM_GOLDEN_COMMAND_CONTEXT.operation.operationId,
      }
    }),
    engine: engines[engine],
  }
}

describeEachProvider('RFC-678 ⑧ the moved room against the HEAD goldens', (harness) => {
  test('the fixture covers every scenario (83 calls, both engines)', () => {
    expect(Object.keys(GOLDENS)).toEqual(ROOM_GOLDEN_SCENARIOS.map((scenario) => scenario.name))
    expect(Object.values(GOLDENS).flat()).toHaveLength(83)
  })
  for (const scenario of ROOM_GOLDEN_SCENARIOS)
    test(
      scenario.name,
      async () => {
        const engine = String(harness.capabilities.provider)
        const records = await recordRoomGolden(
          harness,
          composeLikeBootstrap(createWorkgroupRoomAgentVisibility),
          scenario,
        )
        expect(records.map((record) => asGolden(record))).toEqual(
          GOLDENS[scenario.name]!.map((row) => fromFixture(row, engine)),
        )
      },
      60_000,
    )

  test('negative control: a room whose agent check lets a hidden agent through is told apart', async () => {
    const engine = String(harness.capabilities.provider)
    const scenario = ROOM_GOLDEN_SCENARIOS.find((candidate) => candidate.name === 'updateConfig')!
    const permissive: WorkgroupTaskRoomAgentVisibilityInTx = (tx) => {
      const real = createWorkgroupRoomAgentVisibility(tx)
      return {
        async resolveAddedAgents(authority, ids) {
          const all = await real.resolveAddedAgents(
            { ...authority, permissions: new Set(['resource-acl:bypass']) } as never,
            ids,
          )
          return all
        },
      }
    }
    const records = await recordRoomGolden(harness, composeLikeBootstrap(permissive), scenario)
    const observed = records.map((record) => asGolden(record))
    const expected = GOLDENS.updateConfig!.map((row) => fromFixture(row, engine))
    const differing = observed
      .map((row, index) => (JSON.stringify(row) === JSON.stringify(expected[index]) ? null : index))
      .filter((index) => index !== null)
    expect(differing.length).toBeGreaterThan(0)
    expect(
      (observed[3] as { result: { code?: string } }).result.code,
      'hidden + missing → only the missing one is refused',
    ).toBe('acl-missing-refs')
    expect(JSON.stringify(observed[3])).not.toContain('ag-hidden')
  }, 60_000)
})
