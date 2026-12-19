// RFC-724 (RFC-294 W5 step one) — exit rules P1 and P2 of moving the task workspace reclamation into task-execution.
//
// Why this guard exists: the reclamation protocol (worktree / iso candidates, the task row's lease and the terminal-
// maintenance claim, the final stamp, recovery and the claim finalization) lived in source-control's application and
// drove task-execution's claims through task-execution's public types — the one off-DAG offered edge left in
// `rfc294-review-offered-edge-dag`. It moved to task-execution; source-control only removes directories through its
// reclamation participant. Without this guard, the claim and stamp decisions could drift back into source-control behind a
// copied type (RFC-294 R38) while the static edge count stays at zero.
//
// P1: source-control reaches task-execution only through its designated required-SPI adapter (type-only, `composition/
//     required-ports`), and no source-control source names the terminal-maintenance claim or final-stamp vocabulary.
// P2: the protocol and the `worktreeGc` / `workspaceRecovery` handlers are task-execution's application; source-control's
//     maintenance command takes only the anchor query and the three-phase filesystem, and offers only those phases.
// Every detector is also fed a negative control.
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import ts from 'typescript'

import { repoTsFiles } from './census'

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..', '..')
const SRC = resolve(REPO_ROOT, 'packages', 'backend', 'src')
const MODULES = resolve(SRC, 'modules')
const slash = (path: string) => path.split('\\').join('/')

interface Unit {
  readonly path: string
  readonly source: ts.SourceFile
}

/** Parses a source text; the negative controls feed fabricated sources through it. */
function parseUnit(path: string, text: string): Unit {
  return { path, source: ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true) }
}

const readUnit = (path: string): Unit => parseUnit(path, readFileSync(path, 'utf8'))

const SOURCE_CONTROL: readonly Unit[] = repoTsFiles(resolve(MODULES, 'source-control')).map(
  readUnit,
)
const moduleFile = (path: string) => readUnit(resolve(MODULES, path))

/** `<file> -> task-execution/<rest> (<type|value>)` for each import or re-export that reaches task-execution. */
export function taskExecutionEdges(file: Unit): string[] {
  const out: string[] = []
  for (const statement of file.source.statements) {
    const isImport = ts.isImportDeclaration(statement)
    if (!isImport && !ts.isExportDeclaration(statement)) continue
    const specifier = statement.moduleSpecifier
    if (specifier === undefined || !ts.isStringLiteral(specifier)) continue
    const target = specifier.text.startsWith('@/')
      ? resolve(SRC, specifier.text.slice(2))
      : specifier.text.startsWith('.')
        ? resolve(dirname(file.path), specifier.text)
        : null
    if (target === null) continue
    const rest = /^task-execution\/(.+)$/.exec(slash(relative(MODULES, target)))?.[1]
    if (rest === undefined) continue
    const clause = isImport ? statement.importClause : undefined
    const typeOnly = isImport
      ? clause?.isTypeOnly === true ||
        (clause?.name === undefined &&
          clause?.namedBindings !== undefined &&
          ts.isNamedImports(clause.namedBindings) &&
          clause.namedBindings.elements.every((element) => element.isTypeOnly))
      : statement.isTypeOnly
    out.push(
      `${slash(relative(resolve(MODULES, 'source-control'), file.path))} -> task-execution/${rest} (${typeOnly ? 'type' : 'value'})`,
    )
  }
  return out
}

/** Identifiers (and string literals) that name the reclamation's claims, stamps or protocol steps. */
const CLAIM_IDENTIFIERS = new Set([
  'listRecoverable',
  'snapshotMembers',
  'MaintenanceMemberSnapshot',
  'workspacePruningAt',
  'workspacePrunedAt',
  'workspacePruneCause',
  'WORKSPACE_PRUNING_LEASE_MS',
  'finalizeClaimedWorkspace',
  'cleanupPlanJson',
  'claimWorkspace',
  'claimIsoWorkspace',
  'releaseIsoClaim',
  'healMissingWorkspace',
  'reclaimWebhookWorkspace',
  'listStaleWebhookClaims',
  'listUnstampedTerminalWorkspaces',
  'ensureClaim',
  'resumeClaim',
  'finishClaimedWorkspace',
  'worktreeGc',
  'workspaceRecovery',
])
const CLAIM_LITERALS = new Set([
  'workspace-gc',
  'workspace-prune',
  'iso-container',
  'io-complete',
  'db-finalized',
  'cleanup-pending',
  'recovery-required',
])

