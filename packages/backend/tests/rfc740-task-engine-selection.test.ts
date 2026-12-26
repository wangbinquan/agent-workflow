// RFC-740 F4 (design/RFC-740-closed-set-exhaustiveness-and-editor-fixes, design §3, §8.3, AC-8) — which engine drives a
// task is one rule, asked by creation (the stored `task_definitions.engine_kind`) and by every drive. It used to be two
// hand-written rules, whose last branches differed: a new mode or dispatch would silently have landed on two engines.
// The table below is spelled out by hand: it is what both rules answered before they became one.
import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import ts from 'typescript'
import {
  decodeTaskWorkgroupConfig,
  decodeTaskWorkgroupLaunchConfig,
  DW_PHASES,
  WORKGROUP_MODES,
  type DynamicWorkflowPhase,
  type WorkgroupMode,
} from '@agent-workflow/shared'
import {
  splitTaskCreation,
  type TaskCreationInput,
} from '@/modules/task-execution/domain/taskCreation'
import {
  resolveTaskEngineSelection,
  type ResolvedTaskEngine,
} from '@/modules/task-execution/domain/taskEngineSelection'
import type { TaskSubject } from '@/modules/task-execution/domain/taskSubject'

const SUBJECTS = {
  workflow: { kind: 'workflow', sourceId: 'workflow' },
  agent: { kind: 'agent', sourceId: 'agent', sourceName: 'Agent' },
  workgroup: { kind: 'workgroup', sourceId: 'group' },
  'digital-employee': { kind: 'digital-employee', sourceId: null },
  'code-round': { kind: 'code-round', sourceId: 'round' },
} as const satisfies { readonly [K in TaskSubject['kind']]: Extract<TaskSubject, { kind: K }> }

type ModeCell = WorkgroupMode | 'missing' | 'unreadable'
type PhaseCell = DynamicWorkflowPhase | 'none'

/** The stored launch configuration of each mode cell; two spellings of an unreadable mode, two of a missing one. */
const STORED = {
  leader_worker: ['{"mode":"leader_worker"}'],
  free_collab: ['{"mode":"free_collab"}'],
  dynamic_workflow: ['{"mode":"dynamic_workflow"}'],
  missing: [null, '{}'],
  unreadable: ['{"mode":7}', '{"mode":"later-mode"}'],
} as const satisfies Readonly<Record<ModeCell, readonly (string | null)[]>>

const DAG = { engine: 'dag', wgDispatch: null } as const
const TURNS = { engine: 'workgroup-turns', wgDispatch: 'turn-engine' } as const
const GENERATE = { engine: 'dw-generate', wgDispatch: 'dw-generate' } as const
const EXECUTE = { engine: 'dag', wgDispatch: 'dw-execute' } as const

type Row = Readonly<Record<PhaseCell, ResolvedTaskEngine>>
type Table = Readonly<Record<ModeCell, Row>>

const row = (
  none: ResolvedTaskEngine,
  generating: ResolvedTaskEngine,
  awaiting_confirm: ResolvedTaskEngine,
  executing: ResolvedTaskEngine,
  rejected: ResolvedTaskEngine,
): Row => ({ none, generating, awaiting_confirm, executing, rejected })

const NOT_A_WORKGROUP: Table = {
  leader_worker: row(DAG, DAG, DAG, DAG, DAG),
  free_collab: row(DAG, DAG, DAG, DAG, DAG),
  dynamic_workflow: row(DAG, DAG, DAG, DAG, DAG),
  missing: row(DAG, DAG, DAG, DAG, DAG),
  unreadable: row(DAG, DAG, DAG, DAG, DAG),
}

const EXPECTED: Readonly<Record<TaskSubject['kind'], Table>> = {
  workflow: NOT_A_WORKGROUP,
  agent: NOT_A_WORKGROUP,
  'digital-employee': NOT_A_WORKGROUP,
  'code-round': NOT_A_WORKGROUP,
  // Columns:              none      generating awaiting  executing rejected
  workgroup: {
    leader_worker: row(TURNS, TURNS, TURNS, TURNS, TURNS),
    free_collab: row(TURNS, TURNS, TURNS, TURNS, TURNS),
    dynamic_workflow: row(GENERATE, GENERATE, GENERATE, EXECUTE, GENERATE),
    missing: row(TURNS, TURNS, TURNS, TURNS, TURNS),
    unreadable: row(TURNS, TURNS, TURNS, TURNS, TURNS),
  },
}

