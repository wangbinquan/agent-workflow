// RFC-726 (RFC-294 W5 step two, lower half, one) — exit rules T1 / T2 of the workspace and repository reference brand.
// RFC-727 (lower half, two) extends them to the isolation family, the materialized space and the engine's handles and
// mounts (task-execution `application/ports`), and drops the edges the branded engine state removed.
//
// Why this guard exists: source-control's public members took workspace and repository references as bare `string`s, so
// any module could hand a plain path in as a reference (or forge one by string arithmetic) and every behaviour test stayed
// green — the bytes are the same either way. The brand is type-only, so nothing at runtime notices it coming back.
//
// T1 (census): every member of source-control's public surface (`public/{types,participants,queries,commands}.ts`) whose
//     name says it carries a workspace or repository reference — and every member the named list below says carries one
//     under another name (`exists(path)`, `ws`, a returned reference) — is typed with `WorkspaceRef` / `RepositoryRef`:
//     each member of its printed union is a brand, `""` or `null` (so `WorkspaceRef | string` is bare). The exact deferred
//     list below is the exception (each entry names its destination). A deferred entry that is gone or branded fails too,
//     so the list only shrinks; a named member the census no longer reaches fails as well.
// T2 (minting): outside source-control, production code mints a reference only in the files listed below, each with what
//     it uses: a type assertion whose type names a brand anywhere in it (`as WorkspaceRef | ''`) or a record whose fields
//     carry one (`as DeleteWorktreeTarget[]`), a `sql<…>` projection typed with one, or a call of one of the codec's
//     minting functions or any other reference to one (`.map(boundWorkspaceRef)`, a re-export) — under whatever name the
//     file imports it as. The branded records are an explicit list, kept equal to the records the corpus declares.
// Every detector is fed negative controls.
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import ts from 'typescript'

import { repoTsFiles } from './census'

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..', '..')
const BACKEND = resolve(REPO_ROOT, 'packages', 'backend')
const SRC = resolve(BACKEND, 'src')
const PUBLIC = ['types', 'participants', 'queries', 'commands'].map((name) =>
  resolve(SRC, 'modules', 'source-control', 'public', `${name}.ts`),
)
/** RFC-727: the engine's isolation handles and repository mount, declared in task-execution's ports. */
const ENGINE_STATE = ['isolationHandle', 'taskEngineMount'].map((name) =>
  resolve(SRC, 'modules', 'task-execution', 'application', 'ports', `${name}.ts`),
)
const slash = (path: string) => path.split('\\').join('/')
const srcPath = (path: string) => slash(relative(SRC, path))

// ---------------------------------------------------------------------------------------------------------------- T1

/** Member and parameter names that say a value is a workspace or repository reference. */
export const REFERENCE_NAME =
  /^(workspaceRef|repositoryRef|worktreePath|repoPath|workspacePath|baselineRepoPath|sourceRepoPath|currentWorkspacePath|caseRoot|overlayRoot|checkpointRoot|persistedWorkspaceRef|resolveWorkspaceRef|isolationRef|canonicalRef|containerRef|workspaceReference|baselineReference|storageRootReference|canonWorktreePath|isoWorktreePath|containerPath|ownedRoot)$/

/**
 * Members whose names do not say they carry a reference but do, by census key: the census records each (a returned
 * reference with its awaited type) and must reach it. `CandidateDeliveryParticipant.stage=>.ws` is
 * `StageCandidateTreeResult.ws`, which the public surface reaches only as the delivery participant's staging result.
 */
export const UNNAMED_REFERENCES: readonly string[] = [
  'TaskWorkspaceReclamationParticipant.exists(path)',
  'CandidateDeliveryParticipant.stage=>.ws',
  'WorkspaceLocations.reference=>',
  'RepositoryWorkspaceReadQueries.isolationRoot=>',
  'WorkspaceMaintenanceFilesystem.listScratchDirectories=>.path',
  'WorkspaceMaintenanceFilesystem.listWorktreeLeaves=>.path',
  'WorkspaceMaintenanceFilesystem.removeAgedPath(path)',
]