/** `<file>:<token>` for each claim / stamp word in code (comments are not code). */
export function claimVocabulary(file: Unit): string[] {
  const hits: string[] = []
  const name = slash(relative(resolve(MODULES, 'source-control'), file.path))
  const visit = (node: ts.Node): void => {
    if (
      ts.isIdentifier(node) &&
      (CLAIM_IDENTIFIERS.has(node.text) || node.text.includes('TerminalMaintenance'))
    )
      hits.push(`${name}:${node.text}`)
    if (ts.isStringLiteralLike(node) && CLAIM_LITERALS.has(node.text))
      hits.push(`${name}:'${node.text}'`)
    ts.forEachChild(node, visit)
  }
  visit(file.source)
  return hits
}

/** The member names of an interface (or a type alias of a type literal) declared in a file, in order. */
export function declaredMembers(file: Unit, name: string): string[] | null {
  for (const statement of file.source.statements) {
    const members = ts.isInterfaceDeclaration(statement)
      ? statement.name.text === name
        ? statement.members
        : undefined
      : ts.isTypeAliasDeclaration(statement) &&
          statement.name.text === name &&
          ts.isTypeLiteralNode(statement.type)
        ? statement.type.members
        : undefined
    if (members !== undefined)
      return members.map((member) => member.name?.getText(file.source) ?? '<anonymous>')
  }
  return null
}

/** The property names of the first parameter's type literal of an exported function declared in a file. */
export function functionInputKeys(file: Unit, name: string): string[] | null {
  for (const statement of file.source.statements) {
    if (!ts.isFunctionDeclaration(statement) || statement.name?.text !== name) continue
    const type = statement.parameters[0]?.type
    if (type === undefined || !ts.isTypeLiteralNode(type)) return []
    return type.members.map((member) => member.name?.getText(file.source) ?? '<anonymous>')
  }
  return null
}

/** Names of the functions and object-literal methods a file declares. */
export function declaredFunctions(file: Unit): string[] {
  const out: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name !== undefined) out.push(node.name.text)
    if (ts.isMethodDeclaration(node) && ts.isIdentifier(node.name)) out.push(node.name.text)
    ts.forEachChild(node, visit)
  }
  visit(file.source)
  return out
}

const PROTOCOL = ['ensureClaim', 'resumeClaim', 'finishClaimedWorkspace', 'runWorktree', 'runIso']

/**
 * The squashed arguments of every `<receiver>.recover(...)` call inside the property `step` of an object literal (the daemon
 * application's boot steps). Boot takes over every webhook-terminal claim; the periodic job only the stale ones.
 */
/**
 * The statements of a method named `name`, each with its whitespace removed (the session's lifecycle consumer bindings
 * are object methods). Statement by statement, so `if (active) return` followed by a call cannot pass for a single
 * `if (active) return <call>`.
 */
export function methodStatements(file: Unit, name: string): string[] | null {
  let found: string[] | null = null
  const visit = (node: ts.Node): void => {
    if (
      ts.isMethodDeclaration(node) &&
      node.name.getText(file.source) === name &&
      node.body !== undefined
    )
      found = node.body.statements.map((statement) =>
        statement.getText(file.source).replace(/\s+/g, ''),
      )
    ts.forEachChild(node, visit)
  }
  visit(file.source)
  return found
}

export function bootStepRecoverArguments(file: Unit, step: string): string[] {
  const out: string[] = []
  const visit = (node: ts.Node, inside: boolean): void => {
    const here =
      inside ||
      (ts.isPropertyAssignment(node) &&
        ts.isStringLiteralLike(node.name) &&
        node.name.text === step)
    if (
      here &&
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'recover'
    )
      out.push(
        `${node.expression.expression.getText(file.source)}.recover(${node.arguments
          .map((argument) => argument.getText(file.source).replace(/\s+/g, ''))
          .join(',')})`,
      )
    ts.forEachChild(node, (child) => visit(child, here))
  }
  visit(file.source, false)
  return out
}

