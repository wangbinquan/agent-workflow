// RFC-395 II-a A2: definition mutations and workgroup config reads stay behind their ports.
import { expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import ts from 'typescript'
import { mayName, repositoryText, repoTsFiles, sourceUnit } from './census'

// Slowest case took 3.66 s on CI run 40433510287 including hooks (1.92 s before RFC-395 II-b); allow 20 s per test.
const TEST_TIMEOUT_MS = 20_000

const root = resolve(import.meta.dir, '../../src')
const writer = 'modules/task-execution/infrastructure/taskDefinitionWriteParticipant.ts'
const creator = 'modules/task-execution/infrastructure/taskCreationParticipant.ts'
const reader = 'modules/task-execution/infrastructure/taskWorkgroupConfig.ts'
const sharedReader = 'shared/schemas/workgroupRuntime.ts'
const frozen = new Set([
  'workflowSnapshot',
  'workflowVersion',
  'workgroupConfigJson',
  'refClosureJson',
  'workflowId',
  'workgroupId',
  'sourceAgentId',
  'sourceAgentName',
  'codeRoundId',
  'inputs',
  'maxDurationMs',
  'maxTotalTokens',
  'schemaVersion',
])
const physical =
  /\b(?:workflow_snapshot|workflow_version|workgroup_config_json|ref_closure_json|workflow_id|workgroup_id|source_agent_id|source_agent_name|code_round_id|inputs|max_duration_ms|max_total_tokens|schema_version)\b/i

/**
 * Every finding below needs one of these in the file, so a file without them is not walked (about one file in twenty has them;
 * walking them all passed the 20 s limit on a slow macOS night). A write needs `update` and `tasks`, in any case because SQL
 * text is matched in any case. It does NOT need a frozen column: `db.update(tasks).set({ ...input })` is reported without one.
 */
function mayBreakDefinitionBoundary(text: string): boolean {
  return (
    mayName(text, /workgroupConfigJson|workgroup_config_json/) ||
    (mayName(text, /tasks/i) && mayName(text, /update/i))
  )
}

export function definitionBoundaryViolations(path: string, text: string): readonly string[] {
  if (
    path === writer ||
    path === creator ||
    path === 'modules/task-execution/domain/taskCreation.ts' ||
    path.endsWith('/persistence/schema.ts')
  )
    return []
  if (!mayBreakDefinitionBoundary(text)) return []
  const file = sourceUnit(path, text).source
  const violations: string[] = []
  const values = new Map<string, ts.Expression>()
  const taskAliases = new Set(['tasks'])
  const collect = (node: ts.Node): void => {
    if (ts.isImportSpecifier(node) && (node.propertyName ?? node.name).text === 'tasks')
      taskAliases.add(node.name.text)
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer)
      values.set(node.name.text, node.initializer)
    if (
      ts.isBindingElement(node) &&
      ts.isIdentifier(node.name) &&
      (node.propertyName?.getText(file) ?? node.name.text) === 'tasks'
    )
      taskAliases.add(node.name.text)
    ts.forEachChild(node, collect)
  }
  collect(file)
  function unwrap(expression: ts.Expression): ts.Expression {
    return ts.isParenthesizedExpression(expression) ||
      ts.isAsExpression(expression) ||
      ts.isSatisfiesExpression(expression)
      ? unwrap(expression.expression)
      : expression
  }
  function taskTable(expression: ts.Expression, seen = new Set<string>()): boolean {
    const node = unwrap(expression)
    if (ts.isPropertyAccessExpression(node)) return node.name.text === 'tasks'
    if (ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression))
      return node.argumentExpression.text === 'tasks'
    if (!ts.isIdentifier(node) || seen.has(node.text)) return false
    if (taskAliases.has(node.text)) return true
    seen.add(node.text)
    const value = values.get(node.text)
    return value !== undefined && taskTable(value, seen)
  }
  function updatesTask(expression: ts.Expression, seen = new Set<string>()): boolean {
    const node = unwrap(expression)
    if (ts.isIdentifier(node) && !seen.has(node.text)) {
      seen.add(node.text)
      const value = values.get(node.text)
      return value !== undefined && updatesTask(value, seen)
    }
    if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return false
    if (node.expression.name.text === 'update')
      return node.arguments[0] !== undefined && taskTable(node.arguments[0])
    return updatesTask(node.expression.expression, seen)
  }
  function configReadAdapter(node: ts.Node): boolean {
    if (path === reader || path === 'modules/task-execution/infrastructure/taskRepositorySql.ts')
      return true
    if (path !== sharedReader) return false
    // Only this shared epoch-1 row adapter may read the physical key. Other shared helpers
    // stay in the corpus, including helpers handed a whole tasks row by a backend query.
    let parent: ts.Node | undefined = node
    while (parent && !ts.isFunctionDeclaration(parent)) parent = parent.parent
    return (
      parent !== undefined &&
      ts.isFunctionDeclaration(parent) &&
      parent.name?.text === 'taskWorkgroupConfigFromRow'
    )
  }
  function propertyName(node: ts.PropertyName): string {
    if (ts.isComputedPropertyName(node)) return propertyName(node.expression as ts.PropertyName)
    return ts.isIdentifier(node) || ts.isStringLiteral(node) ? node.text : node.getText(file)
  }
  function fields(expression: ts.Expression, seen = new Set<string>(), spread = false): string[] {
    if (ts.isIdentifier(expression)) {
      if (seen.has(expression.text)) return spread ? ['unknown-spread'] : []
      seen.add(expression.text)
      const value = values.get(expression.text)
      return value === undefined ? (spread ? ['unknown-spread'] : []) : fields(value, seen, spread)
    }
    if (
      ts.isParenthesizedExpression(expression) ||
      ts.isAsExpression(expression) ||
      ts.isSatisfiesExpression(expression)
    )
      return fields(expression.expression, seen, spread)
    if (ts.isConditionalExpression(expression))
      return [
        ...fields(expression.whenTrue, new Set(seen), spread),
        ...fields(expression.whenFalse, new Set(seen), spread),
      ]
    if (
      ts.isBinaryExpression(expression) &&
      expression.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
    )
      return fields(expression.right, new Set(seen), spread)
    if (
      ts.isBinaryExpression(expression) &&
      [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(
        expression.operatorToken.kind,
      )
    )
      return [
        ...fields(expression.left, new Set(seen), spread),
        ...fields(expression.right, new Set(seen), spread),
      ]
    if (!ts.isObjectLiteralExpression(expression)) return spread ? ['unknown-spread'] : []
    return expression.properties.flatMap((property) =>
      ts.isSpreadAssignment(property)
        ? fields(property.expression, new Set(seen), true)
        : [propertyName(property.name)],
    )
  }
  function visit(node: ts.Node): void {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'set'
    ) {
      if (updatesTask(node.expression.expression)) {
        for (const argument of node.arguments)
          for (const key of fields(argument)) {
            if (frozen.has(key) || key === 'unknown-spread') violations.push(`write:${key}`)
          }
      }
    }
    if (!configReadAdapter(node)) {
      if (ts.isPropertyAccessExpression(node) && node.name.text === 'workgroupConfigJson')
        violations.push('read:workgroupConfigJson')
      if (
        ts.isElementAccessExpression(node) &&
        ts.isStringLiteral(node.argumentExpression) &&
        node.argumentExpression.text === 'workgroupConfigJson'
      )
        violations.push('read:workgroupConfigJson')
      if (
        ts.isBindingElement(node) &&
        propertyName(node.propertyName ?? (node.name as ts.PropertyName)) === 'workgroupConfigJson'
      )
        violations.push('read:workgroupConfigJson')
    }
    if (ts.isTaggedTemplateExpression(node) && /^sql(?:\.|$)/.test(node.tag.getText(file))) {
      const raw = node.template.getText(file)
      if (/\bUPDATE\s+["\w.]*tasks["\s]/i.test(raw) && physical.test(raw))
        violations.push('write:sql-definition')
      if (!configReadAdapter(node) && /\bworkgroup_config_json\b/.test(raw))
        violations.push('read:sql-config')
    }
    if (ts.isCallExpression(node) && node.expression.getText(file) === 'sql.raw') {
      const raw = node.arguments[0]?.getText(file) ?? ''
      if (/\bUPDATE\s+["\w.]*tasks["\s]/i.test(raw) && physical.test(raw))
        violations.push('write:sql-definition')
      if (!configReadAdapter(node) && /\bworkgroup_config_json\b/.test(raw))
        violations.push('read:sql-config')
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return violations
}

function sources(directory: string): string[] {
  return repoTsFiles(directory).filter((path) => path.endsWith('.ts'))
}

test(
  'all backend and shared sources keep definition writes and configuration reads inside the adapters',
  () => {
    const sharedRoot = resolve(root, '../../shared/src')
    const backend = sources(root)
    const shared = sources(sharedRoot)
    expect(backend.length).toBeGreaterThan(1000)
    expect(shared.length).toBeGreaterThan(100)
    const files = [...backend, ...shared]
    expect(files.length).toBeGreaterThan(1000)
    const sharedFiles = new Set(shared)
    const pathOf = (file: string) =>
      sharedFiles.has(file)
        ? `shared/${relative(sharedRoot, file).replaceAll('\\', '/')}`
        : relative(root, file).replaceAll('\\', '/')
    const judged = new Set<string>()
    const findings = (file: string, judgedAs = pathOf(file)) => {
      judged.add(file)
      return definitionBoundaryViolations(judgedAs, repositoryText(file)).map(
        (finding) => `${pathOf(file)}: ${finding}`,
      )
    }
    expect(files.flatMap((file) => findings(file))).toEqual([])
    expect(judged.size).toBe(backend.length + shared.length)
    // The adapters, judged the same way under another path, are reported: they do write and read. A pass that reads nothing, or
    // leaves too much out, would find nothing here either.
    const adapters = new Set([writer, reader, sharedReader])
    const elsewhere = files
      .filter((file) => adapters.has(pathOf(file)))
      .flatMap((file) => findings(file, 'elsewhere.ts'))
    expect(elsewhere).toContain(`${writer}: write:unknown-spread`)
    expect(elsewhere).toContain(`${reader}: read:workgroupConfigJson`)
    expect(elsewhere).toContain(`${sharedReader}: read:workgroupConfigJson`)
  },
  TEST_TIMEOUT_MS,
)

test(
  'negative fixture catches inline, aliased, spread, computed and raw SQL writes plus config reads',
  () => {
    expect(
      definitionBoundaryViolations(
        'modules/example/infrastructure/store.ts',
        `
    const snapshot = { workflowSnapshot: 'next' };
    const patch = { ...snapshot, ['workflowVersion']: 2 };
    db.update(tasks).set(patch);
    const config = row.workgroupConfigJson;
    const config2 = row['workgroupConfigJson'];
    const { workgroupConfigJson: config3 } = row;
  `,
      ),
    ).toEqual([
      'write:workflowSnapshot',
      'write:workflowVersion',
      'read:workgroupConfigJson',
      'read:workgroupConfigJson',
      'read:workgroupConfigJson',
    ])
    expect(
      definitionBoundaryViolations(
        'store.ts',
        'db.execute(sql`UPDATE tasks SET workflow_snapshot = value`)',
      ),
    ).toEqual(['write:sql-definition'])
    expect(
      definitionBoundaryViolations(
        'store.ts',
        'db.execute(sql`SELECT workgroup_config_json FROM tasks`)',
      ),
    ).toEqual(['read:sql-config'])
    expect(
      definitionBoundaryViolations(
        'store.ts',
        'db.update(tasks).set({ workgroupConfigJson: next })',
      ),
    ).toEqual(['write:workgroupConfigJson'])
    expect(
      definitionBoundaryViolations('store.ts', 'db.update(tasks).set({ name: next })'),
    ).toEqual([])
  },
  TEST_TIMEOUT_MS,
)

test(
  'negative fixtures catch opaque lifecycle spreads and all task-table receiver forms',
  () => {
    for (const patch of [
      '{ ...(input.extra ?? {}) }',
      '{ ...input.extra }',
      '{ ...(ok ? input.extra : {}) }',
    ])
      expect(definitionBoundaryViolations('store.ts', `db.update(tasks).set(${patch})`)).toContain(
        'write:unknown-spread',
      )
    for (const [setup, receiver] of [
      ['', 'tablesOf(tx).tasks'],
      ['const table = tablesOf(tx).tasks;', 'table'],
      ['const { tasks: taskTable } = tablesOf(tx);', 'taskTable'],
      ['const table = tasks; const alias = table;', 'alias'],
      ["import { tasks as taskRows } from './schema';", 'taskRows'],
      ['', "tablesOf(tx)['tasks']"],
    ])
      expect(
        definitionBoundaryViolations(
          'store.ts',
          `${setup} db.update(${receiver}).set({ workflowSnapshot: next })`,
        ),
      ).toEqual(['write:workflowSnapshot'])
    expect(
      definitionBoundaryViolations(
        'store.ts',
        'const query = db.update(tablesOf(tx).tasks); query.set({ workflowSnapshot: next })',
      ),
    ).toEqual(['write:workflowSnapshot'])
    expect(
      definitionBoundaryViolations(
        'store.ts',
        'db.update(tasks).set({ ...(ok ? { workflowVersion: 2 } : {}) })',
      ),
    ).toEqual(['write:workflowVersion'])
    expect(
      definitionBoundaryViolations(
        'store.ts',
        'db.update(tasks).set({ ...(ok ? { name: next } : {}) })',
      ),
    ).toEqual([])
  },
  TEST_TIMEOUT_MS,
)

test(
  'negative fixtures: a file is left unparsed only when it can hold no finding, whatever the spelling',
  () => {
    // No frozen column anywhere in the file, and a finding all the same: the columns must stay out of the question.
    expect(definitionBoundaryViolations('store.ts', 'db.update(tasks).set({ ...input })')).toEqual([
      'write:unknown-spread',
    ])
    for (const [text, finding] of [
      ['db.update(t\\u0061sks).set({ workflowSnapshot: next })', 'write:workflowSnapshot'],
      ['db.upd\\u0061te(tasks).set({ workflowSnapshot: next })', 'write:workflowSnapshot'],
      ["db.update(tables['t\\x61sks']).set({ workflowSnapshot: next })", 'write:workflowSnapshot'],
      ['const config = row.workgroupConfig\\u004ason', 'read:workgroupConfigJson'],
      ["const config = row['workgroup\\x43onfigJson']", 'read:workgroupConfigJson'],
      ["const config = row['workgroup\\\nConfigJson']", 'read:workgroupConfigJson'],
      ['db.execute(sql`Update Tasks Set workflow_snapshot = value`)', 'write:sql-definition'],
    ] as const)
      expect([text, definitionBoundaryViolations('store.ts', text)]).toEqual([text, [finding]])
    expect(
      subordinateUpdateViolations('unknown.ts', 'tx.update(t.task\\u0057orkspaces).set(patch)'),
    ).toEqual(['taskWorkspaces'])
    expect(
      subordinateUpdateViolations('unknown.ts', 'tx.\\u0075pdate(taskDefinitions).set(patch)'),
    ).toEqual(['taskDefinitions'])
  },
  TEST_TIMEOUT_MS,
)

test(
  'negative fixtures cover raw SQL calls and whole-row reads hidden in shared helpers',
  () => {
    expect(
      definitionBoundaryViolations(
        'store.ts',
        "sql.raw('SELECT workgroup_config_json FROM tasks')",
      ),
    ).toEqual(['read:sql-config'])
    const query = 'const [row] = await db.select().from(tasks); return sharedHelper(row)'
    const helper =
      'export function sharedHelper(row) { return JSON.parse(row.workgroupConfigJson) }'
    expect([
      ...definitionBoundaryViolations('store.ts', query),
      ...definitionBoundaryViolations('shared/hiddenConfig.ts', helper),
    ]).toEqual(['read:workgroupConfigJson'])
    // Even a new helper in the canonical shared file cannot borrow the row adapter exception.
    expect(definitionBoundaryViolations(sharedReader, helper)).toEqual(['read:workgroupConfigJson'])
    expect(
      definitionBoundaryViolations(
        sharedReader,
        'export function taskWorkgroupConfigFromRow(row) { return decodeTaskWorkgroupConfig(row.workgroupConfigJson) }',
      ),
    ).toEqual([])
  },
  TEST_TIMEOUT_MS,
)

test(
  'the three existing command sites and legacy lifecycle companion use the one writer',
  () => {
    const read = (path: string) => readFileSync(resolve(root, path), 'utf8')
    // RFC-681: the sync use case moved to task-execution's application; its definition write is the commands' session
    // member `syncDefinition`, which hands the input to the one writer.
    const sync = read('modules/task-execution/application/taskRoutes/syncWorkflow.ts')
    expect(sync).toContain('await session.syncDefinition({')
    expect(sync).toContain("'task-not-syncable'")
    expect(read('modules/task-execution/infrastructure/taskRouteCommandSession.ts')).toContain(
      'createTaskDefinitionWriteParticipantInTx(tx).syncWorkflow(input)',
    )
    const room = read('modules/task-execution/infrastructure/workgroupTaskRoomTaskParticipant.ts')
    expect(room).toContain('.replaceWorkgroupRuntimeConfig(')
    expect(room).toContain('.continueWorkgroupTask(')
    expect(room).toContain('if (!changed) return false')
    expect(room).toContain('if (!changed) return null')
    expect(read('modules/task-execution/infrastructure/taskLifecycleWriteSequence.ts')).toContain(
      '.transitionLifecycle(input)',
    )
  },
  TEST_TIMEOUT_MS,
)

// Reader-side routing is deliberate: launch identity/mode and current editable roster differ.
test(
  'each reader uses its launch or runtime side',
  () => {
    const sites: ReadonlyArray<readonly [string, string]> = [
      // RFC-395 II-a A7: rowToTask and its launch projection moved to the owner query.
      ['modules/task-execution/infrastructure/taskDetailQueries.ts', '.launch.workgroupName'],
      ['modules/task-execution/infrastructure/taskDetailQueries.ts', '.launch.goal'],
      [
        'modules/task-execution/infrastructure/executionOutcome.ts',
        'workgroupLaunchMode(task.workgroupConfig?.launch)',
      ],
      [
        'modules/task-execution/engine/task/dynamicWorkflowGenerate.ts',
        'row.workgroupConfig?.runtime.config',
      ],
      [
        'modules/task-execution/domain/taskEngineSelection.ts',
        'workgroupLaunchMode(task.workgroupConfig?.launch)',
      ],
      // RFC-682: the list and detail projections moved verbatim into the read adapter.
      [
        'modules/task-execution/infrastructure/taskRouteReads.ts',
        'row.workgroupLaunch?.workgroupName',
      ],
      [
        'modules/task-execution/infrastructure/taskRouteReads.ts',
        'const { launch } = taskWorkgroupConfigFromRow(row)',
      ],
      ['modules/task-execution/infrastructure/taskRouteReads.ts', 'launch.workgroupName'],
      ['modules/task-execution/infrastructure/taskRouteReads.ts', 'launch.goal'],
      ['modules/task-execution/infrastructure/taskRouteReads.ts', 'launch.mode'],
      // RFC-681: the manual-execution gate moved to task-execution's application; it decodes the launch side of the
      // row with the domain decoder (what `taskWorkgroupConfigFromRow(row).launch` is).
      [
        'modules/task-execution/application/taskRoutes/taskRouteGates.ts',
        'const { mode } = decodeTaskWorkgroupLaunchConfig(frozenTask.workgroupLaunchConfigJson)',
      ],
      ['modules/task-execution/application/taskRepair.ts', 'ctx.task.workgroupConfig?.launch.mode'],
      [
        'modules/task-execution/infrastructure/taskListPage/filters.ts',
        'taskWorkgroupNameExpression(db, alias)',
      ],
      // RFC-688: the board's turn-engine workgroup check moved to collaboration's application.
      [
        'modules/collaboration/application/questions/taskQuestionBoard.ts',
        'task.workgroupConfig?.launch.mode',
      ],
      // RFC-689: the question dispatch's shared-member backstop moved to collaboration's application.
      [
        'modules/collaboration/application/questions/questionDispatch.ts',
        'taskRow.workgroupConfig?.launch.mode',
      ],
      // RFC-684: the live clarify permit and the autonomous dismissal moved to collaboration's application.
      ['modules/collaboration/application/clarify/workgroupClarify.ts', 'row.config.runtime.raw'],
      ['modules/collaboration/application/clarify/workgroupClarify.ts', 'row.config.launch.mode'],
      ['modules/memory/application/distill/schedule.ts', 'taskRow.workgroupConfig?.runtime.config'],
      [
        // RFC-678: the room moved into task-execution with its tables. RFC-679: its use cases into application.
        'modules/task-execution/application/workgroup/taskRoomLoad.ts',
        'parseConfig(task?.workgroupConfig?.runtime)',
      ],
      [
        'modules/task-execution/application/workgroup/taskRoomQueries.ts',
        'parseConfig(task.workgroupConfig?.runtime)',
      ],
      [
        'modules/task-execution/application/workgroup/taskRoomCommands.ts',
        'loaded.task.workgroupConfig?.runtime.revision',
      ],
      [
        'modules/task-execution/infrastructure/workgroupTurnsPersistence.ts',
        'hostSnapshot.workgroupConfig?.runtime.config',
      ],
      [
        'modules/task-execution/infrastructure/taskEngineApplicationPersistence.ts',
        'workgroupConfig: taskWorkgroupConfigFromRow(task)',
      ],
    ]
    for (const [path, expression] of sites)
      expect(readFileSync(resolve(root, path), 'utf8')).toContain(expression)
    const commands = readFileSync(
      resolve(root, 'modules/task-execution/application/workgroup/taskRoomCommands.ts'),
      'utf8',
    )
    expect(commands).toContain("'workgroup-config-conflict'")
    expect(commands).toContain("'workgroup-dw-gate-not-open'")
  },
  TEST_TIMEOUT_MS,
)

test(
  'both workgroup contexts import the shared decoder and types without adding a TaskExecution edge',
  () => {
    // RFC-424: the legacy work-group state module lost its last production consumer and left src for
    // tests/helpers; the resource-catalog side of the work-group context is the task room alone. RFC-678: the room
    // moved into task-execution, so resource-catalog has no work-group runtime file left.
    expect(
      existsSync(resolve(root, 'modules/resource-catalog/infrastructure/workgroupTaskRoom.ts')),
    ).toBe(false)
    // RFC-679: the room's runtime-configuration parse is its domain rule.
    const room = readFileSync(
      resolve(root, 'modules/task-execution/domain/workgroup/roomRules.ts'),
      'utf8',
    )
    const adapter = readFileSync(
      resolve(root, 'modules/task-execution/infrastructure/taskWorkgroupConfig.ts'),
      'utf8',
    )
    // RFC-734: the domain file that only forwarded the shared decoder is gone; the adapter names the original.
    expect(existsSync(resolve(root, 'modules/task-execution/domain/taskWorkgroupConfig.ts'))).toBe(
      false,
    )
    expect(adapter).toMatch(
      /import\s*\{[^}]*decodeTaskWorkgroupConfig[^}]*\}\s*from '@agent-workflow\/shared'/,
    )
    expect(adapter).toContain('taskWorkgroupConfigFromRow({')
    expect(adapter).toContain('columns.workgroupLaunchConfigJson')
    expect(adapter).toContain('columns.workgroupConfigJson')
    expect(room).toMatch(
      /import\s*\{[^}]*type TaskWorkgroupRuntimeConfig[^}]*\}\s*from '@agent-workflow\/shared'/,
    )
    expect(room).not.toContain("from '@/modules/task-execution/public/types'")
  },
  TEST_TIMEOUT_MS,
)

