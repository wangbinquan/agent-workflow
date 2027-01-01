// RFC-726 (RFC-294 W5 step two, lower half, one) — exit rules T1 / T2 of the workspace and repository reference brand.
// RFC-727 (lower half, two) extends them to the isolation family, the materialized space and the engine's handles and
// mounts (task-execution `application/ports`), and drops the edges the branded engine state removed. RFC-728 (lower half,
// three) adds the run family's ports, the executors' facts ports and the engine's scope root, takes the hosted last hop's
// decode away (the hosted content receivers decode their dialect), and judges records by declaration and by field.
// RFC-729 (W5 step three) brands development automation's three participants and the conflict merge (its participant is
// public now), names development automation's own mints (its scene layout, its stored decodes, the local action scene),
// and adds T3: development automation's ports onto those participants are the participants' own members, not copies.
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
//     The other half (RFC-294 review 2026-12-22, F62): a bare string under any other name. A member that lost its brand
//     together with its name (`filesChanged(root: string)`) is no longer called a reference, so every bare string of the
//     public surface goes by a listed name — a word that spells a location (`path`, `dir`, `root`…) member by member, with
//     what it is relative to; any other word once, in a closed vocabulary.
// T2 (minting): outside source-control, production code mints a reference only in the files listed below, each with what
//     it uses: a type assertion whose type names a brand anywhere in it (`as WorkspaceRef | ''`) or a record whose fields
//     carry one (`as DeleteWorktreeTarget[]`), a `sql<…>` projection typed with one, a brand as another call's type
//     argument (`z.custom<WorkspaceRef>(…)`, RFC-728), or a call of one of the codec's minting functions or any other
//     reference to one (`.map(boundWorkspaceRef)`, a re-export) — under whatever name the file imports it as. The branded
//     records are an explicit list, kept equal to the records the corpus declares; RFC-728: a record counts by declaration
//     (a name resolves through the file's imports) and by field (`as Row['status']` mints nothing when `status` carries
//     no brand); an inline `import('…').WorkspaceRef` names what it imports. A type predicate or an assertion signature
//     (`value is WorkspaceRef`) and an overload whose declared result names a brand mint too: the checker takes their word
//     (review 2026-12-22, F62).
//     T2 is syntactic. It does not see (RFC-728 implementation gate S2, recorded as residuals): a value typed `any` or cast
//     `as never` flowing into a branded position, a type argument inferred from an annotation (`const r: WorkspaceRef =
//     cast(…)`), a branded record as a call's type argument (legitimate instantiations such as `runAssembly<…, IsoHandle>`
//     look the same), and records derived through `Parameters<…>` / `ReturnType<…>`.
// T3 (RFC-729): development automation's ports onto Source Control's participants are `Pick`s of the participants (an
//     intersection of them at most), imported from source-control's public types. A copied shape with method signatures
//     takes a branded participant bivariantly, so a copy written with bare strings drops the brand at the bootstrap seam
//     with nothing for T2 to see.
// Every detector is fed negative controls.
import { describe, expect, test } from 'bun:test'
import { dirname, relative, resolve } from 'node:path'
import ts from 'typescript'

import { backendUnits } from './census'

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..', '..')
const BACKEND = resolve(REPO_ROOT, 'packages', 'backend')
const SRC = resolve(BACKEND, 'src')
const PUBLIC = ['types', 'participants', 'queries', 'commands'].map((name) =>
  resolve(SRC, 'modules', 'source-control', 'public', `${name}.ts`),
)
/**
 * RFC-727: the engine's isolation handles and repository mount, declared in task-execution's ports. RFC-728: the run
 * family's ports, the executors' facts ports and the wrapper body's mounts (the engine's scope root), and the ports whose
 * members are named like references but carry the content receivers' dialect or the execution binding's token.
 */
const ENGINE_STATE = [
  ...[
    'isolationHandle',
    'taskEngineMount',
    'taskAgentRunFamily',
    'taskScriptRunFamily',
    'scriptNodeExecution',
    'agentNodeExecution',
    'childCallNodeExecution',
    'humanGateNodeExecution',
    'taskDeletionContentEffects',
    'mergeConflictResolution',
    'portArtifactContent',
    'portOutputValidation',
    'taskAgentMaterial',
    'executionEffect',
  ].map((name) => resolve(SRC, 'modules', 'task-execution', 'application', 'ports', `${name}.ts`)),
  resolve(SRC, 'modules', 'task-execution', 'engine', 'wrapper', 'wrapperBodyScope.ts'),
]
const slash = (path: string) => path.split('\\').join('/')
const srcPath = (path: string) => slash(relative(SRC, path))

// ---------------------------------------------------------------------------------------------------------------- T1

/** Member and parameter names that say a value is a workspace or repository reference. */
export const REFERENCE_NAME =
  /^(workspaceRef|repositoryRef|worktreePath|repoPath|workspacePath|baselineRepoPath|sourceRepoPath|currentWorkspacePath|caseRoot|overlayRoot|checkpointRoot|persistedWorkspaceRef|resolveWorkspaceRef|isolationRef|canonicalRef|containerRef|workspaceReference|baselineReference|storageRootReference|workspacesRoot|canonWorktreePath|isoWorktreePath|containerPath|ownedRoot|scopeRoot)$/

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
  // RFC-747: what the clean-up finds in a folder or a container
  'TaskDirectory.path',
  'WorkspaceMaintenanceFilesystem.removeAgedPath(path)',
  // RFC-728: the script request's repository worktrees, the run's mount references and the merge agent's working copy
  'TaskScriptRunRequest.repositories.reference',
  'TaskAgentRunScope.taskMountRefs=>',
  'MergeConflictPorts.workspace.resolveIsolatedConflict(input).runAgent(cwd)',
  // RFC-728: the purpose's content dialect, recorded so its classification is explicit; RFC-733: the read fallback, a
  // reference since the review dispatch carries Source Control's
  'TaskAgentRunPurpose.outputWorkspaceRef',
  'PortArtifactReadRequest.fallbackWorkspaceRef',
  // RFC-729: the conflict scene the effects allocate (everything the conflict merge hands on starts from it)
  'ConflictMergeWorkspaceEffects.allocate=>',
]