describe('RFC-724 P1 —— source-control reaches task-execution only through its designated adapter', () => {
  test('corpus floor: the scan reads the whole source-control tree', () => {
    expect(SOURCE_CONTROL.length).toBeGreaterThanOrEqual(200)
  })

  // RFC-725: the type-only required-SPI adapter (the mirror lookup of the stale-preparation reclaim) left with the reclaim,
  // which source-control now performs itself — no edge into task-execution remains.
  test('no source-control file reaches task-execution', () => {
    expect(SOURCE_CONTROL.flatMap(taskExecutionEdges).sort()).toEqual([])
  })

  test('no source-control code names the terminal-maintenance claim, the lease or the final stamp', () => {
    expect(SOURCE_CONTROL.flatMap(claimVocabulary)).toEqual([])
  })

  test('negative controls: a public import, a value import and the claim vocabulary are all seen', () => {
    const probe = parseUnit(
      resolve(MODULES, 'source-control', 'application', 'ports', 'probe.ts'),
      [
        "import type { RecoverableTerminalMaintenanceClaim } from '@/modules/task-execution/public/participants'",
        "import { WORKSPACE_PRUNING_LEASE_MS } from '../../../task-execution/domain/taskWorkspacePrunePlan'",
        "export type { X } from '@/modules/task-execution/application/ports/taskWorkspacePrune'",
        "import type { Y } from '@/modules/source-control/public/types'",
        "const plan = { v: 1, kind: 'iso-container', taskId: 't' }",
        '// workspacePruningAt in a comment is not code',
        'async function finishClaimedWorkspace(store: { finalizeWorkspace(id: string): Promise<boolean> }) {',
        "  return store.claimWorkspace('t', WORKSPACE_PRUNING_LEASE_MS) && plan.kind === 'db-finalized'",
        '}',
      ].join('\n'),
    )
    expect(taskExecutionEdges(probe)).toEqual([
      'application/ports/probe.ts -> task-execution/public/participants (type)',
      'application/ports/probe.ts -> task-execution/domain/taskWorkspacePrunePlan (value)',
      'application/ports/probe.ts -> task-execution/application/ports/taskWorkspacePrune (type)',
    ])
    expect(claimVocabulary(probe)).toEqual([
      'application/ports/probe.ts:RecoverableTerminalMaintenanceClaim',
      'application/ports/probe.ts:WORKSPACE_PRUNING_LEASE_MS',
      "application/ports/probe.ts:'iso-container'",
      'application/ports/probe.ts:finishClaimedWorkspace',
      'application/ports/probe.ts:claimWorkspace',
      'application/ports/probe.ts:WORKSPACE_PRUNING_LEASE_MS',
      "application/ports/probe.ts:'db-finalized'",
    ])
  })
})