/** Bare-string members the census accepts, each with the step that brands it. */
export const DEFERRED: Readonly<Record<string, string>> = {
  // Development automation's three participants and the conflict merge's workspace effects (W5 step three).
  'EmployeeCaseWorkspaceParticipant.materialize(input).caseRoot': 'W5 step three',
  'EmployeeCaseWorkspaceParticipant.materialize(input).baselineRepoPath': 'W5 step three',
  'EmployeeCaseWorkspaceParticipant.materialize=>.workspacePath': 'W5 step three',
  'EmployeeCaseWorkspaceParticipant.rematerialize(input).caseRoot': 'W5 step three',
  'EmployeeCaseWorkspaceParticipant.rematerialize(input).baselineRepoPath': 'W5 step three',
  'EmployeeCaseWorkspaceParticipant.rematerialize(input).currentWorkspacePath': 'W5 step three',
  'EmployeeCaseWorkspaceParticipant.rematerialize=>.workspacePath': 'W5 step three',
  'EmployeeCaseWorkspaceParticipant.fetchRemoteHead(input).baselineRepoPath': 'W5 step three',
  'EmployeeCaseWorkspaceParticipant.checkpoint(input).workspacePath': 'W5 step three',
  'EmployeeCaseWorkspaceParticipant.checkpoint(input).checkpointRoot': 'W5 step three',
  'EmployeeCaseWorkspaceParticipant.restore(input).caseRoot': 'W5 step three',
  'EmployeeCaseWorkspaceParticipant.restore(input).baselineRepoPath': 'W5 step three',
  'EmployeeCaseWorkspaceParticipant.restore(input).checkpointRoot': 'W5 step three',
  'EmployeeCaseWorkspaceParticipant.restore=>.workspacePath': 'W5 step three',
  'EmployeeCaseWorkspaceParticipant.discard(caseRoot)': 'W5 step three',
  'EmployeeCaseWorkspaceParticipant.resolveBaseline(input).baselineRepoPath': 'W5 step three',
  'EmployeeCaseWorkspaceParticipant.importCommit(input).baselineRepoPath': 'W5 step three',
  'EmployeeCaseWorkspaceParticipant.importCommit(input).sourceRepoPath': 'W5 step three',
  'ChangeCandidateParticipant.derive(input).baselineRepoPath': 'W5 step three',
  'ChangeCandidateParticipant.derive(input).overlayRoot': 'W5 step three',
  'CandidateDeliveryParticipant.stage(input).baselineRepoPath': 'W5 step three',
  'CandidateDeliveryParticipant.stage(input).overlayRoot': 'W5 step three',
  'CandidateDeliveryParticipant.commit(input).baselineRepoPath': 'W5 step three',
  'CandidateDeliveryParticipant.commit(input).overlayRoot': 'W5 step three',
  'CandidateDeliveryParticipant.push(input).baselineRepoPath': 'W5 step three',
  'ConflictMergeWorkspaceEffects.allocate(storageRootReference)': 'W5 step three',
  'ConflictMergeWorkspaceEffects.allocate(baselineReference)': 'W5 step three',
  'ConflictMergeWorkspaceEffects.cloneBaseline(workspaceReference)': 'W5 step three',
  'ConflictMergeWorkspaceEffects.cloneBaseline(baselineReference)': 'W5 step three',
  'ConflictMergeWorkspaceEffects.run(workspaceReference)': 'W5 step three',
  'ConflictMergeWorkspaceEffects.installPlatformExclude(workspaceReference)': 'W5 step three',
  'ConflictMergeWorkspaceEffects.readConflictFile(workspaceReference)': 'W5 step three',
  'ConflictMergeWorkspaceEffects.mergeHeadExists(workspaceReference)': 'W5 step three',
  'ConflictMergeWorkspaceEffects.discard(workspaceReference)': 'W5 step three',
  // The commit&push meta is a shared DTO (`CommitPushMeta.repoPath`, a display value the task REST output carries).
  'WorkspaceChangePublicationResult.meta.repoPath': 'not a reference: the shared task DTO',
}

interface CensusEntry {
  readonly key: string
  readonly type: string
}

/**
 * What a branded entry's printed union may hold: a brand, the stored spelling of an unbound reference, `null`, or
 * `undefined` (an optional member — RFC-727: `IsolationRestoreInput.workspaceRef`, `WorkspaceCleanupFailure.repoPath`).
 */
const BRANDED_MEMBERS = new Set(['WorkspaceRef', 'RepositoryRef', '""', 'null', 'undefined'])

/** The top-level members of a printed union type (`"" | Promise<A | B>` is `""` and `Promise<A | B>`). */
export function printedUnionMembers(printed: string): string[] {
  const members: string[] = []
  let depth = 0
  let start = 0
  let quote: string | null = null
  for (let index = 0; index < printed.length; index++) {
    const char = printed[index]!
    if (quote !== null) {
      if (char === '\\') index++
      else if (char === quote) quote = null
      continue
    }
    if (char === '"' || char === "'" || char === '`') quote = char
    else if (char === '<' || char === '(' || char === '[' || char === '{') depth++
    else if (char === ')' || char === ']' || char === '}') depth--
    else if (char === '>' && printed[index - 1] !== '=') depth--
    else if (char === '|' && depth === 0) {
      members.push(printed.slice(start, index).trim())
      start = index + 1
    }
  }
  members.push(printed.slice(start).trim())
  return members
}

/** The members that make a printed union a reference at all. */
const BRANDS_PRINTED = new Set(['WorkspaceRef', 'RepositoryRef'])

/**
 * Branded, structurally: every member of the printed union is a brand, `""`, `null` or `undefined`, and at least one is a
 * brand (`WorkspaceRef | string` is not; RFC-727 implementation gate N4: neither is `"" | null` or `null | undefined`).
 */
const isBranded = (printed: string): boolean => {
  const members = printedUnionMembers(printed)
  return (
    members.every((member) => BRANDED_MEMBERS.has(member)) &&
    members.some((member) => BRANDS_PRINTED.has(member))
  )
}

const CONTAINERS = new Set([
  'Promise',
  'Array',
  'ReadonlyArray',
  'Map',
  'ReadonlyMap',
  'Set',
  'ReadonlySet',
  'Record',
])

/**
 * Walks the reference-carrying members reachable from a program's given entry files' exports: those whose names say so
 * and the `unnamed` keys (a returned one is recorded with its awaited type).
 */