/** Bare-string members the census accepts, each with the reason (RFC-733: none of them is a reference any more). */
export const DEFERRED: Readonly<Record<string, string>> = {
  // The commit&push meta is a shared DTO (`CommitPushMeta.repoPath`, a display value the task REST output carries).
  'WorkspaceChangePublicationResult.meta.repoPath': 'not a reference: the shared task DTO',
  // RFC-728: the content receivers' dialect, not uniformly a reference — at a standalone purpose the runtime's alias
  // (`aw-agent-workspace:<ulid>:working`, which the local family translates), native paths in the same records (the
  // native compatibility layer, the task image); a workspace reference in a hosted deployment (decoded by the hosted
  // receivers) and on the read fallback
  'PortArtifactWorkspaceFile.workspaceRef':
    "the content receiver's dialect (a reference only when hosted)",
  'PortOutputContentValidation.resolve(request).workspaceRef':
    "the content receiver's dialect (a reference only when hosted)",
  'PortOutputValidationRequest.workspaceRef':
    "the content receiver's dialect (a reference only when hosted)",
  'PortOutputValidationContent.resolve(workspaceRef)':
    "the content receiver's dialect (a reference only when hosted)",
  'TaskAgentRunPurpose.outputWorkspaceRef':
    "the content receiver's dialect (a reference only when hosted)",
  // RFC-728: the native validation's own option (an absolute root: the host path, or the task image's `/work` path) and
  // the local execution binding's token (`aw-execution-workspace:<ulid>`, checked for identity)
  'ResolvePortContentOptions.worktreePath': 'not a reference: a native path',
  'ExecutionEffectRequest.workspaceRef': 'not a reference: the execution binding token',
  // RFC-728: the `{{__repo_path__}}` prompt value (an iso worktree or the task row's repository path)
  'AgentTaskFacts.repoPath': 'not a reference: the {{__repo_path__}} value',
  'AgentRunRequest.templateMeta.repoPath': 'not a reference: the {{__repo_path__}} value',
  'MergeAgentRunInput.templateMeta.repoPath': 'not a reference: the {{__repo_path__}} value',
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
 * RFC-728: the element type of a printed array member (`readonly WorkspaceRef[]`, `(A | B)[]`, `Array<A>`,
 * `ReadonlyArray<A>`), or null when the member is not an array.
 */
export function printedArrayElement(member: string): string | null {
  const text = member.startsWith('readonly ') ? member.slice('readonly '.length) : member
  if (text.endsWith('[]')) {
    const element = text.slice(0, -2)
    const parenthesized = element.startsWith('(') && element.endsWith(')')
    return parenthesized && printedUnionMembers(element).length === 1
      ? element.slice(1, -1)
      : element
  }
  const generic = /^(?:Readonly)?Array<(.*)>$/s.exec(text)
  return generic === null ? null : generic[1]!
}

/**
 * Branded, structurally: every member of the printed union is a brand, `""`, `null`, `undefined` or an array of a
 * branded type, and at least one is a brand or such an array (`WorkspaceRef | string` is not; RFC-727 implementation
 * gate N4: neither is `"" | null` or `null | undefined`; RFC-728: `readonly WorkspaceRef[]` is, `readonly string[]` and
 * `(WorkspaceRef | string)[]` are not).
 */
export const isBranded = (printed: string): boolean => {
  let brand = false
  for (const member of printedUnionMembers(printed)) {
    if (BRANDS_PRINTED.has(member)) brand = true
    else if (BRANDED_MEMBERS.has(member)) continue
    else {
      const element = printedArrayElement(member)
      if (element === null || !isBranded(element)) return false
      brand = true
    }
  }
  return brand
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
 * One member of a surface: a property (`Owner.name`), a parameter (`Owner(name)`), a returned value (`Owner=>`, with its
 * awaited type; its name is the function's with `=>`) or an export itself.
 */
type SurfaceVisitor = (key: string, name: string, type: ts.Type, checker: ts.TypeChecker) => void

/** Walks every member reachable from a program's given entry files' exports. */
function walkSurface(program: ts.Program, entries: readonly string[], visit: SurfaceVisitor): void {
  const checker = program.getTypeChecker()
  const visited = new Set<ts.Type>()
  // Only declared interfaces, classes and type aliases name a path segment (a method's function type does not). RFC-728:
  // a TypeScript library alias (`Readonly`, `Partial`, `Omit`, `Pick`) names none — the key keeps its owner's path, so
  // two records' members never fold into one `Readonly.repoPath`.
  const fromLibrary = (symbol: ts.Symbol) =>
    (symbol.declarations ?? []).some((declaration) =>
      program.isSourceFileDefaultLibrary(declaration.getSourceFile()),
    )
  const named = (type: ts.Type): string | null => {
    if (type.aliasSymbol !== undefined && !fromLibrary(type.aliasSymbol))
      return type.aliasSymbol.getName()
    const symbol = type.getSymbol()
    if (symbol === undefined || !(symbol.flags & (ts.SymbolFlags.Interface | ts.SymbolFlags.Class)))
      return null
    return symbol.getName()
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
        visit(key, parameter.getName(), parameterType, checker)
        walk(parameterType, key, depth + 1)
      }
      const returnKey = `${base}=>`
      const returnType = signature.getReturnType()
      const returnName = `${/(\w+)\W*$/.exec(base)?.[1] ?? base}=>`
      visit(returnKey, returnName, checker.getAwaitedType(returnType) ?? returnType, checker)
      walk(returnType, returnKey, depth + 1)
    }
    for (const property of type.getProperties()) {
      const declaration = property.valueDeclaration ?? property.declarations?.[0]
      if (declaration === undefined) continue
      if (declaration.getSourceFile().fileName.includes('node_modules')) continue
      const propertyType = checker.getTypeOfSymbolAtLocation(property, declaration)
      const key = `${base}.${property.getName()}`
      visit(key, property.getName(), propertyType, checker)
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
      visit(exported.getName(), exported.getName(), type, checker)
      walk(type, exported.getName(), 0)
    }
  }
}

/**
 * The reference-carrying members of a surface: those whose names say so and the `unnamed` keys (a returned one is recorded
 * with its awaited type).
 */
export function referenceCensus(
  program: ts.Program,
  entries: readonly string[],
  unnamed: readonly string[] = UNNAMED_REFERENCES,
): CensusEntry[] {
  const listed = new Set(unnamed)
  const found = new Map<string, CensusEntry>()
  walkSurface(program, entries, (key, name, type, checker) => {
    if (found.has(key) || !(REFERENCE_NAME.test(name) || listed.has(key))) return
    found.set(key, {
      key,
      type: checker.typeToString(type, undefined, ts.TypeFormatFlags.NoTruncation),
    })
  })
  return [...found.values()].sort((left, right) => left.key.localeCompare(right.key))
}

/**
 * Words that spell a location: a bare string under one is listed member by member below. RFC-747: so is a `piece`, what
 * one round of a job could not do; it can be a directory, and the word alone does not say so.
 */
export const LOCATION_WORD =
  /path|dir|file|root|folder|mount|location|relative|cwd|worktree|workspace|home|piece/i

/**
 * The public surface's bare strings whose names spell a location, by what they are: none is a workspace or repository
 * reference. A new one is listed here with what it is relative to, or it is a reference and takes the brand.
 */
export const LISTED_LOCATIONS: Readonly<Record<string, readonly string[]>> = {
  'relative to the workspace, the repository or the container': [
    'CandidateUploadEntries.entries.targetPath',
    'ChangeCandidateParticipant.derive(input).protectedRoots',
    'ChangeCandidateReceipt.uploadLineage.finalDigests.targetPath',
    'CommitExclusionReceipt.excludedPaths',
    'ConflictMergeParticipant.finish(input).conflictPaths',
    'ConflictMergeParticipant.finish(input).validatedChangedPaths',
    'ConflictMergeParticipant.inspect(input).conflictPaths',
    'ConflictMergeParticipant.inspect(input).validatedChangedPaths',
    'ConflictMergeParticipant.prepare=>.conflictPaths',
    'ConflictMergeWorkspaceEffects.readConflictFile(relativePath)',
    'FusionWorkspaceFile.path',
    'IsolationConflict.forcedRelativePaths',
    'IsolationConflict.paths',
    'IsolationConflict.salvagedPaths',
    'IsolationCreateInput.forcedContainerPaths',
    'IsolationRepository.forcedRelativePaths',
    'IsolationRestoreInput.forcedContainerPaths',
    'IsolationWorkspaceScope.blobHashes(paths)',
    'IsolationWorkspaceScope.changedFiles=>',
    'IsolationWorkspaceScope.snapshot(extraForcedContainerPaths)',
    'IsolationWorkspaceScope.undoShard(input).forcedRelativePaths',
    'MaterializedRepo.subdir',
    'MergeConflictEntry.path',
    'RepositoryGitWorkspaceScope.subrepository(relativePath)',
    'RepositoryPreparationEffects.resolveCommits(facts).layout.repos.subdir',
    'RepositoryPublicationLogger.warn(fields).subPath',
    'RevisionChangeEntry.oldPath',
    'RevisionChangeEntry.path',
    'RevisionReadRequest.paths',
    'SubmoduleEntry.path',
    'UploadLineageEntry.targetPath',
    'WorkspaceChangePublicationResult.meta.exclusions.paths',
    'WorkspaceChangePublicationResult.meta.subrepos.path',
    'WorkspaceListRequest.relativeDirectory',
    'WorkspaceReadRequest.relativeFile',
    'WorkspaceUploadContent.prepareTarget(relativeDirectory)',
    'WorktreeReadRequest.path',
  ],
  "a repository's mount or a directory node, relative to the task's root": [
    'IsolationCanonicalRepository.mount',
    'IsolationConflict.mount',
    'IsolationRepository.mount',
    'IsolationWorkspaceScope.catchUp=>.left.mount',
    'MaterializedRepo.mountPath',
    'MaterializedSpace.nodePaths',
    'MergeConflictEntry.mountPath',
    'RepositoryPreparationEffects.resolveCommits(facts).layout.nodes.path',
    'RepositoryPreparationEffects.resolveCommits(facts).layout.repos.mountPath',
    'TaskWorkspaceReclamationMount.mountPath',
    'WorkspaceExcludeParticipant.ensure(input).directChildMounts',
    'WorkspaceExcludeProfileReceipt.directChildMounts',
  ],
  "the upload content's own handle or file name": [
    'WorkspaceUploadContent.entry(fileRef)',
    'WorkspaceUploadContent.file(directoryRef)',
    'WorkspaceUploadContent.file(filename)',
    'WorkspaceUploadContent.file=>',
    'WorkspaceUploadContent.prepareTarget=>.directoryRef',
    'WorkspaceUploadContent.prepareTarget=>.packedDirectory',
    'WorkspaceUploadContent.read(fileRef)',
    'WorkspaceUploadContent.remove(fileRef)',
    'WorkspaceUploadContent.write(fileRef)',
  ],
  'the location adapter: a native path and its relative part, on the other side of the reference': [
    'HostedVolumeLocation.path',
    'HostedVolumeLocation.relative',
    'hostedVolumeLocation(relative)',
    'WorkspaceLocations.reference(path)',
    'WorkspaceLocations.resolve(relative)',
    'WorkspaceLocations.resolve=>.path',
    'WorkspaceLocations.resolve=>.relative',
  ],
  'reported text (what could not be removed or fetched), a name, a digest or file content': [
    'AgentWorkspaceGitControlSnapshot.worktreeConfig',
    'ConflictMergeWorkspaceEffects.readConflictFile=>',
    'IsoWorkspaceBlockedError.detail.residualPath',
    'MaintenancePieceFailure.piece',
    'MaterializedRepo.workspaceProfileDigest',
    'MaterializedRepo.worktreeDirName',
    'ResolvedRepoSource.pathFetchError',
    'WorkspaceCleanupFailure.path',
  ],
}

/** The names the public surface's other bare strings go by (`name=>`: what a function of that name returns). */
export const BARE_STRING_NAMES: ReadonlySet<string> = new Set(
  `
RepositoryClassIndex activeTaskIds activeVolumeOwners=> actualHeadSha added agentName agentOutcomeRef args
authorEmail authorName base baseBranch baseCommit baseKey baseRef baseSnapshot baseSnapshots baseline baselineSha
baselineSnapshotRef blobHashes=> bodyMd branch branchAfter branchBefore branchPorts branchRef
buildMergeResolvePrompt=> businessTaskId cachedRepoId candidateRef causationId checkpointDigest classIndex=> code
commitSha commitsOfOthers configuredPatterns conflictNodeId content correlationId credentialSource currentMessage dbNodeRunId
defaultBranch deleted dependsOn description detail diagnosticsJson diff diffTruncated digest earlyError email
employeeCaseRef emptyTreeOid endpointBindingDigest endpointUrl env envelopeNonce error evidenceJson excludePatterns
excludePolicyDigest executionId expectedCheckpointDigest expectedHeadSha expectedRemoteSha expectedTreeOid from
fromCommit fromSha fusionId generation gitDiffSnapshot=> grep=> groupName head headSha id index issueContextRef key
found kind lastError lineStats localConfig localRef materializationCommitSha mcp mergeCommitSha
mergeResolveNodeId=> mergedTree message missionId modified msg name newSha nodeRunId oldSha open operation operationId
outputKinds outputWrapperPortNames outputs owner ownerUserId patterns pendingSubResolutions planDigest planJson
plugins policyDigest poolRefs preferredBranch preparedTree priorBaseCommit priorNodeCommit prompt pushError
pushStderr pushTarget rawConflictOutput readRevision=> reason receiptJson recoverKey=> ref refs remote remoteHeadSha
remoteRef remoteUrl repoBranch repoLabels repoName repoUrl repoUrlRedacted requestedRef resolvedCommit rev revision
rowId runtime sha sha256 skillId snapshot sourceBranch sourceSha spaceKind stat stderr stdin stdout submoduleBases
submoduleInitError subtaskId summarySource symbolicHead targetBranch targetSha taskBaseHead taskBaseHeads taskId
text to toSha treeOid trees unresolvedRepos uploadSha256 url urlHash userId value version warning workItemRef
workingBranch
`
    .trim()
    .split(/\s+/),
)

/** Whether a type is a plain string or collects them (a brand is an intersection, a literal type is not plain). */
function holdsBareString(type: ts.Type, checker: ts.TypeChecker, depth = 0): boolean {
  if (depth > 6) return false
  if (type.isUnion())
    return type.types.some((member) => holdsBareString(member, checker, depth + 1))
  if (type.flags & ts.TypeFlags.String) return true
  if (!(type.flags & ts.TypeFlags.Object)) return false
  if (CONTAINERS.has(type.getSymbol()?.getName() ?? '') || checker.isTupleType(type))
    return checker
      .getTypeArguments(type as ts.TypeReference)
      .some((argument) => holdsBareString(argument, checker, depth + 1))
  const index = type.getStringIndexType()
  return (
    index !== undefined &&
    type.getProperties().length === 0 &&
    holdsBareString(index, checker, depth + 1)
  )
}

/** The surface's bare-string members the reference census does not judge: census key → name. */
export function bareStringMembers(
  program: ts.Program,
  entries: readonly string[],
  unnamed: readonly string[] = UNNAMED_REFERENCES,
): Map<string, string> {
  const found = new Map<string, string>()
  walkSurface(program, entries, (key, name, type, checker) => {
    if (found.has(key) || REFERENCE_NAME.test(name) || unnamed.includes(key)) return
    if (holdsBareString(type, checker)) found.set(key, name)
  })
  return found
}

/** T1 — bare strings under an unlisted name or an unlisted location, and listed ones the surface no longer has. */
export function bareNameViolations(
  members: ReadonlyMap<string, string>,
  names: ReadonlySet<string> = BARE_STRING_NAMES,
  locations: Readonly<Record<string, readonly string[]>> = LISTED_LOCATIONS,
): string[] {
  const listed = new Set(Object.values(locations).flat())
  const used = new Set<string>()
  const violations: string[] = []
  for (const [key, name] of members)
    if (LOCATION_WORD.test(name)) {
      if (!listed.has(key)) violations.push(`bare location: ${key}`)
    } else if (names.has(name)) used.add(name)
    else violations.push(`bare string under a new name: ${key}`)
  for (const name of names) if (!used.has(name)) violations.push(`unused name: ${name}`)
  for (const key of listed) if (!members.has(key)) violations.push(`stale location: ${key}`)
  return violations.sort()
}

/**
 * T1 — reference members typed as anything but a brand outside the deferred list, deferred entries gone stale, and named
 * members the census no longer reaches.
 */
/**
 * RFC-729 implementation gate N3: the members that may carry either brand — `push` publishes from the cached repository or
 * straight from a conflict scene. Any other member whose printed union holds both brands is reported.
 */
export const MIXED_BRAND_MEMBERS: ReadonlySet<string> = new Set([
  'CandidateDeliveryParticipant.push(input).baselineRepoPath',
])

export function censusViolations(
  census: readonly CensusEntry[],
  deferred: Readonly<Record<string, string>>,
  unnamed: readonly string[] = [],
  mixed: ReadonlySet<string> = MIXED_BRAND_MEMBERS,
): string[] {
  const reached = new Set(census.map((entry) => entry.key))
  const bare = new Map(census.filter((entry) => !isBranded(entry.type)).map((e) => [e.key, e]))
  const violations: string[] = []
  for (const [key, entry] of bare)
    if (!(key in deferred)) violations.push(`bare: ${key}: ${entry.type}`)
  for (const key of Object.keys(deferred))
    if (!bare.has(key)) violations.push(`stale deferral: ${key}`)
  for (const key of unnamed) if (!reached.has(key)) violations.push(`unreached: ${key}`)
  for (const entry of census) {
    const members = printedUnionMembers(entry.type)
    if (
      members.includes('WorkspaceRef') &&
      members.includes('RepositoryRef') &&
      !mixed.has(entry.key)
    )
      violations.push(`mixed brands: ${entry.key}: ${entry.type}`)
  }
  for (const key of mixed) if (!reached.has(key)) violations.push(`unreached: ${key}`)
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
  // RFC-729 implementation gate S1: development automation's scene-layout derivations brand what they return, so a call
  // of one is a mint like a codec call (`application/sceneLocations.ts`)
  'applicationSceneRoot',
  'sceneLocation',
  'sceneParent',
] as const
type MintFunction = (typeof MINTS)[number]

/** What each codec function returns: `typeof` one of them in an assertion's type names that brand. */
const CODEC_RESULTS: Readonly<Record<string, Brand>> = {
  workspaceRefFromStored: 'WorkspaceRef',
  workspaceRefOrNull: 'WorkspaceRef',
  storedWorkspaceRef: 'WorkspaceRef',
  boundWorkspaceRef: 'WorkspaceRef',
  storedRepositoryRef: 'RepositoryRef',
  applicationSceneRoot: 'WorkspaceRef',
  sceneLocation: 'WorkspaceRef',
  sceneParent: 'WorkspaceRef',
}

/**
 * The records whose fields carry a brand (directly or through another of them): an assertion to one — or to an array of
 * them — brands what it asserts without naming a brand (`parsed.worktrees as DeleteWorktreeTarget[]`). Kept equal to the
 * records the corpus declares (`brandedRecordsIn`), so a new one is listed the day it appears. RFC-728: judged by
 * declaration and by field — a `Pick` of fields that carry none, an indexed access to one and a same-named record that
 * carries none are not branded records.
 */
export const BRANDED_RECORDS = [
  // source-control's own records (an assertion to one outside the module mints)
  'FusionWorkspacePreparation',
  'RepositoryGitWorkspaceBinding',
  'RepositoryGitWorkspaceScope',
  'StageCandidateTreeResult',
  'StagedCandidateInSession',
  'TaskDirectory',
  'TaskWorkspaceReclamationMount',
  'TaskWorkspaceReclamationTarget',
  'WorkspaceChangePublicationDeps',
  'WorkspaceUploadBinding',
  // task-execution's records: the stored deletion plan, the rows the row mappers brand and the ports' records (RFC-730: the
  // task insight snapshot and its repositories replaced the code-workspace task, its repositories and the call-graph
  // workspace)
  'DeleteCleanupPlanV2',
  'DeleteWorktreeTarget',
  'FusionLaunchTaskRow',
  'ResumeTask',
  'ReviewTaskSource',
  'TaskDeletionWorkspaces',
  'TaskInsightRepository',
  'TaskInsightSnapshot',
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
  'OpenIsolationScene',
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
  'ChildCallNodeExecutionPorts',
  'ChildCallTaskFacts',
  'ChildCallWorkflowLaunch',
  'ChildCallWorkgroupLaunch',
  'ChildLaunchContext',
  'ChildLaunchRequest',
  'ChildWorkflowLaunchRequest',
  'ChildWorkgroupLaunchRequest',
  'CommitPushParams',
  'ExecutionIsolationScope',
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
  // RFC-727: the node-run read records (the port record narrows the stored isolation root); RFC-728: by declaration and
  // field — collaboration's dispatch rows that pick from them without the root are not branded records
  'NodeExecutionSnapshot',
  'NodeRunCheckpointSnapshot',
  'NodeRunFactSnapshot',
  'NodeRunHistoryFactSnapshot',
  'NodeRunRow',
  'PreparedRerun',
  'PreparedRerunUpstream',
  'PreparedSibling',
  'ResumeRun',
  // RFC-728: the run family's ports, the executors' facts ports and the records holding them, and the deferred
  // preparation's settlement projection
  'AgentNodeExecutionPorts',
  'AgentRunLaunch',
  'AgentRunRequest',
  'AgentTaskFacts',
  'DispatchAggregatorArgs',
  'DispatchShardArgs',
  'MergeAgentRunInput',
  'MergeAgentScope',
  'ReviewNodeExecutionPorts',
  'ScriptNodeExecutionPorts',
  'ScriptTaskFacts',
  'TaskAgentRunPolicy',
  'TaskAgentRunScope',
  'TaskScriptRunRequest',
  'WorkspacePreparationRepositoryProjection',
  'WorkspacePreparationSettlementProjection',
  // RFC-728: the node-run write views (the isolation root they write is the kernel's container path, or NULL) and the
  // port patches that alias them
  'MergeStateProjectionPatch',
  'NodeExecutionProjectionPatch',
  'NodeRunMergeWrite',
  'NodeRunProjectionWrite',
  // RFC-729: the conflict merge's prepared scene, development automation's records that hold its participants' references
  // (the action and attempt records, the stored pre-states, the graph workspace and MR handoff, the delivery inputs) and
  // task-execution's host-launch records of the borrowed scene
  'PrepareConflictMergeResult',
  'AttemptPreState',
  'CandidateContext',
  'ConflictRepairPublishInput',
  'FrozenAttemptReplay',
  'GraphDeliveryInput',
  'GraphMrBeforePublishInput',
  'GraphMrDeliveryInput',
  'GraphMrHandoff',
  'GraphPublishedInput',
  'GraphVerificationWorkspace',
  'GraphWorkspaceState',
  'LaunchAgentAttemptInput',
  'MaterializeInput',
  'MaterializedWorkspace',
  'SerializedPreState',
  'ActionHostTaskLaunch',
  'DigitalEmployeeHostLaunch',
  'DigitalEmployeeLaunchInput',
  'DigitalEmployeeScriptLaunchInput',
  'RootTaskAdmissionRequest',
  'TaskRoutePreparedWorkspace',
  // RFC-733: the review dispatch's input (its scope root), the lifecycle repair that hands one over and the port
  // artifact read's fallback
  'CollaborationReviewDispatchInput',
  'DispatchReviewArgs',
  'PortArtifactReadRequest',
  'Preflight',
  'RepairAction',
  'RepairContext',
  'RepairTask',
  'TaskPortArtifactLookup',
  'TaskPortArtifactSource',
] as const
type BrandedRecord = (typeof BRANDED_RECORDS)[number]

type Mint =
  | MintFunction
  | `${MintFunction} (reference)`
  | `as ${Brand | BrandedRecord}`
  | `is ${Brand | BrandedRecord}`
  | `overload ${Brand | BrandedRecord}`
  | `${string}<${Brand | BrandedRecord}>`

/**
 * The production files outside source-control that mint, with what they use. Row mappers brand the stored references they
 * read; a `bound*` mint names the invariant that keeps its value bound (RFC-727: the drive's preparation gate, the
 * rollback target's recorded pre-snapshot, the launch's upload rule, collaboration's validated plan); RFC-728: the hosted
 * last hop mints nothing — the hosted content receivers decode their dialect.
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
  // RFC-730: the task insight snapshot (it replaced the code-workspace queries and the call-graph workspace read model)
  'modules/task-execution/infrastructure/taskInsightSnapshotQuery.ts': ['storedWorkspaceRef'],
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
  // readers of the task detail DTO (shared type) and the legacy mount-less surface (the domain's stored projection)
  'modules/task-execution/application/taskRoutes/taskRouteQueries.ts': ['workspaceRefFromStored'],
  'modules/task-execution/application/worktreeResumePreflight.ts': ['workspaceRefFromStored'],
  // the cleanup plan's targets: decoded from the deleted tree's rows, then those with both locations set kept (the
  // predicate narrows the stored spelling to the bound target)
  'modules/task-execution/application/taskDeletion.ts': [
    'storedWorkspaceRef',
    'storedRepositoryRef',
    'is DeleteWorktreeTarget',
  ],
  // RFC-730: workspace-insight's narrative no longer decodes the task DTO's stored references (it reads the task insight
  // snapshot, branded where task execution reads the rows).
  // RFC-728: the hosted content receivers decode their dialect (a workspace reference in a hosted deployment: the hosted
  // purpose hands `scope.workspaceRef` out as its content reference); a hosted deletion reference that is not a retention
  // reference is a cleanup plan's worktree. The last hop itself takes branded references only.
  'modules/task-execution/infrastructure/crewstation/portArtifactContent.ts': [
    'storedWorkspaceRef',
  ],
  'modules/task-execution/infrastructure/crewstation/taskAgentRunScope.ts': ['storedWorkspaceRef'],
  'modules/task-execution/infrastructure/crewstation/taskDeletionContent.ts': [
    'storedWorkspaceRef',
  ],
  // RFC-733: development automation's hosted adapters do the same: the evidence, verification and workspace ports carry
  // references as strings (its own dialect), and the adapter decodes one where it asks Source Control what it names.
  'modules/development-automation/infrastructure/crewstation/crewstationEvidence.ts': [
    'workspaceRefFromStored',
  ],
  'modules/development-automation/infrastructure/crewstation/crewstationVerification.ts': [
    'storedWorkspaceRef',
  ],
  'modules/development-automation/infrastructure/crewstation/crewstationWorkspace.ts': [
    'storedWorkspaceRef',
  ],
  // bound by the launch's upload rule: uploads run only without an early error and never with a deferred preparation
  // (RFC-729: the borrowed scene arrives branded through the host-launch ports; the native upload plan's root is still a
  // string, so the mint stays)
  'modules/task-execution/infrastructure/taskWorkspaceUploads.ts': ['boundWorkspaceRef'],
  // a stored decode: collaboration holds no source-control types; its validated rollback plan (which refuses an unbound
  // target) is decoded where bootstrap binds it
  'bootstrap/crossContextClosure.ts': ['boundWorkspaceRef'],
  // RFC-729: development automation lays its scenes out (case, round, attempt) under its application root and stores none
  // of them — its one derivation of a scene location (the root is the only bare input), as `taskMountPath` is
  // task-execution's of a mount. Calls of its three functions are mints too (implementation gate S1): the files that lay
  // scenes out are listed with the ones they call
  'modules/development-automation/application/sceneLocations.ts': ['as WorkspaceRef'],
  'modules/development-automation/composition.ts': ['applicationSceneRoot', 'sceneLocation'],
  // RFC-748: the folder that holds a Case's workspace, for the look whether a stop left the workspace beside its place
  'modules/development-automation/application/sceneReady.ts': ['sceneParent'],
  // RFC-729: the action scene — the local one development automation's own effects allocate, and the hosted tree
  // operation's answer (Source Control's reference, decoded from the operation's untyped result)
  'modules/development-automation/application/actionWorkspace.ts': ['as WorkspaceRef'],
  // RFC-729: development automation's stored decodes — the round validation's conflict scene, the serialized pre-state, the
  // attempt pre-state blob (read twice), the MR handoff records and the graph workspace state
  'modules/development-automation/application/employeePlatformWorkItems.ts': [
    'as WorkspaceRef',
    'applicationSceneRoot',
    'sceneLocation',
  ],
  'modules/development-automation/application/employeeWorkspace.ts': [
    'as SerializedPreState',
    'applicationSceneRoot',
    'sceneLocation',
  ],
  'modules/development-automation/application/agentActionOrchestrator.ts': ['as AttemptPreState'],
  'modules/development-automation/application/missionDeliveryChain.ts': [
    'as RepositoryRef',
    'as WorkspaceRef',
  ],
  'modules/development-automation/application/graph-development/mrCare.ts': ['as GraphMrHandoff'],
  'modules/development-automation/application/graph-development/deliveryBridge.ts': [
    'as GraphMrHandoff',
    'applicationSceneRoot',
    'sceneLocation',
  ],
  'modules/development-automation/infrastructure/graph-development/employeeWorkspace.ts': [
    'as GraphWorkspaceState',
    'applicationSceneRoot',
    'sceneLocation',
    'sceneParent',
  ],
}

/** RFC-729 implementation gate S1: the scene-layout file's functions and the type of each one's second parameter. */
export const SCENE_DERIVATIONS: Readonly<Record<string, string>> = {
  applicationSceneRoot: 'string',
  sceneLocation: 'WorkspaceRef',
  sceneParent: 'WorkspaceRef',
}

/**
 * The scene-layout file derives only from a reference: `applicationSceneRoot` is its one bare input (the app home), and
 * `sceneLocation` / `sceneParent` take a `WorkspaceRef`. Reports a function whose second parameter has another type, an
 * exported function the list does not know, and a listed one that is gone.
 */
export function sceneDerivationViolations(
  unit: { readonly source: ts.SourceFile } | undefined,
  expected: Readonly<Record<string, string>> = SCENE_DERIVATIONS,
): string[] {
  const violations: string[] = []
  const seen = new Set<string>()
  for (const statement of unit?.source.statements ?? []) {
    if (!ts.isFunctionDeclaration(statement) || statement.name === undefined) continue
    if (!statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword))
      continue
    const name = statement.name.text
    seen.add(name)
    const parameter = statement.parameters[1]
    const type = parameter?.type?.getText(unit!.source) ?? '(none)'
    if (!(name in expected)) violations.push(`unlisted scene derivation: ${name}`)
    else if (type !== expected[name]) violations.push(`scene derivation input: ${name}: ${type}`)
  }
  for (const name of Object.keys(expected))
    if (!seen.has(name)) violations.push(`missing scene derivation: ${name}`)
  return violations.sort()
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
 * What a unit's names stand for: a brand or a codec function, under its own name or under the name the unit imports it
 * as (`import { boundWorkspaceRef as asRef }`, `import type { WorkspaceRef as Ref }`).
 */
function bindingsOf(source: ts.SourceFile): Map<string, string> {
  const known = new Set<string>([...BRANDS, ...Object.keys(CODEC_RESULTS)])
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

// RFC-728: records are judged by declaration and by field. A type's shape says whether its value is a brand and, for
// each field, that field's shape; a record carries a brand when its shape does anywhere. A `Pick` of fields that carry
// none, an indexed access to such a field, an `Omit` of every field that carries one and a same-named record in another
// file carry none.

/** A type's reference-carrying shape: whether its value is a brand, and the shape of each field. */
interface Shape {
  readonly brand: boolean
  readonly fields: ReadonlyMap<string, Shape>
}
const NO_SHAPE: Shape = { brand: false, fields: new Map() }
const BRAND_SHAPE: Shape = { brand: true, fields: new Map() }
const carriedBy = new WeakMap<Shape, boolean>()
/** Whether a shape carries a brand: its value, or a field at any depth. */
function carries(shape: Shape): boolean {
  const known = carriedBy.get(shape)
  if (known !== undefined) return known
  carriedBy.set(shape, false)
  let result = shape.brand
  for (const field of shape.fields.values()) if (!result && carries(field)) result = true
  carriedBy.set(shape, result)
  return result
}
const valueShape = (shape: Shape): Shape => (carries(shape) ? BRAND_SHAPE : NO_SHAPE)
function merge(shapes: readonly Shape[]): Shape {
  if (shapes.length === 0) return NO_SHAPE
  if (shapes.length === 1) return shapes[0]!
  const fields = new Map<string, Shape[]>()
  let brand = false
  for (const shape of shapes) {
    brand ||= shape.brand
    for (const [name, field] of shape.fields)
      (fields.get(name) ?? fields.set(name, []).get(name)!).push(field)
  }
  return { brand, fields: new Map([...fields].map(([name, list]) => [name, merge(list)])) }
}

type RecordNode = ts.InterfaceDeclaration | ts.TypeAliasDeclaration
interface RecordDeclaration {
  readonly file: string
  readonly name: string
  readonly node: RecordNode
}
interface Import {
  readonly specifier: string
  readonly imported: string
}
interface Reexport {
  readonly specifier: string | null
  readonly imported: string
}

/** The corpus's records: their declarations by file and by name, and how each file's names resolve to them. */
export interface RecordIndex {
  readonly declarations: readonly RecordDeclaration[]
  /** The shape of a declared record. */
  shapeOf(declaration: RecordDeclaration): Shape
  /** The shape of a type written in a file. */
  shape(type: ts.TypeNode, file: string): Shape
  /** The declarations a name written in a file stands for (its own, an import's, else every one of that name). */
  lookup(file: string, name: string): readonly RecordDeclaration[]
  bindings(file: string): ReadonlyMap<string, string>
}

const COLLECTIONS = new Set([
  'Array',
  'ReadonlyArray',
  'Promise',
  'PromiseLike',
  'Set',
  'ReadonlySet',
  'WeakSet',
])
const DICTIONARIES = new Set(['Map', 'ReadonlyMap', 'WeakMap', 'Record'])
const SAME_SHAPE = new Set(['Partial', 'Required', 'Readonly', 'NonNullable', 'Awaited'])

/** The string literals a key type names (`'a' | 'b'`), or null when it names others. */
function literalKeys(type: ts.TypeNode | undefined): Set<string> | null {
  if (type === undefined) return null
  const keys = new Set<string>()
  const visit = (node: ts.TypeNode): boolean => {
    if (ts.isParenthesizedTypeNode(node)) return visit(node.type)
    if (ts.isUnionTypeNode(node)) return node.types.every(visit)
    if (ts.isLiteralTypeNode(node) && ts.isStringLiteral(node.literal)) {
      keys.add(node.literal.text)
      return true
    }
    return false
  }
  return visit(type) ? keys : null
}

/** Whether a name written at a node is a type parameter of an enclosing declaration, mapped type or `infer`. */
function typeParameterInScope(node: ts.Node, name: string): boolean {
  for (let current = node.parent; current !== undefined; current = current.parent) {
    const parameters = (current as { typeParameters?: ts.NodeArray<ts.TypeParameterDeclaration> })
      .typeParameters
    if (parameters?.some((parameter) => parameter.name.text === name)) return true
    if (ts.isMappedTypeNode(current) && current.typeParameter.name.text === name) return true
    if (ts.isConditionalTypeNode(current)) {
      let inferred = false
      const visit = (child: ts.Node): void => {
        if (ts.isInferTypeNode(child) && child.typeParameter.name.text === name) inferred = true
        ts.forEachChild(child, visit)
      }
      visit(current.extendsType)
      if (inferred) return true
    }
  }
  return false
}

export function recordIndex(units: readonly Unit[]): RecordIndex {
  const files = new Map(units.map((unit) => [unit.path, unit]))
  const byFile = new Map<string, Map<string, RecordDeclaration[]>>()
  const byName = new Map<string, RecordDeclaration[]>()
  const imports = new Map<string, Map<string, Import>>()
  const reexports = new Map<string, { named: Map<string, Reexport>; star: string[] }>()
  const declarations: RecordDeclaration[] = []
  for (const unit of units) {
    const own = new Map<string, RecordDeclaration[]>()
    const visit = (node: ts.Node): void => {
      if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) {
        const declaration = { file: unit.path, name: node.name.text, node }
        declarations.push(declaration)
        ;(own.get(declaration.name) ?? own.set(declaration.name, []).get(declaration.name)!).push(
          declaration,
        )
        ;(
          byName.get(declaration.name) ?? byName.set(declaration.name, []).get(declaration.name)!
        ).push(declaration)
      }
      ts.forEachChild(node, visit)
    }
    visit(unit.source)
    byFile.set(unit.path, own)
    const named = new Map<string, Import>()
    const exported = { named: new Map<string, Reexport>(), star: [] as string[] }
    for (const statement of unit.source.statements) {
      if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
        const specifier = statement.moduleSpecifier.text
        const clause = statement.importClause
        if (clause?.namedBindings !== undefined && ts.isNamedImports(clause.namedBindings))
          for (const element of clause.namedBindings.elements)
            named.set(element.name.text, {
              specifier,
              imported: (element.propertyName ?? element.name).text,
            })
      } else if (ts.isExportDeclaration(statement)) {
        const specifier =
          statement.moduleSpecifier !== undefined && ts.isStringLiteral(statement.moduleSpecifier)
            ? statement.moduleSpecifier.text
            : null
        if (statement.exportClause === undefined) {
          if (specifier !== null) exported.star.push(specifier)
        } else if (ts.isNamedExports(statement.exportClause))
          for (const element of statement.exportClause.elements)
            exported.named.set(element.name.text, {
              specifier,
              imported: (element.propertyName ?? element.name).text,
            })
      }
    }
    imports.set(unit.path, named)
    reexports.set(unit.path, exported)
  }
  const resolveModule = (from: string, specifier: string): string | null => {
    const base = specifier.startsWith('@/')
      ? resolve(SRC, specifier.slice(2))
      : specifier.startsWith('.')
        ? resolve(dirname(from), specifier)
        : null
    if (base === null) return null
    for (const candidate of [base, `${base}.ts`, resolve(base, 'index.ts')])
      if (files.has(candidate)) return candidate
    return null
  }
  // What a module exports under a name: its own declaration, a named or star re-export (followed).
  const exportOf = (file: string, name: string, depth: number): RecordDeclaration[] | null => {
    if (depth > 12) return null
    const own = byFile.get(file)?.get(name)
    if (own !== undefined) return own
    const named = reexports.get(file)?.named.get(name)
    if (named !== undefined) {
      if (named.specifier === null) return bound(file, named.imported, depth + 1)
      const target = resolveModule(file, named.specifier)
      return target === null ? [] : exportOf(target, named.imported, depth + 1)
    }
    for (const specifier of reexports.get(file)?.star ?? []) {
      const target = resolveModule(file, specifier)
      const found = target === null ? null : exportOf(target, name, depth + 1)
      if (found !== null) return found
    }
    return null
  }
  // A name a file declares or imports; an import from outside the corpus stands for none of its records.
  const bound = (file: string, name: string, depth: number): RecordDeclaration[] | null => {
    const own = byFile.get(file)?.get(name)
    if (own !== undefined) return own
    const imported = imports.get(file)?.get(name)
    if (imported === undefined) return null
    const target = resolveModule(file, imported.specifier)
    return target === null ? [] : (exportOf(target, imported.imported, depth + 1) ?? [])
  }
  const lookup = (file: string, name: string): readonly RecordDeclaration[] =>
    bound(file, name, 0) ?? byName.get(name) ?? []
  const bindingCache = new Map<string, ReadonlyMap<string, string>>()
  const bindings = (file: string): ReadonlyMap<string, string> => {
    let known = bindingCache.get(file)
    if (known === undefined) {
      const unit = files.get(file)
      known = unit === undefined ? new Map() : bindingsOf(unit.source)
      bindingCache.set(file, known)
    }
    return known
  }
  // Shapes are computed in rounds until the records that carry a brand stop changing: a cycle (a record reaching itself
  // through its fields) reads the record's shape from the round before.
  let previous = new Map<RecordDeclaration, Shape>()
  let shapes = new Map<RecordDeclaration, Shape | null>()
  let shapeCache = new WeakMap<ts.TypeNode, Shape>()
  const membersShape = (members: readonly ts.Node[], file: string): Shape => {
    const fields = new Map<string, Shape>()
    for (const member of members) {
      if (
        ts.isPropertySignature(member) &&
        member.type !== undefined &&
        member.name !== undefined
      ) {
        const name =
          ts.isIdentifier(member.name) || ts.isStringLiteral(member.name) ? member.name.text : null
        if (name !== null) fields.set(name, shape(member.type, file))
      } else if (ts.isIndexSignatureDeclaration(member) && member.type !== undefined)
        fields.set('[index]', shape(member.type, file))
    }
    return { brand: false, fields }
  }
  const shapeOf = (declaration: RecordDeclaration): Shape => {
    const known = shapes.get(declaration)
    if (known !== undefined) return known ?? previous.get(declaration) ?? NO_SHAPE
    shapes.set(declaration, null)
    const { node, file } = declaration
    let result: Shape
    if (ts.isTypeAliasDeclaration(node)) result = shape(node.type, file)
    else {
      const heritage = (node.heritageClauses ?? []).flatMap((clause) =>
        clause.types.map((type) =>
          ts.isIdentifier(type.expression)
            ? reference(type.expression.text, type.typeArguments, file)
            : NO_SHAPE,
        ),
      )
      result = merge([...heritage, membersShape(node.members, file)])
    }
    shapes.set(declaration, result)
    return result
  }
  // A named type with its type arguments: a brand, a library utility, a corpus record, else nothing it does not carry.
  const reference = (
    name: string,
    typeArguments: readonly ts.TypeNode[] | undefined,
    file: string,
  ): Shape => {
    const canonical = bindings(file).get(name)
    if (canonical !== undefined && (BRANDS as readonly string[]).includes(canonical))
      return BRAND_SHAPE
    const args = typeArguments ?? []
    const declared = lookup(file, name)
    if (declared.length === 0) {
      if (name === 'Pick' || name === 'Omit') {
        const base = args[0] === undefined ? NO_SHAPE : shape(args[0], file)
        const keys = literalKeys(args[1])
        if (keys === null) return base
        const fields = [...base.fields].filter(([field]) => keys.has(field) === (name === 'Pick'))
        return { brand: base.brand, fields: new Map(fields) }
      }
      if (SAME_SHAPE.has(name)) return args[0] === undefined ? NO_SHAPE : shape(args[0], file)
      if (COLLECTIONS.has(name))
        return args[0] === undefined ? NO_SHAPE : valueShape(shape(args[0], file))
      if (DICTIONARIES.has(name)) {
        const value = args[args.length - 1]
        return value === undefined ? NO_SHAPE : valueShape(shape(value, file))
      }
    }
    // A generic's type parameters are not followed: an argument that carries one carries through it.
    const carried = args.some((argument) => carries(shape(argument, file)))
    return merge([...declared.map(shapeOf), carried ? BRAND_SHAPE : NO_SHAPE])
  }
  const shape = (type: ts.TypeNode, file: string): Shape => {
    const cached = shapeCache.get(type)
    if (cached !== undefined) return cached
    let result: Shape
    if (ts.isTypeReferenceNode(type))
      result = typeParameterInScope(type, rightmost(type.typeName))
        ? NO_SHAPE
        : reference(rightmost(type.typeName), type.typeArguments, file)
    else if (ts.isTypeLiteralNode(type)) result = membersShape(type.members, file)
    else if (ts.isUnionTypeNode(type) || ts.isIntersectionTypeNode(type))
      result = merge(type.types.map((member) => shape(member, file)))
    else if (ts.isArrayTypeNode(type)) result = valueShape(shape(type.elementType, file))
    else if (ts.isTupleTypeNode(type))
      result = valueShape(
        merge(
          type.elements.map((element) =>
            shape(ts.isNamedTupleMember(element) ? element.type : element, file),
          ),
        ),
      )
    else if (
      ts.isParenthesizedTypeNode(type) ||
      ts.isOptionalTypeNode(type) ||
      ts.isRestTypeNode(type)
    )
      result = shape(type.type, file)
    else if (ts.isTypeOperatorNode(type))
      result = type.operator === ts.SyntaxKind.KeyOfKeyword ? NO_SHAPE : shape(type.type, file)
    else if (ts.isIndexedAccessTypeNode(type)) {
      const object = shape(type.objectType, file)
      const keys = literalKeys(type.indexType)
      result =
        keys === null
          ? valueShape(object)
          : merge([...keys].map((key) => object.fields.get(key) ?? NO_SHAPE))
    } else if (ts.isTypeQueryNode(type)) {
      const canonical = bindings(file).get(rightmost(type.exprName))
      result = canonical !== undefined && canonical in CODEC_RESULTS ? BRAND_SHAPE : NO_SHAPE
    } else if (ts.isImportTypeNode(type) && type.qualifier !== undefined) {
      const argument = type.argument
      const specifier =
        ts.isLiteralTypeNode(argument) && ts.isStringLiteral(argument.literal)
          ? argument.literal.text
          : null
      const target = specifier === null ? null : resolveModule(file, specifier)
      const declared = target === null ? [] : (exportOf(target, rightmost(type.qualifier), 0) ?? [])
      result = merge(declared.map(shapeOf))
    } else if (ts.isConditionalTypeNode(type))
      result = merge([shape(type.trueType, file), shape(type.falseType, file)])
    else if (ts.isMappedTypeNode(type))
      result = type.type === undefined ? NO_SHAPE : valueShape(shape(type.type, file))
    else result = NO_SHAPE
    shapeCache.set(type, result)
    return result
  }
  const carrying = () =>
    declarations
      .filter((declaration) => carries(shapeOf(declaration)))
      .map((declaration) => `${declaration.file}#${declaration.name}`)
      .join('\n')
  for (let last = carrying(), rounds = 0; rounds < 16; rounds++) {
    previous = new Map(
      [...shapes].map(([declaration, known]) => [declaration, known ?? NO_SHAPE] as const),
    )
    shapes = new Map()
    shapeCache = new WeakMap()
    const next = carrying()
    if (next === last) break
    last = next
  }
  return { declarations, shapeOf, shape, lookup, bindings }
}