const subordinateWriters: Readonly<Record<string, readonly string[]>> = {
  taskDefinitions: [writer],
  taskLaunchContexts: [],
  taskWorkspaces: [
    'modules/task-execution/infrastructure/taskPreparationParticipant.ts',
    'modules/task-execution/infrastructure/taskRepositoryUsage.ts',
  ],
  taskRepositoryMounts: [
    'modules/task-execution/infrastructure/taskRepositoryUsage.ts',
    'modules/task-execution/infrastructure/taskEngineApplicationPersistence.ts',
  ],
}
const subordinateNames = new RegExp(Object.keys(subordinateWriters).join('|'))
function subordinateUpdateViolations(path: string, text: string): string[] {
  // A finding is a call of `update` on a table that goes by one of these names somewhere in the file.
  if (!mayName(text, subordinateNames) || !mayName(text, /update/)) return []
  const file = sourceUnit(path, text).source
  const aliases = new Map<string, string>(Object.keys(subordinateWriters).map((key) => [key, key]))
  const visit = (node: ts.Node, fn: (node: ts.Node) => void) => {
    fn(node)
    ts.forEachChild(node, (child) => visit(child, fn))
  }
  visit(file, (node) => {
    if (ts.isBindingElement(node) && ts.isIdentifier(node.name)) {
      const original = (node.propertyName ?? node.name).getText(file)
      if (original in subordinateWriters) aliases.set(node.name.text, original)
    }
  })
  const violations: string[] = []
  visit(file, (node) => {
    if (
      !ts.isCallExpression(node) ||
      !ts.isPropertyAccessExpression(node.expression) ||
      node.expression.name.text !== 'update'
    )
      return
    const receiver = node.arguments[0]
    const name =
      receiver &&
      (ts.isPropertyAccessExpression(receiver) ? receiver.name.text : receiver.getText(file))
    const table = name === undefined ? undefined : aliases.get(name)
    if (table && !subordinateWriters[table]!.includes(path)) violations.push(table)
  })
  return violations
}
test(
  'Task subordinate UPDATEs have explicit owner writers',
  () => {
    const pathOf = (file: string) => relative(root, file).replaceAll('\\', '/')
    const judged = new Set<string>()
    const updates = (file: string, judgedAs = pathOf(file)) => {
      judged.add(file)
      return subordinateUpdateViolations(judgedAs, repositoryText(file))
    }
    const files = sources(root)
    expect(files.flatMap((file) => updates(file))).toEqual([])
    expect(judged.size).toBe(files.length)
    // The listed writers, judged the same way under another path, are reported with their tables.
    const writers = new Set(Object.values(subordinateWriters).flat())
    const elsewhere = files
      .filter((file) => writers.has(pathOf(file)))
      .flatMap((file) => updates(file, 'unknown.ts'))
    expect([...new Set(elsewhere)].sort()).toEqual([
      'taskDefinitions',
      'taskRepositoryMounts',
      'taskWorkspaces',
    ])
    expect(
      subordinateUpdateViolations(
        'unknown.ts',
        'const { taskDefinitions: d } = tablesOf(tx); tx.update(d).set({ inputs: value })',
      ),
    ).toEqual(['taskDefinitions'])
    expect(
      subordinateUpdateViolations(
        'unknown.ts',
        'tx.update(tablesOf(tx).taskWorkspaces).set(patch)',
      ),
    ).toEqual(['taskWorkspaces'])
    // Each table on its own in a file, so that none of them can drop out of the names asked for.
    for (const table of Object.keys(subordinateWriters))
      expect(subordinateUpdateViolations('unknown.ts', `tx.update(t.${table}).set(patch)`)).toEqual(
        [table],
      )
  },
  TEST_TIMEOUT_MS,
)
test(
  'aggregate lock adapter locks the task root and nothing else, and preserves final-CAS rollback',
  () => {
    const text = readFileSync(resolve(root, writer), 'utf8')
    expect(text).toContain('engineOf(tx).lockAggregateRoot(tx, tasks, tasks.id, taskId)')
    const file = sourceUnit(writer, text).source
    const roots: string[] = []
    const visit = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === 'lockAggregateRoot'
      )
        roots.push(node.arguments[1]!.getText(file))
      ts.forEachChild(node, visit)
    }
    visit(file)
    expect(roots).toEqual(['tasks'])
    expect(text).toContain('throw new TaskAggregateCasMiss(input.taskId)')
    expect(text).toContain('[...new Set(taskIds)].sort()')
  },
  TEST_TIMEOUT_MS,
)

