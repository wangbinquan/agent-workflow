import { readDaemonGraphSource } from './helpers/daemonGraphSource'
// RFC-370: the real daemon roots must bind the shared selected query and drain
// the same admitted backup/refresh instances. Leaf ACK behavior is covered by
// the purpose tests; this locks the wiring without starting a daemon or worker.
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import ts from 'typescript'

const source = (path: string) =>
  ts.createSourceFile(
    path,
    path === 'bootstrap/daemonStart.ts'
      ? readDaemonGraphSource()
      : readFileSync(resolve(import.meta.dir, '..', 'src', path), 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  )
const start = source('bootstrap/daemonStart.ts')
const pg = source('bootstrap/daemonApplication.ts')
const compact = (node: ts.Node, file: ts.SourceFile) => node.getText(file).replace(/\s/g, '')

function descendants(node: ts.Node, match: (item: ts.Node) => boolean): ts.Node[] {
  const found: ts.Node[] = []
  const visit = (item: ts.Node): void => {
    if (match(item)) found.push(item)
    ts.forEachChild(item, visit)
  }
  visit(node)
  return found
}
function calls(node: ts.Node, file: ts.SourceFile, name: string): ts.CallExpression[] {
  return descendants(
    node,
    (item) => ts.isCallExpression(item) && item.expression.getText(file) === name,
  ).filter(ts.isCallExpression)
}
function declaration(file: ts.SourceFile, name: string): ts.FunctionDeclaration {
  const found = file.statements.find(
    (item): item is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(item) && item.name?.text === name && item.body !== undefined,
  )
  if (found === undefined) throw new Error(`missing real root ${name}`)
  return found
}
function namedVariable(node: ts.Node, name: string): ts.VariableDeclaration {
  const found = descendants(
    node,
    (item) => ts.isVariableDeclaration(item) && item.name.getText(start) === name,
  ).filter(ts.isVariableDeclaration)
  expect(found).toHaveLength(1)
  return found[0]!
}
/** How the job is started: its `start`, written as a method or as a function valued property. */
function jobStart(node: ts.Node): ts.MethodDeclaration | ts.ArrowFunction {
  const found = descendants(
    node,
    (item) =>
      (ts.isMethodDeclaration(item) && item.name.getText(start) === 'start') ||
      (ts.isArrowFunction(item) &&
        ts.isPropertyAssignment(item.parent) &&
        item.parent.name.getText(start) === 'start'),
  )
  expect(found).toHaveLength(1)
  return found[0] as ts.MethodDeclaration | ts.ArrowFunction
}
function method(node: ts.Node, name: string): ts.MethodDeclaration {
  const found = descendants(
    node,
    (item) => ts.isMethodDeclaration(item) && item.name.getText(start) === name,
  ).filter(ts.isMethodDeclaration)
  expect(found).toHaveLength(1)
  return found[0]!
}

// RFC-536: the maintenance service and the mirror refresh register on the application configuration's own listeners.
for (const [name, query, listeners] of [
  ['composeDaemonSession', 'input.configuration', 'input.applicationConfiguration.listeners'],
] as const) {
  describe(`RFC-370 ${name} background configuration binding`, () => {
    const root = declaration(start, name)
    test('maintenance and Task background select the same live query', () => {
      const maintenance = namedVariable(root, 'maintenanceConfiguration')
      expect(compact(maintenance.initializer!, start)).toBe(`await${query}.read()`)
      const create = calls(root, start, 'createMaintenanceService')
      expect(create).toHaveLength(1)
      expect(maintenance.pos).toBeLessThan(create[0]!.pos)
      expect(compact(create[0]!, start)).toContain('loadConfig:()=>maintenanceConfiguration,')
      expect(compact(create[0]!, start)).toContain(`configApplied:${listeners},`)
      // RFC-737: the start-up recovery, the periodic task rounds and the scheduled round read that one query.
      const recovery = calls(root, start, 'runtime.taskExecution.background.start')
      expect(recovery.map((call) => compact(call.arguments[0]!, start))).toEqual([query])
      const rounds = calls(root, start, 'runtime.taskExecution.periodicRounds')
      expect(rounds.map((call) => compact(call.arguments[0]!, start))).toEqual([query])
      const scheduled = calls(root, start, 'createScheduledTaskRound')
      expect(scheduled).toHaveLength(1)
      expect(compact(scheduled[0]!.arguments[0]!, start)).toContain(`configuration:${query},`)
    })

    test('backup and refresh await settings before starting and hand their ticker to the shared handle', () => {
      // RFC-739: that a drain before the stop is refused and that a drain waits for the admitted work is the shared
      // handle's behaviour now (`rfc739-started-job-handles.test.ts`); here, that it is given what was started.
      for (const factory of ['backupRuntimeFactory', 'submoduleRefreshRuntimeFactory'] as const) {
        const value = namedVariable(root, factory)
        expect(compact(value.initializer!, start)).toStartWith(
          'createStartedDaemonRuntimeHandleFactory({',
        )
        const begin = jobStart(value)
        expect(begin.modifiers?.some((item) => item.kind === ts.SyntaxKind.AsyncKeyword)).toBe(true)
        expect(compact(value, start)).not.toContain('loadConfig(')
      }
      const backup = namedVariable(root, 'backupRuntimeFactory')
      expect(compact(jobStart(backup).body!, start)).toStartWith('startBackupScheduler({')
      expect(compact(backup, start)).toContain(
        `intervalMs:(await${query}.read()).backupIntervalMs,`,
      )
      expect(compact(backup, start)).not.toContain('loadRetention:')
      // RFC-716: the ticker only keeps the beat (it has no prune mode any more); retention is the maintenance job's,
      // woken after each scheduled backup settles.
      expect(compact(backup, start)).not.toContain('pruneMode')
      expect(compact(backup, start)).not.toContain('retentionCount')
      expect(compact(backup, start)).toContain(
        "onBackupSettled:()=>maintenanceService.runSoon('backupPrune')",
      )
      const refresh = namedVariable(root, 'submoduleRefreshRuntimeFactory')
      // RFC-531: the refresh is the deployment's selection; the session hands it the same configuration query.
      const selected = calls(refresh, start, 'input.repositoryMirrorRefresh')
      expect(selected).toHaveLength(1)
      expect(ts.isAwaitExpression(selected[0]!.parent)).toBe(true)
      const argument = selected[0]!.arguments[0]!
      if (!ts.isObjectLiteralExpression(argument))
        throw new Error('refresh selection input is not a literal')
      const configuration = argument.properties.find(
        (property): property is ts.PropertyAssignment =>
          ts.isPropertyAssignment(property) && property.name.getText(start) === 'configuration',
      )
      expect(
        configuration === undefined ? undefined : compact(configuration.initializer, start),
      ).toBe(query)
      expect(compact(refresh, start)).toContain('ticker.reconfigure().then(()=>undefined)')
      // The settings listener is there only while the ticker is: registered after the start, gone before the stop.
      expect(compact(method(refresh, 'stop').body!, start)).toBe('{unregister()ticker.stop()}')
      expect(compact(refresh, start)).toContain('awaitIdle:()=>ticker.awaitIdle(),')
      const begun = compact(jobStart(refresh).body!, start)
      expect(begun.indexOf('awaitinput.repositoryMirrorRefresh(')).toBeLessThan(
        begun.indexOf(`${listeners}.register(`),
      )
      const listener = calls(refresh, start, `${listeners}.register`)
      expect(listener).toHaveLength(1)
      expect(compact(listener[0]!.arguments[0]!, start)).toBe(
        '()=>ticker.reconfigure().then(()=>undefined)',
      )
    })

    test('idle timeout stays hot and batch retention is read at each provider start', () => {
      const idle = namedVariable(root, 'idleTimeoutRuntimeFactory')
      const run = method(idle, 'run')
      expect(compact(run, start)).toContain(`(await${query}.read()).taskIdleTimeout`)
      expect(compact(run, start)).not.toContain('loadConfig(')
      const batches = namedVariable(root, 'batchImportRuntimeFactory')
      const begin = jobStart(batches)
      expect(begin.modifiers?.some((item) => item.kind === ts.SyntaxKind.AsyncKeyword)).toBe(true)
      expect(compact(begin, start)).toContain(`(await${query}.read()).repoBatchImportRetentionMs`)
      expect(compact(begin, start)).not.toContain('loadConfig(')
    })
  })
}

test('the shared Intent queued resume consumes the admission-time selected snapshot', () => {
  const intent = ts.createSourceFile(
    'intent.ts',
    readFileSync(resolve(import.meta.dir, '../src/bootstrap/daemonModules/intent.ts'), 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  )
  const found = descendants(
    declaration(intent, 'composeDaemonIntentModules'),
    (item) => ts.isMethodDeclaration(item) && item.name.getText(intent) === 'resume',
  ).filter(ts.isMethodDeclaration)
  expect(found).toHaveLength(1)
  expect(compact(found[0]!, intent)).toContain('configSnapshot:config')
  expect(compact(found[0]!, intent)).not.toContain('configuration.read(')
  expect(compact(found[0]!, intent)).not.toContain('loadConfig(')
  expect(pg.text).toContain('intentModules,')
  expect(pg.text).not.toContain('resumeIntentSessions')
})