const PHASES: readonly PhaseCell[] = ['none', ...DW_PHASES]
const MODES: readonly ModeCell[] = [...WORKGROUP_MODES, 'missing', 'unreadable']
const SUBJECT_KINDS = Object.keys(SUBJECTS) as TaskSubject['kind'][]

function creationInput(
  subject: TaskSubject,
  workgroupConfigJson: string | null,
): TaskCreationInput {
  return {
    subject,
    core: {
      id: 'task',
      name: 'task',
      status: 'pending',
      startedAt: 10,
      ownerUserId: null,
      catalogVisibility: 'internal',
      branchStartedAt: 10,
    },
    definition: {
      definitionOrigin: subject.kind === 'workflow' ? 'authored' : 'platform',
      workflowSnapshot: '{"$schema_version":7,"inputs":[],"nodes":[],"edges":[]}',
      workflowVersion: 1,
      inputs: '{}',
      workgroupConfigJson,
    },
    launch: { kind: 'root', launchOrigin: 'api' },
    launchContext: {},
    workspace: {
      repoPath: '',
      worktreePath: '',
      baseBranch: '',
      branch: 'agent-workflow/task',
      baseCommit: null,
      spaceKind: 'scratch',
    },
    repos: [],
    nodePaths: [],
  }
}

const definitionAtCreation = (subject: TaskSubject, stored: string | null) =>
  splitTaskCreation(creationInput(subject, stored)).definition

/** The first drive: the launch side comes from the definition's column, the phase is not executing yet. */
const firstDrive = (
  subject: TaskSubject,
  launchColumn: string | null,
  phase: DynamicWorkflowPhase | null,
) =>
  resolveTaskEngineSelection(
    { subject, workgroupConfig: { launch: decodeTaskWorkgroupLaunchConfig(launchColumn) } },
    phase,
  )

describe('RFC-740 F4 engine selection: every cell is today’s answer', () => {
  for (const kind of SUBJECT_KINDS)
    for (const mode of MODES)
      test(`${kind} × ${mode} × every phase`, () => {
        for (const stored of STORED[mode])
          for (const phase of PHASES)
            expect([
              stored,
              phase,
              resolveTaskEngineSelection(
                { subject: SUBJECTS[kind], workgroupConfig: decodeTaskWorkgroupConfig(stored) },
                phase === 'none' ? null : phase,
              ),
            ]).toEqual([stored, phase, EXPECTED[kind][mode][phase]])
      })

  test('a task read without any workgroup configuration answers like a missing mode', () => {
    for (const kind of SUBJECT_KINDS)
      expect([
        kind,
        resolveTaskEngineSelection({ subject: SUBJECTS[kind], workgroupConfig: null }, null),
      ]).toEqual([kind, EXPECTED[kind].missing.none])
  })
})

describe('RFC-740 F4 creation asks the same rule', () => {
  for (const kind of SUBJECT_KINDS)
    test(`${kind}: the stored engine is the literal one and the one the first drive selects`, () => {
      for (const mode of MODES)
        for (const stored of STORED[mode]) {
          const definition = definitionAtCreation(SUBJECTS[kind], stored)
          expect([mode, stored, definition.engineKind]).toEqual([
            mode,
            stored,
            EXPECTED[kind][mode].none.engine,
          ])
          // The launch column holds what was given: selecting from its text changes no stored value.
          expect(definition.workgroupConfigJson).toBe(stored)
          for (const phase of [null, 'generating'] as const)
            expect([
              mode,
              stored,
              phase,
              firstDrive(SUBJECTS[kind], definition.workgroupConfigJson, phase).engine,
            ]).toEqual([mode, stored, phase, definition.engineKind])
        }
    })

  const unread: ReadonlyArray<readonly [string, string | null, string | null]> = [
    ['no configuration', null, null],
    ['mode: 7', '{"mode":7,"goal":"g"}', '{"goal":"g","mode":7}'],
    ['mode: later-mode', '{"mode":"later-mode","maxRounds":3}', '{"mode":"later-mode"}'],
  ]
  for (const [name, given, column] of unread)
    test(`workgroup task with ${name} is turn-based at creation and at the first drive`, () => {
      const definition = definitionAtCreation(SUBJECTS.workgroup, given)
      expect(definition.engineKind).toBe('workgroup-turns')
      expect(definition.workgroupConfigJson).toBe(column)
      expect(firstDrive(SUBJECTS.workgroup, definition.workgroupConfigJson, null)).toEqual(TURNS)
    })

  test('one dynamic-workflow configuration: dw-generate at creation, dag once it executes', () => {
    const definition = definitionAtCreation(
      SUBJECTS.workgroup,
      '{"goal":"g","mode":"dynamic_workflow","workgroupId":"group"}',
    )
    expect(definition.engineKind).toBe('dw-generate')
    expect(firstDrive(SUBJECTS.workgroup, definition.workgroupConfigJson, 'executing')).toEqual(
      EXECUTE,
    )
  })
})