// W1 fix: fence/root ordering and delegation must remain visible in the actual writers.
test(
  'owned Task writers fence before roots and child launch locks every ancestor before writes',
  () => {
    for (const [path, fence, rootLock] of [
      [
        'taskEngineApplicationPersistence.ts',
        'await fenceTaskWrite(transaction,',
        'await taskAggregateWrite.lockTaskAggregateRoot(transaction,',
      ],
      [
        'taskRuntimeLifecyclePersistence.ts',
        'await this.fence(tx, input)\n      await taskAggregateWrite',
        'await guard?.(tx)',
      ],
    ]) {
      const source = readFileSync(
        resolve(root, 'modules/task-execution/infrastructure', path!),
        'utf8',
      )
      expect(source.indexOf(fence!)).toBeGreaterThanOrEqual(0)
      expect(source.indexOf(rootLock!)).toBeGreaterThan(source.indexOf(fence!))
    }
    // RFC-695: the child launch is an application use case over the launch session (`taskLaunchStore.ts`).
    const child = readFileSync(
      resolve(root, 'modules/task-execution/application/launch/childTaskLaunch.ts'),
      'utf8',
    )
    const locks = child.indexOf('await session.lockTaskAggregateRoots(ancestorIds)')
    expect(locks).toBeGreaterThanOrEqual(0)
    expect(locks).toBeLessThan(child.indexOf('await session.admitTransferredWorkspace({'))
    expect(child).toContain('[...ancestorIds].sort()')
    const launchStore = readFileSync(
      resolve(root, 'modules/task-execution/infrastructure/taskLaunchStore.ts'),
      'utf8',
    )
    expect(launchStore).toContain('return lockTaskAggregateRoots(tx, taskIds)')
    expect(launchStore).not.toContain('insertOne(tx, workgroupTaskState')
    const scheduler = readFileSync(
      resolve(root, 'modules/task-execution/infrastructure/schedulerCompletionPersistence.ts'),
      'utf8',
    )
    expect(scheduler).toContain('await fenceTaskWrite(tx,')
    expect(scheduler).toContain('createTaskRepositorySourceStore(tx)')
    expect(scheduler).toContain('.updateMount(')
    expect(scheduler).not.toContain('.update(taskRepos)')
  },
  TEST_TIMEOUT_MS,
)