export function referenceCensus(
  program: ts.Program,
  entries: readonly string[],
  unnamed: readonly string[] = UNNAMED_REFERENCES,
): CensusEntry[] {
  const checker = program.getTypeChecker()
  const listed = new Set(unnamed)
  const found = new Map<string, CensusEntry>()
  const visited = new Set<ts.Type>()
  // Only declared interfaces, classes and type aliases name a path segment (a method's function type does not).
  const named = (type: ts.Type): string | null => {
    if (type.aliasSymbol !== undefined) return type.aliasSymbol.getName()
    const symbol = type.getSymbol()
    if (symbol === undefined || !(symbol.flags & (ts.SymbolFlags.Interface | ts.SymbolFlags.Class)))
      return null
    return symbol.getName()
  }
  const carries = (key: string, name: string) => REFERENCE_NAME.test(name) || listed.has(key)
  const record = (key: string, type: ts.Type) => {
    if (!found.has(key))
      found.set(key, {
        key,
        type: checker.typeToString(type, undefined, ts.TypeFormatFlags.NoTruncation),
      })
  }
  const walk = (type: ts.Type, path: string, depth: number): void => {
    if (depth > 8) return
    if (type.isUnion() || type.isIntersection()) {
      for (const member of type.types) walk(member, path, depth)
      return
    }
    if (!(type.flags & ts.TypeFlags.Object)) return
    const symbolName = type.getSymbol()?.getName() ?? ''
    if (CONTAINERS.has(symbolName)) {
      for (const argument of checker.getTypeArguments(type as ts.TypeReference) ?? [])
        walk(argument, path, depth + 1)
      return
    }
    const own = named(type)
    const base = own ?? path
    if (visited.has(type)) return
    visited.add(type)
    for (const signature of type.getCallSignatures()) {
      for (const parameter of signature.getParameters()) {
        const parameterType = checker.getTypeOfSymbol(parameter)
        const key = `${base}(${parameter.getName()})`
        if (carries(key, parameter.getName())) record(key, parameterType)
        walk(parameterType, key, depth + 1)
      }
      const returnKey = `${base}=>`
      const returnType = signature.getReturnType()
      if (listed.has(returnKey)) record(returnKey, checker.getAwaitedType(returnType) ?? returnType)
      walk(returnType, returnKey, depth + 1)
    }
    for (const property of type.getProperties()) {
      const declaration = property.valueDeclaration ?? property.declarations?.[0]
      if (declaration === undefined) continue
      if (declaration.getSourceFile().fileName.includes('node_modules')) continue
      const propertyType = checker.getTypeOfSymbolAtLocation(property, declaration)
      const key = `${base}.${property.getName()}`
      if (carries(key, property.getName())) record(key, propertyType)
      walk(propertyType, key, depth + 1)
    }
    visited.delete(type)
  }
  for (const entry of entries) {
    const source = program.getSourceFile(entry)
    const moduleSymbol = source === undefined ? undefined : checker.getSymbolAtLocation(source)
    if (moduleSymbol === undefined) throw new Error(`rfc726 census: no module ${entry}`)
    for (const exported of checker.getExportsOfModule(moduleSymbol)) {
      const target =
        exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported
      const declaration = target.declarations?.[0]
      if (declaration === undefined) continue
      const type =
        target.flags & (ts.SymbolFlags.Interface | ts.SymbolFlags.TypeAlias | ts.SymbolFlags.Class)
          ? checker.getDeclaredTypeOfSymbol(target)
          : checker.getTypeOfSymbolAtLocation(target, declaration)
      walk(type, exported.getName(), 0)
    }
  }
  return [...found.values()].sort((left, right) => left.key.localeCompare(right.key))
}

/**
 * T1 — reference members typed as anything but a brand outside the deferred list, deferred entries gone stale, and named
 * members the census no longer reaches.
 */
export function censusViolations(
  census: readonly CensusEntry[],
  deferred: Readonly<Record<string, string>>,
  unnamed: readonly string[] = [],
): string[] {
  const reached = new Set(census.map((entry) => entry.key))
  const bare = new Map(census.filter((entry) => !isBranded(entry.type)).map((e) => [e.key, e]))
  const violations: string[] = []
  for (const [key, entry] of bare)
    if (!(key in deferred)) violations.push(`bare: ${key}: ${entry.type}`)
  for (const key of Object.keys(deferred))
    if (!bare.has(key)) violations.push(`stale deferral: ${key}`)
  for (const key of unnamed) if (!reached.has(key)) violations.push(`unreached: ${key}`)
  return violations.sort()
}

function programFor(rootNames: readonly string[], host?: ts.CompilerHost): ts.Program {
  const config = ts.readConfigFile(resolve(BACKEND, 'tsconfig.json'), ts.sys.readFile)
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, BACKEND)
  return ts.createProgram({
    rootNames: [...rootNames],
    options: { ...parsed.options, noEmit: true, incremental: false },
    ...(host === undefined ? {} : { host }),
  })
}

// ---------------------------------------------------------------------------------------------------------------- T2

const BRANDS = ['WorkspaceRef', 'RepositoryRef'] as const
type Brand = (typeof BRANDS)[number]

/** The codec's minting functions (`workspaceRefOrNull` only re-spells a branded value and mints nothing). */
const MINTS = [
  'workspaceRefFromStored',
  'storedWorkspaceRef',
  'storedRepositoryRef',
  'boundWorkspaceRef',
] as const
type MintFunction = (typeof MINTS)[number]

/** What each codec function returns: `typeof` one of them in an assertion's type names that brand. */
const CODEC_RESULTS: Readonly<Record<string, Brand>> = {
  workspaceRefFromStored: 'WorkspaceRef',
  workspaceRefOrNull: 'WorkspaceRef',
  storedWorkspaceRef: 'WorkspaceRef',
  boundWorkspaceRef: 'WorkspaceRef',
  storedRepositoryRef: 'RepositoryRef',
}

/**
 * The records whose fields carry a brand (directly or through another of them): an assertion to one — or to an array of
 * them — brands what it asserts without naming a brand (`parsed.worktrees as DeleteWorktreeTarget[]`). Kept equal to the
 * records the corpus declares (`brandedRecordsIn`), so a new one is listed the day it appears.
 */