describe('RFC-724 P2 —— the protocol and its jobs are task-execution application', () => {
  test('the protocol steps are declared in task-execution application/taskWorkspacePrune.ts and nowhere in source-control', () => {
    const protocol = declaredFunctions(
      moduleFile('task-execution/application/taskWorkspacePrune.ts'),
    )
    for (const step of [...PROTOCOL, 'recover', 'createTaskWorkspacePruneCommand'])
      expect(protocol, step).toContain(step)
    expect(
      SOURCE_CONTROL.flatMap((file) =>
        declaredFunctions(file)
          .filter((name) => PROTOCOL.includes(name))
          .map((name) => `${slash(relative(MODULES, file.path))}:${name}`),
      ),
    ).toEqual([])
  })

  test('task-execution owns the worktreeGc / workspaceRecovery handlers; bootstrap takes no source-control handler', () => {
    expect(declaredFunctions(moduleFile('task-execution/application/maintenanceJobs.ts'))).toEqual(
      expect.arrayContaining(['worktreeGc', 'workspaceRecovery']),
    )
    const bindings = readFileSync(resolve(SRC, 'bootstrap', 'maintenanceJobBindings.ts'), 'utf8')
    expect(bindings).not.toMatch(/createSourceControlMaintenanceJobHandlers/)
  })

  test("source-control's maintenance command takes only the anchor query and its three-phase filesystem", () => {
    expect(
      functionInputKeys(
        moduleFile('source-control/application/workspaceMaintenance.ts'),
        'createWorkspaceMaintenanceCommand',
      ),
    ).toEqual(['anchors', 'filesystem'])
    const ports = moduleFile('source-control/application/ports/workspaceMaintenance.ts')
    expect(declaredMembers(ports, 'WorkspaceMaintenanceFilesystem')).toEqual([
      'isMaterializingTask',
      'listScratchDirectories',
      'listWorktreeLeaves',
      'removeAgedPath',
      'runPartialCloneGc',
    ])
    expect(declaredMembers(ports, 'WorkspaceAnchorQueries')).toEqual(['anchoredTaskIds'])
    expect(declaredMembers(ports, 'TaskWorkspaceReclamationParticipant')).toEqual([
      'exists',
      'listIsoTaskIds',
      'removeWorkspace',
      'removeIsoContainer',
      'isMerged',
    ])
    const commands = moduleFile('source-control/public/commands.ts')
    expect(declaredMembers(commands, 'WorkspaceMaintenanceCommand')).toEqual(['runGcPhase'])
    expect(commands.source.getFullText()).toContain(
      "type WorkspaceGcPhase = 'scratch' | 'orphan' | 'partial'",
    )
  })

  test("the daemon's boot recovery step takes over every webhook-terminal claim through the reclamation", () => {
    const application = readUnit(resolve(SRC, 'bootstrap', 'daemonApplication.ts'))
    expect(bootStepRecoverArguments(application, 'workspace-maintenance-recovery')).toEqual([
      "workspaceMaintenance.recover({activeTaskIds:[],webhookClaims:'all',})",
    ])
    expect(application.source.getFullText()).toContain(
      'const workspaceMaintenance = composeTaskWorkspacePruneCommand({',
    )
    const probe = parseUnit(
      resolve(SRC, 'bootstrap', 'probe.ts'),
      "const steps = { 'workspace-maintenance-recovery': async () => { await other.recover({ activeTaskIds: [], webhookClaims: 'stale' }) }, 'x': async () => { await workspaceMaintenance.recover({}) } }",
    )
    expect(bootStepRecoverArguments(probe, 'workspace-maintenance-recovery')).toEqual([
      "other.recover({activeTaskIds:[],webhookClaims:'stale'})",
    ])
  })

  // Implementation gate N1: the lifecycle consumer's nudge (`task-workspace-prune-nudge`) is one of the rebound
  // finalization triggers; a no-op binding was caught by no test.
  test("the session's prune nudge finalizes through the task-execution command unless the task is still active", () => {
    const session = readUnit(resolve(SRC, 'bootstrap', 'daemonSession.ts'))
    expect(methodStatements(session, 'nudgeWorkspacePrune')).toEqual([
      'if(runtime.taskExecutionModules.isTaskActive(taskId))return',
      'awaitruntime.workspaceMaintenance.finalizeClaimedWorkspace(taskId)',
    ])
    // Negative controls: a no-op binding, and the inverted single statement that a whitespace-compacted body would hide.
    const probe = parseUnit(
      resolve(SRC, 'bootstrap', 'probe.ts'),
      'const a = { async nudgeWorkspacePrune(taskId) { return } }\n' +
        'const b = { async inverted(taskId) { if (runtime.taskExecutionModules.isTaskActive(taskId)) return await runtime.workspaceMaintenance.finalizeClaimedWorkspace(taskId) } }',
    )
    expect(methodStatements(probe, 'nudgeWorkspacePrune')).toEqual(['return'])
    expect(methodStatements(probe, 'inverted')).toEqual([
      'if(runtime.taskExecutionModules.isTaskActive(taskId))returnawaitruntime.workspaceMaintenance.finalizeClaimedWorkspace(taskId)',
    ])
    expect(methodStatements(probe, 'missing')).toBeNull()
  })

  test('negative controls: an extra claim port, a stray protocol step and a missing member are all seen', () => {
    const probe = parseUnit(
      resolve(MODULES, 'source-control', 'application', 'probe.ts'),
      [
        'interface WorkspaceMaintenanceFilesystem { isMaterializingTask(): boolean; removeWorkspace(): void }',
        'type WorkspaceAnchorQueries = { anchoredTaskIds(): void; listRecoverable(): void }',
        'export function createWorkspaceMaintenanceCommand(input: { anchors: unknown; filesystem: unknown; terminalMaintenance: unknown }) {',
        '  return { async recover() {} }',
        '}',
        'function resumeClaim() {}',
      ].join('\n'),
    )
    expect(functionInputKeys(probe, 'createWorkspaceMaintenanceCommand')).toEqual([
      'anchors',
      'filesystem',
      'terminalMaintenance',
    ])
    expect(declaredMembers(probe, 'WorkspaceMaintenanceFilesystem')).toEqual([
      'isMaterializingTask',
      'removeWorkspace',
    ])
    expect(declaredMembers(probe, 'WorkspaceAnchorQueries')).toEqual([
      'anchoredTaskIds',
      'listRecoverable',
    ])
    expect(declaredMembers(probe, 'Missing')).toBeNull()
    expect(declaredFunctions(probe)).toEqual([
      'createWorkspaceMaintenanceCommand',
      'recover',
      'resumeClaim',
    ])
  })
})
