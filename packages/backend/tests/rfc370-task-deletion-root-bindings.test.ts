import { expectDeploymentSelection } from './helpers/deploymentSelectionSource'
import { readDaemonGraphSource } from './helpers/daemonGraphSource'
import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import ts from 'typescript'

const load = (path: string) =>
  ts.createSourceFile(
    path,
    /(?:^|\/)bootstrap\/daemonStart\.ts$/.test(path)
      ? readDaemonGraphSource()
      : readFileSync(new URL('../src/' + path, import.meta.url), 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  )
const text = (node: ts.Node, source: ts.SourceFile) => node.getText(source).replace(/\s/g, '')
function nodes<T extends ts.Node>(root: ts.Node, predicate: (node: ts.Node) => node is T): T[] {
  const found: T[] = []
  const visit = (node: ts.Node): void => {
    if (predicate(node)) found.push(node)
    ts.forEachChild(node, visit)
  }
  visit(root)
  return found
}
function calls(root: ts.Node, source: ts.SourceFile, name: string) {
  return nodes(
    root,
    (node): node is ts.CallExpression =>
      ts.isCallExpression(node) && text(node.expression, source) === name,
  )
}
function object(node: ts.Node): ts.ObjectLiteralExpression {
  if (ts.isParenthesizedExpression(node)) return object(node.expression)
  expect(ts.isObjectLiteralExpression(node)).toBe(true)
  if (!ts.isObjectLiteralExpression(node)) throw new Error('explicit composition object required')
  return node
}
function property(
  value: ts.ObjectLiteralExpression,
  source: ts.SourceFile,
  name: string,
): ts.Expression {
  const matches = value.properties.filter(
    (node): node is ts.PropertyAssignment =>
      ts.isPropertyAssignment(node) && text(node.name, source) === name,
  )
  expect(matches).toHaveLength(1)
  return matches[0]!.initializer
}
function owner(node: ts.Node): ts.FunctionDeclaration {
  for (let parent = node.parent; parent; parent = parent.parent)
    if (ts.isFunctionDeclaration(parent) && parent.name) return parent
  throw new Error('named real owner required')
}
function oneCall(source: ts.SourceFile, name: string): ts.CallExpression {
  const found = calls(source, source, name)
  expect(found).toHaveLength(1)
  return found[0]!
}
function arrowObject(node: ts.Node): ts.ObjectLiteralExpression {
  if (!ts.isArrowFunction(node)) throw new Error('real routes closure required')
  if (!ts.isBlock(node.body)) return object(node.body)
  const returns = node.body.statements.filter(ts.isReturnStatement)
  expect(returns).toHaveLength(1)
  return object(returns[0]!.expression!)
}

test('both actual provider route closures and standalone HTTP bind the same whole record', () => {
  for (const [path, fn, selected] of [
    ['bootstrap/daemonApplication.ts', 'composeDaemonApplication', 'input.taskDeletionEffects'],
  ]) {
    const source = load(path!),
      call = oneCall(source, 'composeDaemonTaskExecutionModules')
    expect(owner(call).name!.text).toBe(fn!)
    const dependencies = object(call.arguments[0]!)
    expect(
      text(
        property(object(property(dependencies, source, 'selection')), source, 'effects'),
        source,
      ),
    ).toBe(selected!)
    expect(calls(source, source, 'createTaskRouteOperations')).toHaveLength(0)
  }
  const source = load('bootstrap/daemonModules/taskExecution.ts')
  const call = oneCall(source, 'composeTaskExecutionProviderRuntime')
  const dependencies = object(call.arguments[0]!)
  expect(
    text(
      property(arrowObject(property(dependencies, source, 'routes')), source, 'effects'),
      source,
    ),
  ).toBe('selection.effects')
  // RFC-682: the provider runtime composes the route operations (`composition/taskRouteOperations.ts`).
  const runtime = load('modules/task-execution/composition/providerRuntime.ts')
  const route = oneCall(runtime, 'composeTaskRouteOperations')
  expect(text(route.arguments[0]!, runtime)).toContain('...routeDependencies,')
})

test("the real boot recovery call takes the selected effects and this application's own participants", () => {
  for (const [path, fn, db] of [
    ['bootstrap/daemonApplication.ts', 'composeDaemonApplication', 'input.db'],
  ]) {
    const source = load(path!),
      call = oneCall(source, 'recoverInterruptedTaskDeletes')
    expect(owner(call).name!.text).toBe(fn!)
    // RFC-402 / RFC-633: the permit registry is the daemon-scope instance shared with the task engine, and `observation`
    // tombstones deleted tasks in the run statistics projection; RFC-671: `tasksList` is the application's topic (a resumed
    // deletion announces its tasks there).
    expect(call.arguments).toHaveLength(1)
    const participants = object(call.arguments[0]!)
    expect(
      Object.fromEntries(
        ['db', 'executionPermits', 'effects', 'collaboration', 'tasksList', 'observation'].map(
          (name) => [name, text(property(participants, source, name), source)],
        ),
      ),
    ).toEqual({
      db: db!,
      executionPermits: 'taskExecutionProvider.executionPermits',
      effects: 'input.taskDeletionEffects',
      collaboration: 'createTaskDeletionCollaborationParticipantInTx',
      tasksList: 'realtimeTopics.tasksList',
      observation: 'statistics.deletion',
    })
  }
})

test('frozen start choice reaches initial and replacement sessions, PG session and SQLite HTTP', () => {
  const source = load('bootstrap/daemonStart.ts')
  const declarations = nodes(
    source,
    (node): node is ts.VariableDeclaration =>
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'sessionInput',
  )
  expect(declarations).toHaveLength(1)
  const initializer = declarations[0]!.initializer!
  if (!ts.isCallExpression(initializer)) throw new Error('frozen session input required')
  expect(text(initializer.expression, source)).toBe('Object.freeze')
  expectDeploymentSelection('taskDeletionEffects', 'TaskDeletionEffects')
  expect(text(initializer, source)).toContain('...profile.selections,')
  const sessions = calls(source, source, 'composeDaemonSession')
  expect(sessions).toHaveLength(2)
  for (const call of sessions) {
    const spreads = object(call.arguments[0]!).properties.filter(ts.isSpreadAssignment)
    expect(
      spreads.filter((spread) => text(spread.expression, source) === 'sessionInput'),
    ).toHaveLength(1)
  }
  const pg = oneCall(source, 'composeDaemonApplication')
  expect(text(pg.arguments[0]!, source)).toContain('...deploymentSelectionsOf(input),')
  const bundle = oneCall(source, 'composeDaemonTaskExecutionModules')
  const selection = property(object(bundle.arguments[0]!), source, 'selection')
  expect(text(property(object(selection), source, 'effects'), source)).toBe(
    'input.taskDeletionEffects',
  )
})

test('actual route delete forwards required activity and whole effects to the original shared owner', () => {
  // RFC-682: the composition binds the deletion (the application's factory takes it as a port).
  // RFC-692: the deletion is the application's use case over the dependencies its store's factory builds.
  const source = load('modules/task-execution/composition/taskRouteOperations.ts'),
    call = oneCall(source, 'deleteTask')
  expect(owner(call).name!.text).toBe('composeTaskRouteOperations')
  expect(call.arguments).toHaveLength(2)
  expect(text(call.arguments[1]!, source)).toBe('taskId')
  const factory = call.arguments[0]!
  if (!ts.isCallExpression(factory))
    throw new Error('the deletion dependencies factory call required')
  expect(text(factory.expression, source)).toBe('createTaskDeletionDependencies')
  const options = object(factory.arguments[0]!)
  expect(text(property(options, source, 'db'), source)).toBe('dependencies.db')
  expect(text(property(options, source, 'activity'), source)).toBe('dependencies.activity')
  expect(text(property(options, source, 'effects'), source)).toBe('dependencies.effects')
})

test('root choice uses exact TE public type and SC offers its own independent native factory', () => {
  expectDeploymentSelection('taskDeletionEffects', 'TaskDeletionEffects')
  const contract = load('bootstrap/deploymentProfile.ts')
  expect(contract.text).toContain("from '@/modules/task-execution/public/types'")
})

test('native content construction stays lazy and existence plus removal stays one synchronous method', () => {
  const source = load(
    'modules/task-execution/infrastructure/local/fileTaskDeletionContentEffects.ts',
  )
  const factory = source.statements.find(
    (node): node is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(node) && node.name?.text === 'createFileTaskDeletionContentEffects',
  )!
  expect(factory.body!.statements).toHaveLength(1)
  const returned = factory.body!.statements[0]!
  if (
    !ts.isReturnStatement(returned) ||
    !returned.expression ||
    !ts.isCallExpression(returned.expression)
  )
    throw new Error('lazy complete native receiver required')
  expect(text(returned.expression.expression, source)).toBe('Object.freeze')
  const methods = object(returned.expression.arguments[0]!).properties.filter(
    ts.isMethodDeclaration,
  )
  expect(methods.map((node) => text(node.name, source)).sort()).toEqual([
    'directories',
    'removeIfPresent',
  ])
  const remove = methods.find((node) => text(node.name, source) === 'removeIfPresent')!
  expect(remove.modifiers?.some((node) => node.kind === ts.SyntaxKind.AsyncKeyword) ?? false).toBe(
    false,
  )
  expect(nodes(remove, ts.isAwaitExpression)).toHaveLength(0)
  expect(
    calls(remove, source, 'existsSync').map((node) =>
      node.arguments.map((argument) => text(argument, source)),
    ),
  ).toEqual([['reference']])
  expect(
    calls(remove, source, 'rmSync').map((node) =>
      node.arguments.map((argument) => text(argument, source)),
    ),
  ).toEqual([['reference', '{recursive:true,force:true}']])
})