export const BRANDED_RECORDS = [
  // source-control's own records (an assertion to one outside the module mints)
  'FusionWorkspacePreparation',
  'RepositoryGitWorkspaceBinding',
  'RepositoryGitWorkspaceScope',
  'StageCandidateTreeResult',
  'StagedCandidateInSession',
  'TaskWorkspaceReclamationMount',
  'TaskWorkspaceReclamationTarget',
  'WorkspaceChangePublicationDeps',
  'WorkspaceUploadBinding',
  // task-execution's records: the stored deletion plan, the rows the row mappers brand and the ports' records
  'CodeWorkspaceRepository',
  'CodeWorkspaceTask',
  'DeleteCleanupPlanV2',
  'DeleteWorktreeTarget',
  'FusionLaunchTaskRow',
  'LifecycleRow',
  'ResumeTask',
  'ReviewTaskSource',
  'TaskCallGraphWorkspace',
  'TaskDeletionWorkspaces',
  'TaskMountReadRow',
  'TaskResumeTaskRow',
  'TaskRollbackRepositorySnapshot',
  'TaskRollbackTargetSnapshot',
  'TaskWorktreeLocation',
  'WorkspaceGcMount',
  'WorkspaceGcTask',
  'WorkspaceTaskRecord',
  'WorkspaceTaskRepositoryRecord',
  'WorkspaceUploadPlan',
  // workspace-insight's readers of the code workspace
  'LoadedTask',
  'ResolvedTask',
  // RFC-727: source-control's isolation port records and the materialized space (its task-execution copy has the same names)
  'CreatedWorktree',
  'HostedGroupPreparationPlan',
  'HostedPreparationPlan',
  'HostedSinglePreparationPlan',
  'IsolationCanonicalRepository',
  'IsolationConflict',
  'IsolationRepository',
  'IsolationRestoreInput',
  'IsolationWorkspace',
  'IsolationWorkspaceBinding',
  'MaterializedRepo',
  'MaterializedSpace',
  'MaterializedSpaceCleanup',
  'ResolvedRepoSource',
  'WorkspaceCleanupFailure',
  'WorkspaceCleanupHookEvent',
  'WorkspaceCleanupReport',
  'WorkspaceMaterializationDependencies',
  'WorktreeCleanupProvenance',
  // RFC-727: task-execution's engine handles, mounts, drive state, rollback target and the ports and records holding them
  'AutoCommitPushPorts',
  'AutoCommitPushRequest',
  'CanonRepo',
  'ChildCallActor',
  'ChildCallFrozenWorkgroup',
  'ChildCallNodeExecutionPorts',
  'ChildCallTaskFacts',
  'ChildCallWorkflowLaunch',
  'ChildCallWorkgroupLaunch',
  'ChildLaunchContext',
  'ChildLaunchRequest',
  'ChildWorkflowLaunchRequest',
  'ChildWorkgroupLaunchRequest',
  'CodeHostNodeExecutionBinding',
  'CommitPushParams',
  'IsoHandle',
  'IsoRepo',
  'IsolationMechanicsPorts',
  'MergeBackConflict',
  'MergeBackResult',
  'MergeConflictPorts',
  'MergeConflictRequest',
  'PlannedNodeRunRollbackTarget',
  'ReadonlyInspectionPorts',
  'RepositoryPreparationOwnership',
  'RollbackTarget',
  'ScriptAttemptArgs',
  'TaskDrivePreparation',
  'TaskEngineDriveSnapshot',
  'TaskEngineMount',
  'TaskEngineRepositorySnapshot',
  'TaskEngineTaskSnapshot',
  'TaskMechanicsState',
  'TaskRouteRollbackTarget',
  'WorkspaceRecord',
  'WrapperBodyMounts',
  'WrapperBodyScopePorts',
  'WrapperWorkspaceEnginePorts',
  // RFC-727: the node-run read records (the port record narrows the stored isolation root), by name — collaboration's
  // dispatch rows pick from them without the root (the census is by name)
  'ClarifyLedgerRunRow',
  'DispatchRunRow',
  'FrontierRunRow',
  'NodeExecutionSnapshot',
  'NodeRunCheckpointSnapshot',
  'NodeRunDispatchFacts',
  'NodeRunFactSnapshot',
  'NodeRunFactsQuery',
  'NodeRunHistoryFactSnapshot',
  'NodeRunRow',
  'OpenDispatchInputs',
  'PreparedRerun',
  'PreparedRerunUpstream',
  'PreparedSibling',
  'ResumeRun',
] as const
type BrandedRecord = (typeof BRANDED_RECORDS)[number]

type Mint =
  | MintFunction
  | `${MintFunction} (reference)`
  | `as ${Brand | BrandedRecord}`
  | `sql<${Brand | BrandedRecord}>`

/**
 * The production files outside source-control that mint, with what they use. Row mappers brand the stored references they
 * read; a `bound*` mint names the invariant that keeps its value bound (RFC-727: the drive's preparation gate, the
 * rollback target's recorded pre-snapshot, the launch's upload rule, collaboration's validated plan); the hosted last
 * hop's decode is removed with the run-family references (RFC-727 design §0 item 8).
 */