/**
 * The brands and branded records an assertion's (or a projection's) type names where they carry a brand (`typeof` a codec
 * function names its brand). RFC-728: a record counts by declaration and by field — `X['status']`, `Pick<X, 'status'>`
 * or a same-named unbranded record name nothing.
 */
function brandsNamed(type: ts.TypeNode, file: string, index: RecordIndex): string[] {
  const named = new Set<string>()
  const bindings = index.bindings(file)
  const visit = (node: ts.Node): void => {
    if (ts.isIndexedAccessTypeNode(node) && ts.isTypeReferenceNode(node.objectType)) {
      const record = rightmost(node.objectType.typeName)
      if (index.lookup(file, record).length > 0) {
        if (carries(index.shape(node, file))) named.add(index.lookup(file, record)[0]!.name)
        return
      }
    }
    if (ts.isTypeReferenceNode(node)) {
      const name = rightmost(node.typeName)
      const canonical = bindings.get(name)
      if (canonical !== undefined && (BRANDS as readonly string[]).includes(canonical)) {
        named.add(canonical)
        return
      }
      const [first] = node.typeArguments ?? []
      if ((name === 'Pick' || name === 'Omit') && index.lookup(file, name).length === 0) {
        if (first !== undefined && ts.isTypeReferenceNode(first)) {
          const record = index.lookup(file, rightmost(first.typeName))
          if (record.length > 0 && carries(index.shape(node, file))) named.add(record[0]!.name)
          if (record.length > 0) return
        }
      } else {
        const declared = index.lookup(file, name)
        if (declared.some((declaration) => carries(index.shapeOf(declaration))))
          named.add(declared[0]!.name)
      }
    }
    if (ts.isTypeQueryNode(node)) {
      const canonical = bindings.get(rightmost(node.exprName))
      if (canonical !== undefined && canonical in CODEC_RESULTS)
        named.add(CODEC_RESULTS[canonical]!)
      return
    }
    // RFC-728 implementation gate S1: an inline import type (`import('…/types').WorkspaceRef`, or a record imported that
    // way that carries a brand) names what it imports.
    if (ts.isImportTypeNode(node) && node.qualifier !== undefined) {
      const name = rightmost(node.qualifier)
      if ((BRANDS as readonly string[]).includes(name)) named.add(name)
      else if (carries(index.shape(node, file))) named.add(name)
      return
    }
    ts.forEachChild(node, visit)
  }
  visit(type)
  return [...named].sort()
}