test(
  'human gate lifecycle owns an injected journal and forwards the same restriction port',
  () => {
    const source = readFileSync(
      resolve(root, 'modules/task-execution/infrastructure/humanGateTaskLifecyclePersistence.ts'),
      'utf8',
    )
    const factory = readFileSync(
      resolve(root, 'modules/collaboration/infrastructure/humanGateOpenFactory.ts'),
      'utf8',
    )
    // RFC-399 A8: the journal remains per lifecycle; the provider owns its construction.
    expect(source).not.toMatch(/^const journal =/m)
    expect(factory).not.toMatch(/^const journal =/m)
    expect(source).toContain('this.gates = options.humanGateOpen({')
    expect(source).toContain('readonly historyRestrictions: HistoryRestrictionPort')
    expect(source).toMatch(
      /taskPersistenceInTransaction: createHumanGatePersistenceParticipantInTx,\s*historyRestrictions: options\.historyRestrictions,/,
    )
    expect(factory).toMatch(
      /const journal = new DatabaseHumanGateOperationJournal\(\s*input\.taskPersistenceInTransaction,\s*input\.historyRestrictions,/,
    )
    expect(source).toContain('consumedInputs: createConsumedInputsParticipantInTx()')
    expect(source).toContain('this.gates.inTransaction(tx, {')
    // RFC-485: task-execution's node-run reads on the same transaction arrive with the other task participants.
    expect(source).toContain('nodeRuns: createNodeRunQueries(tx),')
    expect(source).toContain('tasks: createTaskDispatchContextQueries(tx),')
    expect(factory).toMatch(
      /new DatabaseHumanGateOpenParticipantInTx\(\s*tx,\s*journal,\s*participants\.mint,\s*participants\.lifecycle,\s*participants\.consumedInputs,\s*participants\.nodeRuns,\s*participants\.tasks,\s*input\.historyRestrictions,/,
    )
    const fenceStart = source.indexOf('async function fence(')
    const fenceEnd = source.indexOf('async function parkRevision(')
    const fence = source.slice(fenceStart, fenceEnd)
    expect(fence.indexOf('await assertTaskOwnerTx(')).toBeGreaterThanOrEqual(0)
    expect(fence.indexOf('await taskAggregateWrite.lockTaskAggregateRoot(')).toBeGreaterThan(
      fence.indexOf('await assertTaskOwnerTx('),
    )
  },
  TEST_TIMEOUT_MS,
)

test(
  'node mint explicitly distinguishes unrecorded from recorded-empty inputs',
  () => {
    const source = readFileSync(
      new URL(
        '../../src/modules/task-execution/infrastructure/nodeRunMintParticipant.ts',
        import.meta.url,
      ),
      'utf8',
    )
    expect(source).toContain('inputsRecorded: record.recordedInputs !== null')
  },
  TEST_TIMEOUT_MS,
)