export const MINT_SITES: Readonly<Record<string, readonly Mint[]>> = {
  // task-execution row mappers: the task read's projection (every task read's root), the mount rows derived from it, the
  // raw-SQL maintenance rows, the review facts' raw column, and the mount-less surfaces the platform projection hands back
  'modules/task-execution/infrastructure/taskRepositorySql.ts': [
    'sql<WorkspaceRef>',
    'storedWorkspaceRef',
  ],
  'modules/task-execution/infrastructure/taskWorkspaceMaintenanceStore.ts': [
    'workspaceRefFromStored',
    'storedWorkspaceRef',
    'storedRepositoryRef',
  ],
  'modules/task-execution/infrastructure/taskDeletionQueries.ts': ['storedRepositoryRef'],
  'modules/task-execution/infrastructure/taskRollbackQueries.ts': ['storedWorkspaceRef'],
  // RFC-727: a rollback plan's entries are bound — an entry exists only for a mount with a recorded nonempty pre-snapshot,
  // which only a run in the bound workspace wrote (the loaded target keeps the stored spelling)
  'modules/task-execution/infrastructure/taskRollbackCodec.ts': ['boundWorkspaceRef'],
  'modules/task-execution/infrastructure/taskCodeWorkspaceQueries.ts': ['storedWorkspaceRef'],
  'modules/task-execution/infrastructure/taskExecutionReadModels.ts': ['storedWorkspaceRef'],
  'modules/task-execution/infrastructure/reviewRuns.ts': ['storedWorkspaceRef'],
  // the one task-execution derivation of a mount's reference
  'modules/task-execution/domain/taskMountPath.ts': ['as WorkspaceRef'],
  // the boot recovery's decoder of the stored deletion plan (a JSON column that only ever holds bound targets)
  'modules/task-execution/infrastructure/taskDeleteRecovery.ts': ['as DeleteWorktreeTarget'],
  // RFC-727: the node run's stored isolation root, decoded where the node-run ports are implemented
  'modules/task-execution/infrastructure/nodeRunSnapshot.ts': ['workspaceRefFromStored'],
  'modules/task-execution/infrastructure/nodeRunQueries.ts': [
    'workspaceRefFromStored (reference)',
    'as NodeRunFactSnapshot',
    'as NodeRunHistoryFactSnapshot',
  ],
  // RFC-727: the engine's task root and mount worktrees, bound where the drive loads them (a drive runs only after its
  // repository preparation answered `ready`) and where a mount-less task's one mount is synthesized; the mounts'
  // repository references in the stored spelling
  'modules/task-execution/infrastructure/taskEngineApplicationPersistence.ts': [
    'boundWorkspaceRef',
    'storedRepositoryRef',
  ],
  'modules/task-execution/infrastructure/taskRepositorySurface.ts': [
    'boundWorkspaceRef',
    'storedRepositoryRef',
  ],
  // readers of the task detail DTO (shared type) and the legacy mount-less surface (platform projection)
  'modules/task-execution/application/taskRoutes/taskRouteQueries.ts': ['workspaceRefFromStored'],
  'modules/task-execution/application/worktreeResumePreflight.ts': ['workspaceRefFromStored'],
  'modules/task-execution/application/taskDeletion.ts': [
    'storedWorkspaceRef',
    'storedRepositoryRef',
  ],
  'modules/workspace-insight/application/changeNarrative.ts': ['workspaceRefFromStored'],
  // the hosted last hop: the run-family ports do not carry the brand yet (removed with them, the next step)
  'modules/task-execution/infrastructure/crewstation/hostedVolumeLocation.ts': [
    'workspaceRefFromStored',
  ],
  // bound by the launch's upload rule: uploads run only without an early error and never with a deferred preparation
  'modules/task-execution/infrastructure/taskWorkspaceUploads.ts': ['boundWorkspaceRef'],
  // a stored decode: collaboration holds no source-control types; its validated rollback plan (which refuses an unbound
  // target) is decoded where bootstrap binds it
  'bootstrap/crossContextClosure.ts': ['boundWorkspaceRef'],
}

interface Unit {
  readonly path: string
  readonly source: ts.SourceFile
}
const parseUnit = (path: string, text: string): Unit => ({
  path,
  source: ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true),
})

const rightmost = (name: ts.EntityName): string =>
  ts.isIdentifier(name) ? name.text : name.right.text

/**
 * What a unit's names stand for: a brand, a codec function or a branded record, under its own name or under the name the
 * unit imports it as (`import { boundWorkspaceRef as asRef }`, `import type { WorkspaceRef as Ref }`).
 */
function bindingsOf(source: ts.SourceFile, records: readonly string[]): Map<string, string> {
  const known = new Set<string>([...BRANDS, ...Object.keys(CODEC_RESULTS), ...records])
  const bindings = new Map([...known].map((name) => [name, name]))
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement)) continue
    const imports = statement.importClause?.namedBindings
    if (imports === undefined || !ts.isNamedImports(imports)) continue
    for (const element of imports.elements)
      if (element.propertyName !== undefined && known.has(element.propertyName.text))
        bindings.set(element.name.text, element.propertyName.text)
  }
  return bindings
}

/** The brands and branded records a type names anywhere in it (`typeof` a codec function names its brand). */
function brandsNamed(type: ts.TypeNode, bindings: ReadonlyMap<string, string>): string[] {
  const named = new Set<string>()
  const visit = (node: ts.Node): void => {
    const name = ts.isTypeReferenceNode(node)
      ? rightmost(node.typeName)
      : ts.isTypeQueryNode(node)
        ? rightmost(node.exprName)
        : ts.isImportTypeNode(node) && node.qualifier !== undefined
          ? rightmost(node.qualifier)
          : null
    const canonical = name === null ? undefined : bindings.get(name)
    if (canonical !== undefined) named.add(CODEC_RESULTS[canonical] ?? canonical)
    ts.forEachChild(node, visit)
  }
  visit(type)
  return [...named].sort()
}

/** Declarations whose name merely spells a codec function (`{ boundWorkspaceRef: 1 }`) rather than refer to it. */
const DECLARATION_KINDS = new Set([
  ts.SyntaxKind.VariableDeclaration,
  ts.SyntaxKind.FunctionDeclaration,
  ts.SyntaxKind.Parameter,
  ts.SyntaxKind.PropertyDeclaration,
  ts.SyntaxKind.PropertySignature,
  ts.SyntaxKind.PropertyAssignment,
  ts.SyntaxKind.MethodDeclaration,
  ts.SyntaxKind.MethodSignature,
  ts.SyntaxKind.BindingElement,
  ts.SyntaxKind.GetAccessor,
  ts.SyntaxKind.SetAccessor,
  ts.SyntaxKind.EnumMember,
])

/** The codec minting function an identifier refers to, by the unit's bindings (`null` for any other identifier). */
function codecReferenced(
  node: ts.Identifier,
  bindings: ReadonlyMap<string, string>,
): MintFunction | null {
  const parent = node.parent
  if (ts.isImportSpecifier(parent) || ts.isImportClause(parent) || ts.isNamespaceImport(parent))
    return null
  if (DECLARATION_KINDS.has(parent.kind) && (parent as ts.NamedDeclaration).name === node)
    return null
  // `types.boundWorkspaceRef` names the codec's own function; an imported alias binds only as an identifier of its own.
  const canonical =
    ts.isPropertyAccessExpression(parent) && parent.name === node
      ? node.text
      : bindings.get(node.text)
  return canonical !== undefined && (MINTS as readonly string[]).includes(canonical)
    ? (canonical as MintFunction)
    : null
}

/** Whether an identifier (or the property access it names) is what a call calls, through any parentheses. */
function isCalled(node: ts.Identifier): boolean {
  let callee: ts.Node =
    ts.isPropertyAccessExpression(node.parent) && node.parent.name === node ? node.parent : node
  while (ts.isParenthesizedExpression(callee.parent)) callee = callee.parent
  return ts.isCallExpression(callee.parent) && callee.parent.expression === callee
}

