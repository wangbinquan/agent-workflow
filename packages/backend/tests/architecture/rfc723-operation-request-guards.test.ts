// RFC-723 (RFC-294 W9-C2, third step) — exit rule H3: backups and restores derive the request they record through ONE
// function from ONE shape.
//   1. `operationRequestContextOf` is defined once (System Operations' application) and nothing else in the module reads
//      a command context's `correlationId` (a second derivation could drift from the backup receipt's values);
//   2. the request shape is defined once (`domain/operationRequest.ts`): the backup attempt, receipt and attempt record,
//      the restore journal and the recovery-status view all use that schema;
//   3. the backup command and both restore commands (stage, cold activation) call it — the restore commands hand the
//      result to the coordinator (a restore command that drops it would accept without recording who asked);
//   4. RFC-716's backup-only names are gone.
// Negative fixtures: each predicate is also run on a hand-written violating source text.
import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import ts from 'typescript'

const SRC = join(import.meta.dir, '../../src')
const MODULE = 'modules/system-operations/'

function walk(directory: string, out: string[] = []): string[] {
  for (const name of readdirSync(directory)) {
    const path = join(directory, name)
    if (statSync(path).isDirectory()) walk(path, out)
    else if (path.endsWith('.ts')) out.push(path)
  }
  return out
}

type Source = { readonly file: string; readonly text: string }
// Sorted: the corpus walk follows the file system's directory order (macOS and Linux differ).
const files: Source[] = walk(SRC)
  .map((path) => ({
    file: relative(SRC, path).split('\\').join('/'),
    text: readFileSync(path, 'utf8'),
  }))
  .sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))
const source = (file: string) => {
  const found = files.find((candidate) => candidate.file === file)
  if (found === undefined) throw new Error(`missing source ${file}`)
  return found.text
}

function unitOf(entry: Source): ts.SourceFile {
  return ts.createSourceFile(entry.file, entry.text, ts.ScriptTarget.Latest, true)
}

function each(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node)
  node.forEachChild((child) => each(child, visit))
}

/** Where a function (declaration or const-bound arrow / function expression) of this name is defined. */
export function definitionsOf(sources: readonly Source[], name: string): string[] {
  const found: string[] = []
  for (const entry of sources) {
    if (!entry.text.includes(name)) continue
    each(unitOf(entry), (node) => {
      if (ts.isFunctionDeclaration(node) && node.name?.text === name) found.push(entry.file)
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.name.text === name &&
        node.initializer !== undefined &&
        (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
      )
        found.push(entry.file)
    })
  }
  return found
}

/** System Operations files that read a `correlationId` property (only the one derivation may). */
export function correlationReaders(sources: readonly Source[]): string[] {
  const found = new Set<string>()
  for (const entry of sources) {
    if (!entry.file.startsWith(MODULE) || !entry.text.includes('correlationId')) continue
    each(unitOf(entry), (node) => {
      if (
        (ts.isPropertyAccessExpression(node) && node.name.text === 'correlationId') ||
        (ts.isBindingElement(node) &&
          (node.propertyName ?? node.name).getText() === 'correlationId')
      )
        found.add(entry.file)
    })
  }
  return [...found]
}

/** Object schemas / literals in System Operations naming both `origin` and `requestId` (the request shape). */
export function requestShapes(sources: readonly Source[]): string[] {
  const found = new Set<string>()
  for (const entry of sources) {
    if (!entry.file.startsWith(MODULE) || !entry.text.includes('requestId')) continue
    each(unitOf(entry), (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === 'object' &&
        node.expression.expression.getText() === 'z' &&
        node.arguments[0] !== undefined &&
        ts.isObjectLiteralExpression(node.arguments[0])
      ) {
        const keys = node.arguments[0].properties.map((property) => property.name?.getText())
        if (keys.includes('origin') && keys.includes('requestId')) found.add(entry.file)
      }
    })
  }
  return [...found]
}

/** The commands of `createSystemOperationsApplication` whose body calls `operationRequestContextOf(context, …)`. */
export function commandsDerivingRequest(text: string): string[] {
  const unit = unitOf({ file: 'systemOperations.ts', text })
  const found: string[] = []
  each(unit, (node) => {
    if (!ts.isPropertyAssignment(node) || !ts.isObjectLiteralExpression(node.initializer)) return
    let calls = false
    each(node.initializer, (inner) => {
      if (
        ts.isCallExpression(inner) &&
        inner.expression.getText() === 'operationRequestContextOf' &&
        inner.arguments[0]?.getText() === 'context'
      )
        calls = true
    })
    if (calls) found.push(node.name.getText())
  })
  return found
}