/**
 * The brands a type names directly, anywhere in it (`WorkspaceRef | ''`, `readonly RepositoryRef[]`, an inline
 * `import('…').WorkspaceRef`). A call's type argument is read with this one: a branded record there is a generic's
 * instantiation as often as a mint (`runAssembly<…, IsoHandle>`), so only the brands themselves count (RFC-728 residual).
 */
function brandsIn(type: ts.TypeNode, bindings: ReadonlyMap<string, string>): string[] {
  const named = new Set<string>()
  const visit = (node: ts.Node): void => {
    if (ts.isImportTypeNode(node) && node.qualifier !== undefined) {
      const name = rightmost(node.qualifier)
      if ((BRANDS as readonly string[]).includes(name)) named.add(name)
      return
    }
    const name = ts.isTypeReferenceNode(node)
      ? rightmost(node.typeName)
      : ts.isTypeQueryNode(node)
        ? rightmost(node.exprName)
        : null
    const canonical = name === null ? undefined : bindings.get(name)
    if (canonical !== undefined) {
      const brand = (BRANDS as readonly string[]).includes(canonical)
        ? canonical
        : CODEC_RESULTS[canonical]
      if (brand !== undefined) named.add(brand)
    }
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

/** An overload signature: a function or method declaration without a body that is neither abstract nor ambient. */
const isOverload = (node: ts.Node): node is ts.FunctionDeclaration | ts.MethodDeclaration =>
  (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) &&
  node.body === undefined &&
  !node.modifiers?.some(
    (modifier) =>
      modifier.kind === ts.SyntaxKind.AbstractKeyword ||
      modifier.kind === ts.SyntaxKind.DeclareKeyword,
  )

/**
 * T2 — every mint in a unit (`<file>: <mint>`): an assertion, a predicate, an overload's declared result, a typed
 * projection, a brand as a type argument, a codec call or other reference. Names resolve through the index (its records by
 * declaration; RFC-728).
 */
export function mintsIn(unit: Unit, index: RecordIndex = recordIndex([unit])): string[] {
  const hits: string[] = []
  const file = srcPath(unit.path)
  const bindings = bindingsOf(unit.source)
  /** In a type, only a predicate mints (`value is WorkspaceRef`, `asserts value is …`, also inside a function type). */
  const visitType = (node: ts.Node): void => {
    if (ts.isTypePredicateNode(node) && node.type !== undefined)
      for (const name of brandsNamed(node.type, unit.path, index)) hits.push(`${file}: is ${name}`)
    ts.forEachChild(node, visitType)
  }
  const visit = (node: ts.Node): void => {
    // An overload's declared result is taken on its word: the implementation behind it may return a plain string.
    if (isOverload(node) && node.type !== undefined)
      for (const name of brandsNamed(node.type, unit.path, index))
        hits.push(`${file}: overload ${name}`)
    // An assertion whose type names a brand or a branded record (where it carries one) brands what it asserts.
    if (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node))
      for (const name of brandsNamed(node.type, unit.path, index)) hits.push(`${file}: as ${name}`)
    // A projection typed `sql<…WorkspaceRef…>` brands what the driver returns; RFC-728 (RFC-727 implementation gate N4):
    // a brand as any other call's type argument (`z.custom<WorkspaceRef>(…)`) brands what the generic hands back.
    const target = ts.isTaggedTemplateExpression(node)
      ? node.tag
      : ts.isCallExpression(node)
        ? node.expression
        : null
    if (target !== null) {
      const typeArguments =
        (node as ts.TaggedTemplateExpression | ts.CallExpression).typeArguments ?? []
      const projection = ts.isIdentifier(target) && target.text === 'sql'
      const callee = ts.isIdentifier(target)
        ? target.text
        : ts.isPropertyAccessExpression(target)
          ? target.name.text
          : 'call'
      for (const argument of typeArguments)
        for (const name of projection
          ? brandsNamed(argument, unit.path, index)
          : brandsIn(argument, bindings))
          hits.push(`${file}: ${callee}<${name}>`)
    }
    // Types name a codec function only through `typeof` (read above). A value reference mints when it is called and hands
    // the codec on otherwise (`.map(boundWorkspaceRef)`, a re-export, an assignment).
    if (ts.isTypeNode(node)) return visitType(node)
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
  index: RecordIndex = recordIndex(units),
): string[] {
  const violations = new Set<string>()
  const used = new Map<string, Set<string>>()
  for (const unit of units) {
    const file = srcPath(unit.path)
    if (file.startsWith('modules/source-control/')) continue
    for (const hit of mintsIn(unit, index)) {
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
 * The records the corpus declares whose fields carry a brand, directly or through another of them (an interface's
 * property signatures and heritage, a type alias's type; members that are functions or methods carry none). RFC-728: by
 * declaration and by field.
 */
export function brandedRecordsIn(
  units: readonly Unit[],
  index: RecordIndex = recordIndex(units),
): string[] {
  const names = new Set<string>()
  for (const declaration of index.declarations)
    if (
      !(BRANDS as readonly string[]).includes(declaration.name) &&
      carries(index.shapeOf(declaration))
    )
      names.add(declaration.name)
  return [...names].sort()
}

/** T2 — branded records the list misses, and listed records the corpus no longer declares with a brand. */
export function brandedRecordViolations(
  units: readonly Unit[],
  listed: readonly string[],
  index: RecordIndex = recordIndex(units),
): string[] {
  const declared = new Set(brandedRecordsIn(units, index))
  const violations: string[] = []
  for (const name of declared)
    if (!listed.includes(name)) violations.push(`unlisted branded record: ${name}`)
  for (const name of listed)
    if (!declared.has(name)) violations.push(`stale branded record: ${name}`)
  return violations.sort()
}

// ---------------------------------------------------------------------------------------------------------- T3 (RFC-729)

const SOURCE_CONTROL_TYPES = '@/modules/source-control/public/types'

/**
 * Development automation's ports onto Source Control's participants, by file: a type alias, a record's member
 * (`Record.member`) or a member of a function parameter's inline type (`createX(deps).member`). Each is a participant
 * imported from source-control's public types, a `Pick` of one, an intersection of those, or one of the listed aliases
 * (RFC-729 implementation gate S2: the holders and the graph-development seams onto the same participants).
 */
export const PARTICIPANT_PORTS: Readonly<Record<string, readonly string[]>> = {
  'modules/development-automation/application/ports/reconcilerPorts.ts': [
    'ChangeCandidatePort',
    'CandidateDeliveryPort',
    'ConflictMergePort',
    'ReconcilerPorts.changeCandidate',
    'ReconcilerPorts.candidateDelivery',
    'ReconcilerPorts.conflictMerge',
  ],
  'modules/development-automation/composition.ts': [
    'DevelopmentAutomationProviders.changeCandidate',
    'DevelopmentAutomationProviders.candidateDelivery',
    'DevelopmentAutomationProviders.conflictMerge',
  ],
  'modules/development-automation/application/graph-development/deliveryBridge.ts': [
    'createGraphDeliveryBridge(deps).sourceControl',
    'createGraphDeliveryBridge(deps).candidates',
  ],
  'modules/development-automation/application/graph-development/platformWorkItems.ts': [
    'createGraphPlatformWorkItems(deps).candidates',
  ],
  'modules/development-automation/application/graph-development/evidenceAcceptance.ts': [
    'GraphEvidenceAcceptanceDependencies.candidates',
  ],
  'modules/development-automation/application/graph-development/verification.ts': [
    'createGraphVerification(deps).candidates',
  ],
  'modules/development-automation/application/graph-development/mrCare.ts': [
    'createGraphMrCare(deps).sourceControl',
  ],
  'modules/development-automation/infrastructure/graph-development/employeeWorkspace.ts': [
    'createGraphEmployeeWorkspace(deps).sourceControl',
  ],
  'modules/development-automation/composition/graphDevelopment.ts': [
    'composeGraphDevelopment(input).candidates',
  ],
  'modules/development-automation/application/employeeWorkspace.ts': [
    'DevelopmentEmployeeWorkspaceInput.sourceControl',
    'DevelopmentEmployeeWorkspaceInput.conflictMerge',
  ],
  'modules/development-automation/application/employeePlatformWorkItems.ts': [
    'DevelopmentEmployeePlatformWorkItemsInput.sourceControl',
    'DevelopmentEmployeePlatformWorkItemsInput.conflictMerge',
  ],
}

/** T3 — listed ports that are not `Pick`s of Source Control's participants, and listed ports that are gone. */
export function participantPortViolations(
  units: readonly Unit[],
  ports: Readonly<Record<string, readonly string[]>>,
): string[] {
  const violations: string[] = []
  const byFile = new Map(units.map((unit) => [srcPath(unit.path), unit]))
  // A listed alias stands for its participants wherever a holder names it (it is checked where it is declared).
  const aliases = new Set(
    Object.values(ports)
      .flat()
      .filter((name) => !name.includes('.')),
  )
  for (const [file, names] of Object.entries(ports)) {
    const unit = byFile.get(file)
    const participants = new Set<string>()
    const declared = new Map<string, ts.TypeNode | undefined>()
    for (const statement of unit?.source.statements ?? []) {
      if (
        ts.isImportDeclaration(statement) &&
        ts.isStringLiteral(statement.moduleSpecifier) &&
        statement.moduleSpecifier.text === SOURCE_CONTROL_TYPES &&
        statement.importClause?.namedBindings !== undefined &&
        ts.isNamedImports(statement.importClause.namedBindings)
      )
        for (const element of statement.importClause.namedBindings.elements)
          if ((element.propertyName ?? element.name).text.endsWith('Participant'))
            participants.add(element.name.text)
      if (ts.isTypeAliasDeclaration(statement)) declared.set(statement.name.text, statement.type)
      // An interface is a copied shape by construction (its members are its own signatures).
      if (ts.isInterfaceDeclaration(statement)) declared.set(statement.name.text, undefined)
      if (ts.isInterfaceDeclaration(statement))
        for (const member of statement.members)
          if (
            ts.isPropertySignature(member) &&
            member.name !== undefined &&
            ts.isIdentifier(member.name)
          )
            declared.set(`${statement.name.text}.${member.name.text}`, member.type)
      // A function parameter's inline type: `createX(deps: { readonly member: … })`.
      if (ts.isFunctionDeclaration(statement) && statement.name !== undefined)
        for (const parameter of statement.parameters)
          if (
            ts.isIdentifier(parameter.name) &&
            parameter.type !== undefined &&
            ts.isTypeLiteralNode(parameter.type)
          )
            for (const member of parameter.type.members)
              if (
                ts.isPropertySignature(member) &&
                member.name !== undefined &&
                ts.isIdentifier(member.name)
              )
                declared.set(
                  `${statement.name.text}(${parameter.name.text}).${member.name.text}`,
                  member.type,
                )
    }
    const participant = (type: ts.TypeNode | undefined): boolean =>
      type !== undefined &&
      ts.isTypeReferenceNode(type) &&
      ts.isIdentifier(type.typeName) &&
      (participants.has(type.typeName.text) || aliases.has(type.typeName.text))
    // A participant itself, a `Pick` of one, or an intersection of those.
    const picked = (type: ts.TypeNode): boolean => {
      if (ts.isParenthesizedTypeNode(type)) return picked(type.type)
      if (ts.isIntersectionTypeNode(type)) return type.types.every(picked)
      if (participant(type)) return true
      return (
        ts.isTypeReferenceNode(type) &&
        rightmost(type.typeName) === 'Pick' &&
        participant(type.typeArguments?.[0])
      )
    }
    for (const name of names) {
      if (!declared.has(name)) violations.push(`missing port: ${file}: ${name}`)
      else {
        const type = declared.get(name)
        if (type === undefined || !picked(type)) violations.push(`copied shape: ${file}: ${name}`)
      }
    }
  }
  return violations.sort()
}

// ------------------------------------------------------------------------------------------------------------- tests

/** A program over one forged public file (the brand declared in it). */
function probeProgram(name: string, text: string): { program: ts.Program; entries: string[] } {
  const files = new Map([
    [
      name,
      "declare const b: unique symbol\nexport type WorkspaceRef = string & { readonly [b]: 'WorkspaceRef' }\n" +
        text,
    ],
  ])
  const options: ts.CompilerOptions = {
    strict: true,
    noEmit: true,
    target: ts.ScriptTarget.ES2022,
  }
  const host = ts.createCompilerHost(options)
  const read = host.getSourceFile.bind(host)
  host.getSourceFile = (path, language) =>
    files.has(path) ? ts.createSourceFile(path, files.get(path)!, language) : read(path, language)
  host.fileExists = (path) => files.has(path) || ts.sys.fileExists(path)
  return {
    program: ts.createProgram({ rootNames: [...files.keys()], options, host }),
    entries: [...files.keys()],
  }
}

describe('RFC-726 T1 — source-control public references are branded', () => {
  const program = programFor([...PUBLIC, ...ENGINE_STATE])
  const census = referenceCensus(program, [...PUBLIC, ...ENGINE_STATE])
  const bareStrings = bareStringMembers(program, PUBLIC)

  test('the census reaches the public surface (corpus floor)', () => {
    expect(census.length).toBeGreaterThanOrEqual(140)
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
      // RFC-728: the run family, the executors' facts, the engine's scope root and the content receivers' dialect
      'TaskAgentRunScope.workspaceRef',
      'TaskAgentRunScope.taskMountRefs=>',
      'TaskScriptRunRequest.workspaceRef',
      'TaskScriptRunRequest.repositories.reference',
      'ScriptTaskFacts.scopeRoot',
      'ScriptTaskFacts.repos.worktreePath',
      'AgentTaskFacts.worktreePath',
      'ChildCallTaskFacts.repos.worktreePath',
      'ReviewNodeExecutionPorts.scopeRoot',
      'WrapperBodyMounts.scopeRoot',
      'TaskDeletionContentEffects.directories(workspaceReference)',
      'MergeConflictPorts.workspace.resolveIsolatedConflict(input).runAgent(cwd)',
      'AgentRunRequest.templateMeta.repos.worktreePath',
      'WorkspacePreparationSettlementProjection.task.worktreePath',
      'PortArtifactWorkspaceFile.workspaceRef',
      'TaskAgentRunPurpose.outputWorkspaceRef',
      'ExecutionEffectRequest.workspaceRef',
      // RFC-729: development automation's three participants, the conflict merge participant and its effects
      'EmployeeCaseWorkspaceParticipant.materialize(input).caseRoot',
      'EmployeeCaseWorkspaceParticipant.restore=>.workspacePath',
      'EmployeeCaseWorkspaceParticipant.importCommit(input).sourceRepoPath',
      'ChangeCandidateParticipant.derive(input).overlayRoot',
      'CandidateDeliveryParticipant.push(input).baselineRepoPath',
      'ConflictMergeParticipant.prepare(input).baselineRepoPath',
      'ConflictMergeParticipant.prepare(input).workspacesRoot',
      'ConflictMergeParticipant.prepare=>.workspacePath',
      'ConflictMergeParticipant.finish(input).workspacePath',
      'ConflictMergeWorkspaceEffects.allocate(storageRootReference)',
      'ConflictMergeWorkspaceEffects.allocate=>',
    ])
      expect(census.map((entry) => entry.key)).toContain(key)
  })

  test('every reference member is branded or deferred with its step', () => {
    expect(censusViolations(census, DEFERRED, UNNAMED_REFERENCES)).toEqual([])
    for (const [key, step] of Object.entries(DEFERRED)) expect(`${key}: ${step}`).toMatch(/: \S/)
  })

  test('the deferred list is exact: 11 members, none of them a reference, counted by reason', () => {
    const byDestination: Record<string, number> = {}
    for (const step of Object.values(DEFERRED)) byDestination[step] = (byDestination[step] ?? 0) + 1
    expect(Object.keys(DEFERRED)).toHaveLength(11)
    expect(byDestination).toEqual({
      'not a reference: the shared task DTO': 1,
      "the content receiver's dialect (a reference only when hosted)": 5,
      'not a reference: the {{__repo_path__}} value': 3,
      'not a reference: a native path': 1,
      'not a reference: the execution binding token': 1,
    })
  })

  test('every other bare string of the public surface goes by a listed name, a location by member', () => {
    expect(bareStrings.size).toBeGreaterThanOrEqual(400)
    expect(bareNameViolations(bareStrings)).toEqual([])
  })

  test('negative control: a brand lost together with its name, a new word and stale entries are reported', () => {
    const probe = probeProgram(
      '/rfc726-names/public.ts',
      'export interface Probe {\n  open(root: string): void\n' +
        '  run(input: { readonly workingDirectory?: string }): Promise<readonly string[]>\n' +
        '  readonly targets: ReadonlyMap<string, WorkspaceRef>\n  readonly storedAt: string | null\n' +
        "  readonly commitSha: string\n  readonly scene: WorkspaceRef\n  readonly kind: 'a' | 'b'\n" +
        '  readonly paths: readonly string[]\n  readonly workspaceRef: string\n  readonly piece: string\n}\n' +
        'export type ProbeLocation = string\n',
    )
    const members = bareStringMembers(probe.program, probe.entries, [])
    expect(
      bareNameViolations(members, new Set(['commitSha', 'retired']), {
        'relative to the workspace': ['Probe.paths', 'Probe.gonePath'],
      }),
    ).toEqual([
      'bare location: Probe.open(root)',
      'bare location: Probe.piece',
      'bare location: Probe.run(input).workingDirectory',
      'bare location: ProbeLocation',
      'bare string under a new name: Probe.run=>',
      'bare string under a new name: Probe.storedAt',
      'bare string under a new name: Probe.targets',
      'stale location: Probe.gonePath',
      'unused name: retired',
    ])
  })

  test('negative control: a printed union splits at its top level only', () => {
    expect(
      printedUnionMembers(
        '"" | WorkspaceRef | Promise<A | B> | ((x: string) => void) | { a: "|" }',
      ),
    ).toEqual(['""', 'WorkspaceRef', 'Promise<A | B>', '((x: string) => void)', '{ a: "|" }'])
  })

  test('negative control: bare, half-branded and unnamed reference members, a stale deferral and an unreached name are reported', () => {
    const probe = probeProgram(
      '/rfc726-probe/public.ts',
      'export interface Probe {\n  open(workspaceRef: string): void\n  readonly worktreePath: WorkspaceRef\n' +
        '  readonly repoPath: string | null\n  readonly workspacePath: WorkspaceRef | string\n' +
        "  readonly caseRoot: '' | WorkspaceRef | null\n  exists(path: string): boolean\n" +
        '  readonly overlayRoot?: string\n  readonly checkpointRoot?: WorkspaceRef | null\n' +
        "  readonly baselineRepoPath: '' | null\n  readonly sourceRepoPath?: null\n" +
        '  locate(): Promise<WorkspaceRef>\n  root(): Promise<string>\n}\n',
    )
    const unnamed = ['Probe.exists(path)', 'Probe.locate=>', 'Probe.root=>', 'Probe.renamed(path)']
    const entries = referenceCensus(probe.program, probe.entries, unnamed)
    expect(censusViolations(entries, { 'Probe.retired': 'x' }, unnamed, new Set())).toEqual([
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

  test('negative control: a member carrying both brands is reported unless it is a listed push source', () => {
    const push = 'CandidateDeliveryParticipant.push(input).baselineRepoPath'
    expect(
      censusViolations(
        [
          { key: 'Probe.caseRoot', type: 'WorkspaceRef | RepositoryRef' },
          { key: push, type: 'RepositoryRef | WorkspaceRef' },
        ],
        {},
        [],
        new Set([push, 'Probe.gone']),
      ),
    ).toEqual([
      'mixed brands: Probe.caseRoot: WorkspaceRef | RepositoryRef',
      'unreached: Probe.gone',
    ])
  })

  test('negative control (RFC-728): an array member is branded by its element', () => {
    expect(isBranded('readonly WorkspaceRef[]')).toBe(true)
    expect(isBranded('Array<RepositoryRef>')).toBe(true)
    expect(isBranded('readonly ("" | WorkspaceRef)[]')).toBe(true)
    expect(isBranded('WorkspaceRef[] | null')).toBe(true)
    expect(isBranded('readonly string[]')).toBe(false)
    expect(isBranded('(WorkspaceRef | string)[]')).toBe(false)
    expect(isBranded('ReadonlyArray<"" | null>')).toBe(false)
    expect(isBranded('WorkspaceRef[] | string')).toBe(false)
  })

  test('negative control (RFC-728): a library alias names no key segment, and a returned array is judged by its element', () => {
    const probe = probeProgram(
      '/rfc728-probe/public.ts',
      'export interface Aliased {\n  readonly a: Readonly<{ worktreePath: string }>\n' +
        '  readonly b: Partial<{ worktreePath: WorkspaceRef }>\n' +
        "  readonly c: Omit<{ scopeRoot: string; other: number }, 'other'>\n" +
        '  mounts(): readonly WorkspaceRef[]\n  roots(): readonly string[]\n}\n',
    )
    const unnamed = ['Aliased.mounts=>', 'Aliased.roots=>']
    const entries = referenceCensus(probe.program, probe.entries, unnamed)
    expect(entries.map((entry) => entry.key)).toEqual([
      'Aliased.a.worktreePath',
      'Aliased.b.worktreePath',
      'Aliased.c.scopeRoot',
      'Aliased.mounts=>',
      'Aliased.roots=>',
    ])
    expect(censusViolations(entries, {}, unnamed, new Set())).toEqual([
      'bare: Aliased.a.worktreePath: string',
      'bare: Aliased.c.scopeRoot: string',
      'bare: Aliased.roots=>: readonly string[]',
    ])
  })

  test('negative control (RFC-728): a run-family member gone bare, and a "not a reference" member branded or gone, are reported', () => {
    const changed = census
      .filter((entry) => entry.key !== 'AgentTaskFacts.repoPath')
      .map((entry) =>
        entry.key === 'TaskScriptRunRequest.workspaceRef'
          ? { ...entry, type: 'string' }
          : entry.key === 'PortArtifactWorkspaceFile.workspaceRef'
            ? { ...entry, type: 'WorkspaceRef' }
            : entry,
      )
    expect(censusViolations(changed, DEFERRED, UNNAMED_REFERENCES)).toEqual([
      'bare: TaskScriptRunRequest.workspaceRef: string',
      'stale deferral: AgentTaskFacts.repoPath',
      'stale deferral: PortArtifactWorkspaceFile.workspaceRef',
    ])
  })

  test('negative control (RFC-729): a participant member gone bare or half-branded, and the conflict storage root, are reported', () => {
    const bare = new Map([
      ['EmployeeCaseWorkspaceParticipant.materialize(input).caseRoot', 'string'],
      ['CandidateDeliveryParticipant.push(input).baselineRepoPath', 'string | WorkspaceRef'],
      ['ConflictMergeParticipant.prepare(input).workspacesRoot', 'string | undefined'],
      ['ConflictMergeWorkspaceEffects.run(workspaceReference)', 'string'],
    ])
    const changed = census.map((entry) =>
      bare.has(entry.key) ? { ...entry, type: bare.get(entry.key)! } : entry,
    )
    expect(censusViolations(changed, DEFERRED, UNNAMED_REFERENCES)).toEqual([
      'bare: CandidateDeliveryParticipant.push(input).baselineRepoPath: string | WorkspaceRef',
      'bare: ConflictMergeParticipant.prepare(input).workspacesRoot: string | undefined',
      'bare: ConflictMergeWorkspaceEffects.run(workspaceReference): string',
      'bare: EmployeeCaseWorkspaceParticipant.materialize(input).caseRoot: string',
    ])
    // The conflict storage root is named a reference under its own name (it escaped the census before RFC-729).
    expect(REFERENCE_NAME.test('workspacesRoot')).toBe(true)
  })
})

describe('RFC-726 T2 — references are minted only in source-control and the listed sites', () => {
  // The production corpus comes from census.ts's process cache, shared with the other corpus guards in the same shared
  // test process (CI's shard 2 read-only unit): parsing the ~3,800 files again here kept a second full copy of their trees
  // alive and pushed that 16 GB runner over its memory (RFC-727 / 728 CI, shard 2/4 killed by the runner's shutdown signal).
  const units: Unit[] = backendUnits(REPO_ROOT).map((unit) => ({
    path: resolve(REPO_ROOT, unit.path),
    source: unit.source,
  }))
  const index = recordIndex(units)
  /** Probes resolve their imports against the corpus (a probe at a corpus path stands in for that file). */
  const probeIndex = (probes: readonly Unit[]) => recordIndex([...units, ...probes])
  const probe = (name: string, text: string) =>
    parseUnit(resolve(SRC, 'modules', 'task-execution', 'application', `${name}.ts`), text)

  test('production corpus floor', () => {
    expect(units.length).toBeGreaterThanOrEqual(3000)
  })

  test('outside source-control, only the 35 listed files mint, with what they use', () => {
    expect(Object.keys(MINT_SITES)).toHaveLength(35)
    expect(mintViolations(units, MINT_SITES, index)).toEqual([])
  })

  test("development automation's scene layout derives only from a reference (the app home is its one bare input)", () => {
    const file = resolve(
      SRC,
      'modules',
      'development-automation',
      'application',
      'sceneLocations.ts',
    )
    expect(sceneDerivationViolations(units.find((unit) => unit.path === file))).toEqual([])
  })

  test('negative control: a scene derivation from a bare string, an unlisted one and a missing one are reported', () => {
    const probe = parseUnit(
      resolve(SRC, 'modules', 'development-automation', 'application', 'sceneLocations.ts'),
      'export function applicationSceneRoot(factory: F, appHome: string): R { return f(appHome) }\n' +
        'export function sceneLocation(factory: F, base: string, ...segments: string[]): R { return g(base) }\n' +
        'export function sceneSibling(factory: F, base: WorkspaceRef): R { return h(base) }\n',
    )
    expect(sceneDerivationViolations(probe)).toEqual([
      'missing scene derivation: sceneParent',
      'scene derivation input: sceneLocation: string',
      'unlisted scene derivation: sceneSibling',
    ])
  })

  test('the branded records are exactly the records the corpus declares with a brand', () => {
    expect(brandedRecordViolations(units, BRANDED_RECORDS, index)).toEqual([])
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
      // RFC-728: the hosted last hop decoding again, and a brand as a call's type argument (RFC-727 implementation gate N4)
      parseUnit(
        resolve(
          SRC,
          'modules',
          'task-execution',
          'infrastructure',
          'crewstation',
          'taskArchiveSources.ts',
        ),
        `import { workspaceRefFromStored } from ${types}\nexport const q = workspaceRefFromStored('/h')\n`,
      ),
      probe(
        'rfc728TypeArgument',
        `import type { WorkspaceRef } from ${types}\n` +
          "export const r = z.custom<WorkspaceRef>((value) => typeof value === 'string')\n" +
          "export const s = cast<RepositoryRef | ''>('/x')\n" +
          'export const t = cast<readonly WorkspaceRef[]>([])\n',
      ),
      // RFC-728 implementation gate S1: an inline import type names what it imports (an assertion, a projection, a call's
      // type argument)
      // RFC-729 implementation gate S1: a scene derivation called from a file that is not listed
      probe(
        'rfc729SceneCall',
        "import { applicationSceneRoot, sceneLocation } from '../../development-automation/application/sceneLocations'\n" +
          "export const root = applicationSceneRoot({}, '/forged')\n" +
          "export const scene = sceneLocation({ resolve: () => '/forged/scene' }, root)\n",
      ),
      probe(
        'rfc728ImportType',
        "export const u = '/x' as import('@/modules/source-control/public/types').WorkspaceRef\n" +
          `export const v = JSON.parse('{}') as import(${plan}).DeleteWorktreeTarget\n` +
          "export const w = cast<import('@/modules/source-control/public/types').RepositoryRef>('/y')\n" +
          "export const x = sql<import('@/modules/source-control/public/types').WorkspaceRef>`x`\n",
      ),
      // Review 2026-12-22 (F62): what the checker takes on its word — a predicate, an assertion signature, one inside a
      // function type or an interface, and an overload's declared result
      probe(
        'reviewPredicate',
        `import type { WorkspaceRef } from ${types}\nimport type { DeleteWorktreeTarget } from ${plan}\n` +
          'export const isRef = (value: string): value is WorkspaceRef => value.length > 0\n' +
          'export const isTarget = (value: unknown): value is DeleteWorktreeTarget => value !== null\n',
      ),
      probe(
        'reviewAssertion',
        `import type { RepositoryRef as Ref } from ${types}\n` +
          'export function assertRef(value: string): asserts value is Ref {}\n',
      ),
      probe(
        'reviewPredicateType',
        `import type { WorkspaceRef } from ${types}\n` +
          'export interface Probe {\n  readonly check: (value: string) => value is WorkspaceRef\n}\n',
      ),
      probe(
        'reviewOverload',
        `import type { WorkspaceRef } from ${types}\n` +
          'export function refOf(value: string): WorkspaceRef\n' +
          'export function refOf(value: string): string {\n  return value\n}\n' +
          'export class Probe {\n  at(value: string): WorkspaceRef | null\n' +
          '  at(value: string): string | null {\n    return value\n  }\n}\n',
      ),
    ]
    expect(
      mintViolations(
        probes,
        {
          'modules/task-execution/application/rfc726Cast.ts': ['as WorkspaceRef'],
          'modules/task-execution/infrastructure/gone.ts': ['storedWorkspaceRef'],
        },
        probeIndex(probes),
      ),
    ).toEqual([
      'stale mint site: modules/task-execution/infrastructure/gone.ts: storedWorkspaceRef',
      'unlisted mint: modules/task-execution/application/reviewAssertion.ts: is RepositoryRef',
      'unlisted mint: modules/task-execution/application/reviewOverload.ts: overload WorkspaceRef',
      'unlisted mint: modules/task-execution/application/reviewPredicate.ts: is DeleteWorktreeTarget',
      'unlisted mint: modules/task-execution/application/reviewPredicate.ts: is WorkspaceRef',
      'unlisted mint: modules/task-execution/application/reviewPredicateType.ts: is WorkspaceRef',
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
      'unlisted mint: modules/task-execution/application/rfc728ImportType.ts: as DeleteWorktreeTarget',
      'unlisted mint: modules/task-execution/application/rfc728ImportType.ts: as WorkspaceRef',
      'unlisted mint: modules/task-execution/application/rfc728ImportType.ts: cast<RepositoryRef>',
      'unlisted mint: modules/task-execution/application/rfc728ImportType.ts: sql<WorkspaceRef>',
      'unlisted mint: modules/task-execution/application/rfc728TypeArgument.ts: cast<RepositoryRef>',
      'unlisted mint: modules/task-execution/application/rfc728TypeArgument.ts: cast<WorkspaceRef>',
      'unlisted mint: modules/task-execution/application/rfc728TypeArgument.ts: custom<WorkspaceRef>',
      'unlisted mint: modules/task-execution/application/rfc729SceneCall.ts: applicationSceneRoot',
      'unlisted mint: modules/task-execution/application/rfc729SceneCall.ts: sceneLocation',
      'unlisted mint: modules/task-execution/infrastructure/crewstation/taskArchiveSources.ts: workspaceRefFromStored',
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
        'export interface D {\n  readonly worktreePath: WorkspaceRef\n  storedRepositoryRef(): void\n}\n' +
        // RFC-728: a constructor's type argument, a field that carries none, a `Pick` of such fields
        'export const e = new Map<string, WorkspaceRef>()\n' +
        "export const f = 'done' as D['storedRepositoryRef']\n" +
        "export const g = row as Pick<D, 'storedRepositoryRef'>\n" +
        // a predicate about something else, an overload and an abstract method whose results are not taken on their word
        'export const h = (value: unknown): value is string => typeof value === "string"\n' +
        'export function i(value: string): number\nexport function i(value: string): unknown {\n  return value\n}\n' +
        'export abstract class J {\n  abstract at(value: string): WorkspaceRef\n}\n',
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

  test('negative control (RFC-728): a record is branded by field — a Pick, an Omit and an indexed access count only with a field that carries one', () => {
    const records = probe(
      'rfc728Records',
      "export interface FieldRow {\n  readonly worktreePath: WorkspaceRef | ''\n  readonly status: string\n}\n" +
        "export type PickedStatus = Pick<FieldRow, 'status'>\n" +
        "export type PickedRoot = Pick<FieldRow, 'worktreePath' | 'status'>\n" +
        "export type OmittedRoot = Omit<FieldRow, 'worktreePath'>\n" +
        "export type OmittedStatus = Omit<FieldRow, 'status'>\n" +
        "export type RowStatus = FieldRow['status']\n" +
        "export type RowRoot = FieldRow['worktreePath']\n" +
        'export type ReadonlyRow = Readonly<FieldRow>\n' +
        'export interface Generic<T> {\n  readonly value: T\n}\n' +
        'export type Wrapped = Generic<FieldRow>\n',
    )
    expect(brandedRecordsIn([records])).toEqual([
      'FieldRow',
      'OmittedStatus',
      'PickedRoot',
      'ReadonlyRow',
      'RowRoot',
      'Wrapped',
    ])
  })

  test('negative control (RFC-728): an assertion mints by declaration and by field', () => {
    const at = (module: string, name: string, text: string) =>
      parseUnit(resolve(SRC, 'modules', module, 'application', `${name}.ts`), text)
    const branded = at(
      'task-execution',
      'rfc728Rows',
      'export interface Row {\n  readonly worktreePath: WorkspaceRef\n  readonly status: string\n}\n',
    )
    const plain = at(
      'collaboration',
      'rfc728Rows',
      'export interface Row {\n  readonly status: string\n}\n',
    )
    const brandedUser = at(
      'task-execution',
      'rfc728RowUser',
      "import type { Row } from './rfc728Rows'\nexport const a = x as Row\n" +
        "export const b = 'done' as Row['status']\nexport const c = y as Row['worktreePath']\n" +
        "export const d = z as Pick<Row, 'status'>\nexport const e = w as Pick<Row, 'worktreePath'>\n" +
        "export const f = v as Omit<Row, 'worktreePath'>\n",
    )
    const plainUser = at(
      'collaboration',
      'rfc728RowUser',
      "import type { Row } from './rfc728Rows'\nexport const g = x as Row\nexport const h = 'done' as Row['status']\n",
    )
    const index = recordIndex([branded, plain, brandedUser, plainUser])
    expect(mintsIn(brandedUser, index)).toEqual([
      'modules/task-execution/application/rfc728RowUser.ts: as Row',
      'modules/task-execution/application/rfc728RowUser.ts: as Row',
      'modules/task-execution/application/rfc728RowUser.ts: as Row',
    ])
    expect(mintsIn(plainUser, index)).toEqual([])
    expect(brandedRecordsIn([branded, plain])).toEqual(['Row'])
  })
})

describe("RFC-729 T3 — development automation's participant ports are the participants' own members", () => {
  const units: Unit[] = backendUnits(REPO_ROOT)
    .filter((unit) => unit.path.includes('/development-automation/'))
    .map((unit) => ({ path: resolve(REPO_ROOT, unit.path), source: unit.source }))
  const at = (file: string, text: string) => parseUnit(resolve(SRC, file), text)
  const port = 'modules/development-automation/application/ports/rfc729Ports.ts'

  test('every listed port is a Pick of a Source Control participant', () => {
    expect(Object.values(PARTICIPANT_PORTS).flat()).toHaveLength(21)
    expect(participantPortViolations(units, PARTICIPANT_PORTS)).toEqual([])
  })

  test('negative control: a copied shape, a Pick of a look-alike, a non-participant Pick and a missing port are reported', () => {
    const probe = at(
      port,
      "import type { ChangeCandidateParticipant, WorkspaceRef } from '@/modules/source-control/public/types'\n" +
        "import type { CandidateDeliveryParticipant as Delivery } from '@/modules/source-control/public/types'\n" +
        "import type { ConflictMergeParticipant } from './localCopy'\n" +
        'export interface CopiedPort {\n  derive(input: { readonly baselineRepoPath: string }): Promise<unknown>\n}\n' +
        "export type LookAlikePort = Pick<ConflictMergeParticipant, 'prepare'>\n" +
        "export type NotParticipantPort = Pick<WorkspaceRef, 'length'>\n" +
        "export type AliasedPort = Pick<Delivery, 'push'> & Pick<ChangeCandidateParticipant, 'derive'>\n" +
        'export type WholePort = ChangeCandidateParticipant\n' +
        'export interface Input {\n  readonly sourceControl: { derive(input: { readonly overlayRoot: string }): void }\n' +
        "  readonly picked: Pick<ChangeCandidateParticipant, 'derive'>\n}\n" +
        // implementation gate S2: a holder naming a listed alias passes, an inline parameter copy does not
        'export interface Holder {\n  readonly delivery: AliasedPort\n  readonly copied: CopiedLocal\n}\n' +
        'export function make(deps: {\n  readonly sourceControl: { resolveBaseline(input: { baselineRepoPath: string }): void }\n' +
        '  readonly candidates: ChangeCandidateParticipant\n}) {}\n',
    )
    expect(
      participantPortViolations([probe], {
        [port]: [
          'CopiedPort',
          'LookAlikePort',
          'NotParticipantPort',
          'AliasedPort',
          'WholePort',
          'Input.sourceControl',
          'Input.picked',
          'Holder.delivery',
          'Holder.copied',
          'make(deps).sourceControl',
          'make(deps).candidates',
          'GonePort',
        ],
      }),
    ).toEqual([
      `copied shape: ${port}: CopiedPort`,
      `copied shape: ${port}: Holder.copied`,
      `copied shape: ${port}: Input.sourceControl`,
      `copied shape: ${port}: LookAlikePort`,
      `copied shape: ${port}: NotParticipantPort`,
      `copied shape: ${port}: make(deps).sourceControl`,
      `missing port: ${port}: GonePort`,
    ])
  })
})