/** T2 — every mint in a unit (`<file>: <mint>`): an assertion, a typed projection, a codec call or other reference. */
export function mintsIn(unit: Unit, records: readonly string[] = BRANDED_RECORDS): string[] {
  const hits: string[] = []
  const file = srcPath(unit.path)
  const bindings = bindingsOf(unit.source, records)
  const visit = (node: ts.Node): void => {
    // An assertion whose type names a brand or a branded record anywhere in it brands what it asserts.
    if (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node))
      for (const name of brandsNamed(node.type, bindings)) hits.push(`${file}: as ${name}`)
    // A projection typed `sql<…WorkspaceRef…>` brands what the driver returns.
    const target = ts.isTaggedTemplateExpression(node)
      ? node.tag
      : ts.isCallExpression(node)
        ? node.expression
        : null
    if (target !== null && ts.isIdentifier(target) && target.text === 'sql')
      for (const argument of (node as ts.TaggedTemplateExpression | ts.CallExpression)
        .typeArguments ?? [])
        for (const name of brandsNamed(argument, bindings)) hits.push(`${file}: sql<${name}>`)
    // Types name a codec function only through `typeof` (read above). A value reference mints when it is called and hands
    // the codec on otherwise (`.map(boundWorkspaceRef)`, a re-export, an assignment).
    if (ts.isTypeNode(node)) return
    if (ts.isIdentifier(node)) {
      const codec = codecReferenced(node, bindings)
      if (codec !== null)
        hits.push(isCalled(node) ? `${file}: ${codec}` : `${file}: ${codec} (reference)`)
    }
    ts.forEachChild(node, visit)
  }
  visit(unit.source)
  return hits
}

/** T2 — mints outside source-control that the list does not allow, and listed sites that no longer mint. */
export function mintViolations(
  units: readonly Unit[],
  allowed: Readonly<Record<string, readonly string[]>>,
  records: readonly string[] = BRANDED_RECORDS,
): string[] {
  const violations = new Set<string>()
  const used = new Map<string, Set<string>>()
  for (const unit of units) {
    const file = srcPath(unit.path)
    if (file.startsWith('modules/source-control/')) continue
    for (const hit of mintsIn(unit, records)) {
      const mint = hit.slice(file.length + 2)
      if (!(allowed[file] ?? []).includes(mint)) violations.add(`unlisted mint: ${hit}`)
      ;(used.get(file) ?? used.set(file, new Set()).get(file)!).add(mint)
    }
  }
  for (const [file, mints] of Object.entries(allowed))
    for (const mint of mints)
      if (!used.get(file)?.has(mint)) violations.add(`stale mint site: ${file}: ${mint}`)
  return [...violations].sort()
}

/**
 * The records the corpus declares whose fields carry a brand, directly or through another of them: an interface's property
 * signatures and heritage, a type alias's type. Members that are functions or methods do not carry one.
 */
export function brandedRecordsIn(units: readonly Unit[]): string[] {
  const declarations: { readonly name: string; readonly names: readonly string[] }[] = []
  const namesIn = (node: ts.Node, out: string[]): void => {
    if (
      ts.isFunctionTypeNode(node) ||
      ts.isConstructorTypeNode(node) ||
      ts.isMethodSignature(node) ||
      ts.isCallSignatureDeclaration(node) ||
      ts.isConstructSignatureDeclaration(node)
    )
      return
    if (ts.isTypeReferenceNode(node)) out.push(rightmost(node.typeName))
    else if (ts.isExpressionWithTypeArguments(node) && ts.isIdentifier(node.expression))
      out.push(node.expression.text)
    ts.forEachChild(node, (child) => namesIn(child, out))
  }
  for (const unit of units) {
    const visit = (node: ts.Node): void => {
      if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) {
        const names: string[] = []
        if (ts.isTypeAliasDeclaration(node)) namesIn(node.type, names)
        else
          for (const part of [...(node.heritageClauses ?? []), ...node.members])
            namesIn(part, names)
        declarations.push({ name: node.name.text, names })
      }
      ts.forEachChild(node, visit)
    }
    visit(unit.source)
  }
  const branded = new Set<string>(BRANDS)
  for (let grew = true; grew; ) {
    grew = false
    for (const declaration of declarations)
      if (!branded.has(declaration.name) && declaration.names.some((name) => branded.has(name))) {
        branded.add(declaration.name)
        grew = true
      }
  }
  for (const brand of BRANDS) branded.delete(brand)
  return [...branded].sort()
}

/** T2 — branded records the list misses, and listed records the corpus no longer declares with a brand. */
export function brandedRecordViolations(
  units: readonly Unit[],
  listed: readonly string[],
): string[] {
  const declared = new Set(brandedRecordsIn(units))
  const violations: string[] = []
  for (const name of declared)
    if (!listed.includes(name)) violations.push(`unlisted branded record: ${name}`)
  for (const name of listed)
    if (!declared.has(name)) violations.push(`stale branded record: ${name}`)
  return violations.sort()
}

// ------------------------------------------------------------------------------------------------------------- tests