// ── the rule is written once ─────────────────────────────────────────────────────────────────────────────────────────

const TASK_EXECUTION = resolve(import.meta.dir, '..', 'src', 'modules', 'task-execution')
/** The released upgrade path derives the engine of old rows by its own frozen contract (design §0.2). */
const FROZEN = 'infrastructure/migration/'

/**
 * Does this file choose an engine: ask for a workgroup's dispatch, or name a workgroup engine as the outcome of a
 * condition, a table or a return? Comparing with a kind, passing one on and the registry's own keys choose nothing.
 */
function choosesEngine(text: string): boolean {
  // Parse only the few files that name one of them.
  if (!/deriveWorkgroupDispatch|workgroup-turns|dw-generate/.test(text)) return false
  const source = ts.createSourceFile('unit.ts', text, ts.ScriptTarget.Latest, true)
  let found = false
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'deriveWorkgroupDispatch'
    )
      found = true
    if (
      ts.isStringLiteral(node) &&
      (node.text === 'workgroup-turns' || node.text === 'dw-generate')
    ) {
      let value: ts.Expression = node
      while (
        ts.isAsExpression(value.parent) ||
        ts.isSatisfiesExpression(value.parent) ||
        ts.isParenthesizedExpression(value.parent)
      )
        value = value.parent
      const parent = value.parent
      if (
        (ts.isConditionalExpression(parent) && parent.condition !== value) ||
        (ts.isPropertyAssignment(parent) && parent.initializer === value) ||
        (ts.isArrowFunction(parent) && parent.body === value) ||
        ts.isReturnStatement(parent)
      )
        found = true
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

describe('RFC-740 F4 the rule is written once', () => {
  test('one file of task execution chooses an engine; creation and the drive both ask it', () => {
    const files = readdirSync(TASK_EXECUTION, { recursive: true, encoding: 'utf8' })
      .map((path) => path.replaceAll('\\', '/'))
      .filter((path) => path.endsWith('.ts') && !path.startsWith(FROZEN))
      .sort()
    expect(files.length).toBeGreaterThanOrEqual(300)
    const text = (path: string) => readFileSync(resolve(TASK_EXECUTION, path), 'utf8')
    expect(files.filter((path) => choosesEngine(text(path)))).toEqual([
      'domain/taskEngineSelection.ts',
    ])
    expect(files.filter((path) => /\bresolveTaskEngineSelection\(/.test(text(path)))).toEqual([
      'domain/taskCreation.ts',
      'domain/taskEngineSelection.ts',
      'engine/task/runTask.ts',
    ])
  })

  test('negative control: both former rules, a table and a return are seen', () => {
    for (const second of [
      // Creation's former rule.
      "const k = s !== 'workgroup' ? 'dag' : c?.mode === 'dynamic_workflow' ? 'dw-generate' : 'workgroup-turns'",
      // The former rule of the drive.
      "const k: Kind = d === 'dw-generate' ? 'dw-generate' : d === 'turn-engine' ? 'workgroup-turns' : 'dag'",
      'const d = deriveWorkgroupDispatch(mode, phase)',
      "const ENGINE = { 'turn-engine': 'workgroup-turns' as const }",
      "function pick() { return 'workgroup-turns' }",
      "const pick = () => ('dw-generate')",
    ])
      expect([second, choosesEngine(second)]).toEqual([second, true])
    for (const harmless of [
      "import { deriveWorkgroupDispatch } from 'x'",
      "const turns = engine === 'workgroup-turns' ? 1 : 2",
      "const bodies = { 'workgroup-turns': () => drive(), 'dw-generate': () => generate() }",
      "requireEngine('workgroup-turns')",
      "class E { readonly kind = 'dw-generate' as const }",
      "const KINDS = ['dag', 'workgroup-turns', 'dw-generate'] as const",
      "type Kind = 'workgroup-turns' | 'dw-generate'",
    ])
      expect([harmless, choosesEngine(harmless)]).toEqual([harmless, false])
  })
})