describe('RFC-723 one request context for backups and restores (H3)', () => {
  test('the scanned corpus is the whole backend source tree (an empty scan would be a false green)', () => {
    expect(files.length).toBeGreaterThanOrEqual(3000)
  })

  test('one derivation: defined once, and nothing else in System Operations reads a correlation id', () => {
    expect(definitionsOf(files, 'operationRequestContextOf')).toEqual([
      `${MODULE}application/operationRequest.ts`,
    ])
    expect(correlationReaders(files)).toEqual([`${MODULE}application/operationRequest.ts`])
    // Negative fixtures: a second definition, and a restore path reading the id itself.
    expect(
      definitionsOf(
        [
          {
            file: `${MODULE}application/restoreRequest.ts`,
            text: 'export const operationRequestContextOf = (c: unknown) => ({ origin: "http" })',
          },
        ],
        'operationRequestContextOf',
      ),
    ).toEqual([`${MODULE}application/restoreRequest.ts`])
    expect(
      correlationReaders([
        {
          file: `${MODULE}infrastructure/local/restoreOperationCoordinator.ts`,
          text: 'const { correlationId } = context as { correlationId: string }',
        },
        { file: `${MODULE}application/x.ts`, text: 'const id = context.correlationId' },
        { file: 'modules/task-execution/x.ts', text: 'const id = context.correlationId' },
      ]),
    ).toEqual([
      `${MODULE}infrastructure/local/restoreOperationCoordinator.ts`,
      `${MODULE}application/x.ts`,
    ])
  })

  test('one shape: the backup records, the restore journal and the view use the shared schema', () => {
    expect(requestShapes(files)).toEqual([`${MODULE}domain/operationRequest.ts`])
    const backup = source(`${MODULE}domain/backupOperation.ts`)
    expect(backup.split('request: OperationRequestContextSchema').length - 1).toBe(3)
    expect(source(`${MODULE}domain/restoreOperation.ts`)).toContain(
      'request: OperationRequestContextSchema.optional(),',
    )
    expect(source(`${MODULE}application/systemOperationContracts.ts`)).toContain(
      'request: OperationRequestContextSchema.optional(),',
    )
    expect(
      requestShapes([
        {
          file: `${MODULE}domain/restoreOperation.ts`,
          text: "const R = z.object({ origin: z.enum(['http', 'cli']), requestId: z.string().nullable() })",
        },
      ]),
    ).toEqual([`${MODULE}domain/restoreOperation.ts`])
  })

  test('the backup command and both restore commands derive it; the restore commands hand it on', () => {
    const application = source(`${MODULE}application/systemOperations.ts`)
    expect(commandsDerivingRequest(application).sort()).toEqual([
      'activateLocalRestore',
      'requestBackup',
      'stageRestore',
    ])
    expect(
      files
        .filter((entry) => /\boperationRequestContextOf\(/.test(entry.text))
        .map((entry) => entry.file),
    ).toEqual([
      `${MODULE}application/operationRequest.ts`,
      `${MODULE}application/systemOperations.ts`,
    ])
    const coordinator = source(`${MODULE}infrastructure/local/restoreOperationCoordinator.ts`)
    expect(
      coordinator.split('...(context === undefined ? {} : { request: context }),').length - 1,
    ).toBe(2)
    expect(source(`${MODULE}application/restoreOperations.ts`)).toContain(
      '...(input.request === undefined ? {} : { request: input.request }),',
    )
    // Negative fixture: a stage command that drops the context.
    expect(
      commandsDerivingRequest(`const commands = {
        requestBackup: { async execute(context, input) { return f(operationRequestContextOf(context, 'cli')) } },
        stageRestore: { async execute(_context, input) { return deps.restore.stage(input.artifactRef, input) } },
      }`),
    ).toEqual(['requestBackup'])
  })

  test("RFC-716's backup-only names are gone", () => {
    for (const name of ['backupRequestContextOf', 'BackupRequestContextSchema', 'BACKUP_ORIGINS'])
      expect(files.filter((entry) => entry.text.includes(name)).map((entry) => entry.file)).toEqual(
        [],
      )
  })
})