describe('RFC-726 T1 — source-control public references are branded', () => {
  const census = referenceCensus(programFor([...PUBLIC, ...ENGINE_STATE]), [
    ...PUBLIC,
    ...ENGINE_STATE,
  ])

  test('the census reaches the public surface (corpus floor)', () => {
    expect(census.length).toBeGreaterThanOrEqual(80)
    for (const key of [
      'WorkspaceGitOperations.rollbackToSnapshot(workspaceRef)',
      'WorkspacePresenceQueries.exists(workspaceRef)',
      'RepositoryGitWorkspaceBinding.workspaceRef',
      'RepositoryGitWorkspaceBinding.repositoryRef',
      'TaskDeletionRepositoryParticipant.removeWorktree(input).worktreePath',
      'TaskWorkspaceReclamationTarget.worktreePath',
      'FusionWorkspacePreparation.worktreePath',
      'RepositoryPublicationSession.runNetwork(repoPath)',
      // RFC-727: the isolation family, the materialized space and the engine's handles and mounts
      'IsolationRepository.workspaceRef',
      'IsolationWorkspaceScope.resolveConflict(input).runAgent(workspaceRef)',
      'MaterializedSpace.worktreePath',
      'MaterializedSpaceCleanup.ownedRoot',
      'WorktreeCleanupProvenance.repoPath',
      'IsoHandle.containerPath',
      'IsoRepo.isoWorktreePath',
      'IsoRepo.canonWorktreePath',
      'MergeBackConflict.canonWorktreePath',
      'CanonRepo.worktreePath',
      'TaskEngineMount.worktreePath',
      'TaskEngineMount.repoPath',
    ])
      expect(census.map((entry) => entry.key)).toContain(key)
  })

  test('every reference member is branded or deferred with its step', () => {
    expect(censusViolations(census, DEFERRED, UNNAMED_REFERENCES)).toEqual([])
    for (const [key, step] of Object.entries(DEFERRED)) expect(`${key}: ${step}`).toMatch(/: \S/)
  })

  test('the deferred list is exact: 35 members, counted by destination', () => {
    const byDestination: Record<string, number> = {}
    for (const step of Object.values(DEFERRED)) byDestination[step] = (byDestination[step] ?? 0) + 1
    expect(Object.keys(DEFERRED)).toHaveLength(35)
    expect(byDestination).toEqual({
      'W5 step three': 34,
      'not a reference: the shared task DTO': 1,
    })
  })

  test('negative control: a printed union splits at its top level only', () => {
    expect(
      printedUnionMembers(
        '"" | WorkspaceRef | Promise<A | B> | ((x: string) => void) | { a: "|" }',
      ),
    ).toEqual(['""', 'WorkspaceRef', 'Promise<A | B>', '((x: string) => void)', '{ a: "|" }'])
  })

  test('negative control: bare, half-branded and unnamed reference members, a stale deferral and an unreached name are reported', () => {
    const files = new Map([
      [
        '/rfc726-probe/public.ts',
        "declare const b: unique symbol\nexport type WorkspaceRef = string & { readonly [b]: 'WorkspaceRef' }\n" +
          'export interface Probe {\n  open(workspaceRef: string): void\n  readonly worktreePath: WorkspaceRef\n' +
          '  readonly repoPath: string | null\n  readonly workspacePath: WorkspaceRef | string\n' +
          "  readonly caseRoot: '' | WorkspaceRef | null\n  exists(path: string): boolean\n" +
          '  readonly overlayRoot?: string\n  readonly checkpointRoot?: WorkspaceRef | null\n' +
          "  readonly baselineRepoPath: '' | null\n  readonly sourceRepoPath?: null\n" +
          '  locate(): Promise<WorkspaceRef>\n  root(): Promise<string>\n}\n',
      ],
    ])
    const options: ts.CompilerOptions = {
      strict: true,
      noEmit: true,
      target: ts.ScriptTarget.ES2022,
    }
    const host = ts.createCompilerHost(options)
    const read = host.getSourceFile.bind(host)
    host.getSourceFile = (name, language) =>
      files.has(name) ? ts.createSourceFile(name, files.get(name)!, language) : read(name, language)
    host.fileExists = (name) => files.has(name) || ts.sys.fileExists(name)
    const probe = ts.createProgram({ rootNames: [...files.keys()], options, host })
    const unnamed = ['Probe.exists(path)', 'Probe.locate=>', 'Probe.root=>', 'Probe.renamed(path)']
    const entries = referenceCensus(probe, [...files.keys()], unnamed)
    expect(censusViolations(entries, { 'Probe.retired': 'x' }, unnamed)).toEqual([
      'bare: Probe.baselineRepoPath: "" | null',
      'bare: Probe.exists(path): string',
      'bare: Probe.open(workspaceRef): string',
      'bare: Probe.overlayRoot: string | undefined',
      'bare: Probe.repoPath: string | null',
      'bare: Probe.root=>: string',
      'bare: Probe.sourceRepoPath: null | undefined',
      'bare: Probe.workspacePath: string | WorkspaceRef',
      'stale deferral: Probe.retired',
      'unreached: Probe.renamed(path)',
    ])
  })
})

describe('RFC-726 T2 — references are minted only in source-control and the listed sites', () => {
  const units = repoTsFiles(SRC).map((path) => parseUnit(path, readFileSync(path, 'utf8')))
  const probe = (name: string, text: string) =>
    parseUnit(resolve(SRC, 'modules', 'task-execution', 'application', `${name}.ts`), text)

  test('production corpus floor', () => {
    expect(units.length).toBeGreaterThanOrEqual(3000)
  })

  test('outside source-control, only the 21 listed files mint, with what they use', () => {
    expect(Object.keys(MINT_SITES)).toHaveLength(21)
    expect(mintViolations(units, MINT_SITES)).toEqual([])
  })

  test('the branded records are exactly the records the corpus declares with a brand', () => {
    expect(brandedRecordViolations(units, BRANDED_RECORDS)).toEqual([])
  })

  test('negative control: every minting form in an unlisted file is reported, and a stale site', () => {
    const types = "'@/modules/source-control/public/types'"
    const plan = "'../domain/taskDeleteCleanupPlan'"
    const probes = [
      probe(
        'rfc726Call',
        `import { boundWorkspaceRef } from ${types}\nexport const a = boundWorkspaceRef('/x')\n`,
      ),
      probe(
        'rfc726Cast',
        "export const b = '/y' as WorkspaceRef\nexport const c = <RepositoryRef>'/z'\n",
      ),
      probe('rfc726Union', "export const e = '/u' as WorkspaceRef | ''\n"),
      probe('rfc726NullUnion', 'export const f = (process.env.X || null) as WorkspaceRef | null\n'),
      probe('rfc726Projection', "export const d = sql<WorkspaceRef | ''>`x`\n"),
      probe(
        'rfc726Uncalled',
        `import { boundWorkspaceRef } from ${types}\nexport const g = ['/v'].map(boundWorkspaceRef)\n`,
      ),
      probe('rfc726Reexport', `export { storedRepositoryRef as asStored } from ${types}\n`),
      probe(
        'rfc726AliasCall',
        `import { boundWorkspaceRef as asRef } from ${types}\nexport const h = asRef('/w')\n`,
      ),
      probe(
        'rfc726AliasType',
        `import type { WorkspaceRef as Ref } from ${types}\nexport const j = '/t' as Ref | ''\n`,
      ),
      probe(
        'rfc726Namespace',
        `import * as sc from ${types}\nexport const k = sc.storedWorkspaceRef('/s')\n` +
          "export const l = ['/r'].map(sc.storedRepositoryRef)\n",
      ),
      probe(
        'rfc726Record',
        `import type { DeleteWorktreeTarget } from ${plan}\n` +
          "export const i = JSON.parse('[]') as DeleteWorktreeTarget[]\n",
      ),
      probe(
        'rfc726RecordAlias',
        `import type { DeleteWorktreeTarget as Target } from ${plan}\n` +
          "export const m = JSON.parse('{}') as Target\n",
      ),
      probe(
        'rfc726Typeof',
        `import { boundWorkspaceRef } from ${types}\n` +
          "export const n = '/q' as ReturnType<typeof boundWorkspaceRef>\n",
      ),
      parseUnit(
        resolve(SRC, 'modules', 'source-control', 'application', 'rfc726Probe.ts'),
        "export const d = '/w' as WorkspaceRef\n",
      ),
      // RFC-727: an engine narrowing back to the handle, and a removed edge minting again
      probe('rfc727EngineCast', 'export const o = (handle as IsoHandle).containerPath\n'),
      parseUnit(
        resolve(SRC, 'modules', 'task-execution', 'infrastructure', 'local', 'canonicalDelta.ts'),
        `import { boundWorkspaceRef } from ${types}\nexport const p = boundWorkspaceRef('/m')\n`,
      ),
    ]
    expect(
      mintViolations(probes, {
        'modules/task-execution/application/rfc726Cast.ts': ['as WorkspaceRef'],
        'modules/task-execution/infrastructure/gone.ts': ['storedWorkspaceRef'],
      }),
    ).toEqual([
      'stale mint site: modules/task-execution/infrastructure/gone.ts: storedWorkspaceRef',
      'unlisted mint: modules/task-execution/application/rfc726AliasCall.ts: boundWorkspaceRef',
      'unlisted mint: modules/task-execution/application/rfc726AliasType.ts: as WorkspaceRef',
      'unlisted mint: modules/task-execution/application/rfc726Call.ts: boundWorkspaceRef',
      'unlisted mint: modules/task-execution/application/rfc726Cast.ts: as RepositoryRef',
      'unlisted mint: modules/task-execution/application/rfc726Namespace.ts: storedRepositoryRef (reference)',
      'unlisted mint: modules/task-execution/application/rfc726Namespace.ts: storedWorkspaceRef',
      'unlisted mint: modules/task-execution/application/rfc726NullUnion.ts: as WorkspaceRef',
      'unlisted mint: modules/task-execution/application/rfc726Projection.ts: sql<WorkspaceRef>',
      'unlisted mint: modules/task-execution/application/rfc726Record.ts: as DeleteWorktreeTarget',
      'unlisted mint: modules/task-execution/application/rfc726RecordAlias.ts: as DeleteWorktreeTarget',
      'unlisted mint: modules/task-execution/application/rfc726Reexport.ts: storedRepositoryRef (reference)',
      'unlisted mint: modules/task-execution/application/rfc726Typeof.ts: as WorkspaceRef',
      'unlisted mint: modules/task-execution/application/rfc726Uncalled.ts: boundWorkspaceRef (reference)',
      'unlisted mint: modules/task-execution/application/rfc726Union.ts: as WorkspaceRef',
      'unlisted mint: modules/task-execution/application/rfc727EngineCast.ts: as IsoHandle',
      'unlisted mint: modules/task-execution/infrastructure/local/canonicalDelta.ts: boundWorkspaceRef',
    ])
  })

  test('negative control: what only looks like a mint is not reported', () => {
    const clean = probe(
      'rfc726Clean',
      "import { workspaceRefOrNull, type WorkspaceRef } from '@/modules/source-control/public/types'\n" +
        'export const a: WorkspaceRef | null = workspaceRefOrNull(stored)\n' +
        'export const b = { boundWorkspaceRef: 1, storedWorkspaceRef() {} }\n' +
        'export const c = value as VersionedRepositoryRef\n' +
        'export interface D {\n  readonly worktreePath: WorkspaceRef\n  storedRepositoryRef(): void\n}\n',
    )
    expect(mintsIn(clean)).toEqual([])
  })

  test('negative control: an unlisted branded record and a stale one are reported', () => {
    const records = probe(
      'rfc726Records',
      "export interface ProbeRow {\n  readonly worktreePath: WorkspaceRef | ''\n}\n" +
        'export interface ProbePlan {\n  readonly rows: readonly ProbeRow[]\n}\n' +
        'export interface ProbeChild extends ProbeRow {\n  readonly extra: string\n}\n' +
        'export type ProbeAlias = { readonly repoPath: RepositoryRef } | null\n' +
        'export interface ProbePort {\n  exists(ref: WorkspaceRef): boolean\n' +
        '  readonly locate: (ref: WorkspaceRef) => void\n}\n',
    )
    expect(brandedRecordViolations([records], ['ProbeRow', 'ProbeRetired'])).toEqual([
      'stale branded record: ProbeRetired',
      'unlisted branded record: ProbeAlias',
      'unlisted branded record: ProbeChild',
      'unlisted branded record: ProbePlan',
    ])
  })
})
