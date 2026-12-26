// RFC-725 (RFC-294 W5 step two, upper half) — exit rules G1–G5 of handing out only participants and types on source-
// control's public surface.
//
// Why this guard exists: source-control's `public/*` re-exported path-based local implementations (the node-run snapshot
// rollback, the worktree change count, the local revision content and its contained read, the hosted owner parser), its
// `composition.ts` offered three RFC-308 path binders with no reader outside the module, both deployments bound the local
// git functions (task-execution's canonical delta, bootstrap's cross-context closure), the hosted adapters took `locate` /
// `reference` closures from bootstrap, and task-execution handed source-control its app home as the storage root and
// scanned `{appHome}/worktrees` itself. Without this guard any of those can come back while every behaviour test stays
// green (the values are the same on a standalone host).
//
// G1: no `public/*` file of source-control imports or re-exports from its `infrastructure/**` or `composition/**`.
// G2: `composition.ts` offers none of the three RFC-308 path binders.
// G3: no production source outside source-control names `storageRootRef`; the stale-preparation reclaim (and the
//     `{appHome}/worktrees` scan) is declared only in source-control.
// G4: `WorkspaceLocations` / `hostedVolumeLocation` are named outside source-control only by the listed adapters
//     (RFC-733: development automation's four hosted adapters joined them; the last hop itself is source-control's).
// G6 (RFC-733): the hosted workspace owner hands out no `locate` / `reference` closure next to its participant, and no
//     production code outside source-control spells the hosted reference's scheme: what a reference names is asked for.
// G5: the deployment-independent assemblies and the daemon roots import no local git implementation; only the standalone
//     profile selects `createLocalWorkspaceGitOperations`.
// Every detector is also fed a negative control.
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import ts from 'typescript'

import { repositoryText, repoTsFiles, sourceUnit } from './census'
import * as sourceControlComposition from '@/modules/source-control/composition'

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..', '..')
const SRC = resolve(REPO_ROOT, 'packages', 'backend', 'src')
const MODULES = resolve(SRC, 'modules')
const SC = resolve(MODULES, 'source-control')
const slash = (path: string) => path.split('\\').join('/')
const srcPath = (path: string) => slash(relative(SRC, path))

interface Unit {
  readonly path: string
  readonly source: ts.SourceFile
}

/** A source text and its tree (the shared one for a repository file); the negative controls feed fabricated sources through it. */
function parseUnit(path: string, text: string): Unit {
  return { path, source: sourceUnit(path, text).source }
}
const readUnit = (path: string): Unit => parseUnit(path, repositoryText(path))

const PRODUCTION: readonly Unit[] = repoTsFiles(SRC).map(readUnit)
const unitAt = (path: string): Unit => {
  const found = PRODUCTION.find((unit) => srcPath(unit.path) === path)
  if (found === undefined) throw new Error(`rfc725 guard: no production file ${path}`)
  return found
}

/** Every module specifier of an import or re-export statement, resolved to a `src/`-relative path. */
function specifierTargets(unit: Unit): string[] {
  const out: string[] = []
  for (const statement of unit.source.statements) {
    if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) continue
    const specifier = statement.moduleSpecifier
    if (specifier === undefined || !ts.isStringLiteral(specifier)) continue
    const text = specifier.text
    if (text.startsWith('@/')) out.push(text.slice(2))
    else if (text.startsWith('.')) out.push(srcPath(resolve(dirname(unit.path), text)))
  }
  return out
}

/** G1 — `<public file> -> <target>` for each specifier into source-control's infrastructure or composition. */
export function publicInternalSpecifiers(unit: Unit): string[] {
  return specifierTargets(unit)
    .filter((target) => /^modules\/source-control\/(infrastructure|composition)(\/|$)/.test(target))
    .map((target) => `${srcPath(unit.path)} -> ${target}`)
}

/** Names a file declares and exports (or re-exports) at module level. */
function exportedNames(unit: Unit): string[] {
  const names: string[] = []
  for (const statement of unit.source.statements) {
    if (ts.isExportDeclaration(statement)) {
      const clause = statement.exportClause
      if (clause !== undefined && ts.isNamedExports(clause))
        for (const element of clause.elements) names.push(element.name.text)
      continue
    }
    const exported = ts
      .getModifiers(statement as ts.HasModifiers)
      ?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
    if (exported !== true) continue
    if (
      (ts.isFunctionDeclaration(statement) ||
        ts.isClassDeclaration(statement) ||
        ts.isInterfaceDeclaration(statement) ||
        ts.isTypeAliasDeclaration(statement)) &&
      statement.name !== undefined
    )
      names.push(statement.name.text)
    if (ts.isVariableStatement(statement))
      for (const declaration of statement.declarationList.declarations)
        if (ts.isIdentifier(declaration.name)) names.push(declaration.name.text)
  }
  return names
}

const RFC308_BINDERS = [
  'bindWorkspaceExcludeParticipant',
  'bindRepositoryCommitParticipant',
  'ensureBoundPlatformWorkspaceDirectory',
] as const

/** G2 — the RFC-308 binders a composition entry still offers. */
export function offeredBinders(unit: Unit): string[] {
  const names = new Set(exportedNames(unit))
  return RFC308_BINDERS.filter((name) => names.has(name))
}

/** Identifiers in code (comments are not code) of a file, with a predicate. */
function identifiers(unit: Unit, accept: (text: string) => boolean): string[] {
  const hits: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && accept(node.text)) hits.push(`${srcPath(unit.path)}:${node.text}`)
    ts.forEachChild(node, visit)
  }
  visit(unit.source)
  return hits
}

const insideSourceControl = (unit: Unit) => srcPath(unit.path).startsWith('modules/source-control/')

/** G3 — production sources outside source-control that name the storage root or declare the reclaim. */
export function storageRootOwnership(units: readonly Unit[]): string[] {
  const hits: string[] = []
  for (const unit of units) {
    if (insideSourceControl(unit)) continue
    hits.push(...identifiers(unit, (text) => text === 'storageRootRef'))
    hits.push(...identifiers(unit, (text) => text === 'reclaimStalePrepArtifacts'))
  }
  return hits
}

/** G4 — the adapters (outside source-control) allowed to name the location participant. */
const LOCATION_ADAPTERS = new Set([
  'modules/development-automation/infrastructure/crewstation/crewstationEvidence.ts',
  'modules/development-automation/infrastructure/crewstation/crewstationEvidenceStaging.ts',
  'modules/development-automation/infrastructure/crewstation/crewstationVerification.ts',
  'modules/development-automation/infrastructure/crewstation/crewstationWorkspace.ts',
  'modules/task-execution/composition/crewstationArchive.ts',
  'modules/task-execution/composition/crewstationExecution.ts',
  'modules/task-execution/composition/crewstationTaskRunSelection.ts',
  'modules/task-execution/infrastructure/crewstation/executionWorkspaces.ts',
  // Which executions work in a directory Source Control is about to make again.
  'modules/task-execution/infrastructure/crewstation/isolationExecutions.ts',
  'modules/task-execution/infrastructure/crewstation/portArtifactContent.ts',
  'modules/task-execution/infrastructure/crewstation/taskAgentRunScope.ts',
  'modules/task-execution/infrastructure/crewstation/taskArchiveSources.ts',
  'modules/task-execution/infrastructure/crewstation/taskDeletionContent.ts',
  'modules/task-execution/infrastructure/crewstation/volumeActivity.ts',
])

/** G4 — files outside source-control and the adapter list that name the location participant. */
export function locationReaders(units: readonly Unit[]): string[] {
  const hits: string[] = []
  for (const unit of units) {
    if (insideSourceControl(unit) || LOCATION_ADAPTERS.has(srcPath(unit.path))) continue
    hits.push(
      ...identifiers(
        unit,
        (text) =>
          text === 'WorkspaceLocations' ||
          text === 'WorkspaceLocation' ||
          text === 'hostedVolumeLocation',
      ),
    )
  }
  return hits
}

/**
 * G6 — everything the hosted workspace owner hands out. A location closure came back under another name would be one more
 * member, so the list is exact: whoever adds a member states here what it is for.
 */
const OWNER_MEMBERS = new Set([
  'commands',
  'retainWorkspace',
  'workspaces',
  'lifecycleOwner',
  'migrationDrain',
  'deletionRepositories',
  'writeStream',
  'writeFile',
  'readFile',
  'openFile',
  'locations',
  'gitOperations',
  // The node runs' isolated workspaces: task-execution's facts about the processes in them come in, no reference goes out.
  'isolationWorkspaces',
  'bind',
])

/** G6 — members of the hosted workspace owner's returned object outside that list (a spread is reported as written). */
export function ownerClosures(unit: Unit): string[] {
  const hits: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === 'composeCrewStationWorkspaceOwner') {
      for (const statement of node.body?.statements ?? [])
        if (
          ts.isReturnStatement(statement) &&
          statement.expression !== undefined &&
          ts.isObjectLiteralExpression(statement.expression)
        )
          for (const property of statement.expression.properties) {
            const name = property.name?.getText(unit.source) ?? property.getText(unit.source)
            if (!OWNER_MEMBERS.has(name)) hits.push(name)
          }
      return
    }
    ts.forEachChild(node, visit)
  }
  visit(unit.source)
  return hits
}

/** G6 — production string and regular expression literals (template parts included) outside source-control that spell the scheme. */
export function schemeSpellings(units: readonly Unit[]): string[] {
  const hits: string[] = []
  for (const unit of units) {
    if (insideSourceControl(unit)) continue
    const visit = (node: ts.Node): void => {
      if (
        (ts.isStringLiteralLike(node) ||
          ts.isRegularExpressionLiteral(node) ||
          ts.isTemplateHead(node) ||
          ts.isTemplateMiddleOrTemplateTail(node)) &&
        node.text.includes('cs-workspace')
      )
        hits.push(`${srcPath(unit.path)}: ${node.text}`)
      ts.forEachChild(node, visit)
    }
    visit(unit.source)
  }
  return hits
}

/** G5 — the deployment-independent assemblies and the daemon roots. */
const DEPLOYMENT_INDEPENDENT = [
  'bootstrap/crossContextClosure.ts',
  'bootstrap/daemonApplication.ts',
  'bootstrap/daemonHttpComposition.ts',
  'bootstrap/daemonSession.ts',
  'bootstrap/daemonModules/taskExecution.ts',
  'bootstrap/maintenanceWorkerGraph.ts',
  'modules/task-execution/composition/nodeExecution.ts',
] as const
const LOCAL_GIT = new Set([
  'createLocalWorkspaceGitOperations',
  'rollbackToSnapshot',
  'worktreeFilesChanged',
  'gitCommitExists',
])

/** Names a file imports or re-exports (the bindings it takes from other files). */
function importedNames(unit: Unit): string[] {
  const names: string[] = []
  for (const statement of unit.source.statements) {
    if (ts.isImportDeclaration(statement)) {
      const clause = statement.importClause
      if (clause?.name !== undefined) names.push(clause.name.text)
      const bindings = clause?.namedBindings
      if (bindings !== undefined && ts.isNamedImports(bindings))
        for (const element of bindings.elements)
          names.push((element.propertyName ?? element.name).text)
    }
    if (ts.isExportDeclaration(statement) && statement.moduleSpecifier !== undefined) {
      const clause = statement.exportClause
      if (clause !== undefined && ts.isNamedExports(clause))
        for (const element of clause.elements)
          names.push((element.propertyName ?? element.name).text)
    }
  }
  return names
}

/**
 * G5 — local git implementations a deployment-independent file binds: imported by name, or imported from source-control's
 * local git files. A participant method of the same name (`workspaceGitOperations.rollbackToSnapshot`) is not a binding;
 * the platform's git query file counts only for the names above (`gitCommitExists`), not for its other helpers.
 */
export function localGitBindings(unit: Unit): string[] {
  const hits = importedNames(unit)
    .filter((name) => LOCAL_GIT.has(name))
    .map((name) => `${srcPath(unit.path)}:${name}`)
  for (const target of specifierTargets(unit))
    if (
      target === 'modules/source-control/infrastructure/local/gitRepository' ||
      target === 'modules/source-control/infrastructure/local/workspaceGitOperations'
    )
      hits.push(`${srcPath(unit.path)} -> ${target}`)
  return hits
}

/** G5 — production files outside source-control that select the local git operations. */
export function localGitSelectors(units: readonly Unit[]): string[] {
  return units
    .filter((unit) => !insideSourceControl(unit))
    .filter((unit) => importedNames(unit).includes('createLocalWorkspaceGitOperations'))
    .map((unit) => srcPath(unit.path))
}

/**
 * G5 — outside source-control, the only files that bind a local git implementation: the standalone profile (it selects
 * the local workspace git operations) and collaboration's standalone review-planning inspector (RFC-592; only
 * `bootstrap/standalone.ts` binds it, the hosted root selects source-control's volume inspector).
 */
const LOCAL_GIT_BINDERS = new Set([
  'bootstrap/standalone.ts',
  'modules/collaboration/infrastructure/gitWorkspaceRollbackSnapshotInspector.ts',
])

/** G5 — production files outside source-control and the binder list that bind a local git implementation. */
export function strayLocalGitBindings(units: readonly Unit[]): string[] {
  return units
    .filter((unit) => !insideSourceControl(unit) && !LOCAL_GIT_BINDERS.has(srcPath(unit.path)))
    .flatMap(localGitBindings)
}

/** G5 — the property assignments that select a workspace git operations value (the hosted root's selection). */
export function hostedGitSelection(unit: Unit): string[] {
  const found: string[] = []
  const visit = (node: ts.Node): void => {
    if (
      ts.isPropertyAssignment(node) &&
      ts.isIdentifier(node.name) &&
      (node.name.text === 'workspaceGitOperations' || node.name.text === 'gitOperations')
    )
      found.push(`${node.name.text}: ${node.initializer.getText(unit.source)}`)
    ts.forEachChild(node, visit)
  }
  visit(unit.source)
  return found
}

describe('RFC-725 G1 — the public surface resolves to no infrastructure or composition', () => {
  test('corpus floor: the scan reads the whole production tree', () => {
    expect(PRODUCTION.length).toBeGreaterThanOrEqual(3000)
  })

  test('no public file of source-control reaches its infrastructure or composition', () => {
    const publicFiles = PRODUCTION.filter((unit) =>
      srcPath(unit.path).startsWith('modules/source-control/public/'),
    )
    expect(publicFiles.length).toBe(4)
    expect(publicFiles.flatMap(publicInternalSpecifiers)).toEqual([])
  })

  test('negative control: a re-export or an import of an implementation is reported', () => {
    const probe = parseUnit(
      resolve(SC, 'public', 'participants.ts'),
      [
        "export { rollbackToSnapshot } from '../infrastructure/local/gitRepository'",
        "import { composeLocalRepositoryRevisionContent } from '../composition/repositoryRevisionContent'",
        'export { composeLocalRepositoryRevisionContent }',
        "export type { HostedWorkspaceCommands } from '@/modules/source-control/infrastructure/crewstation/workspaceCommands'",
        "export type { WorkspaceGitOperations } from '../application/ports/workspaceGitOperations'",
      ].join('\n'),
    )
    expect(publicInternalSpecifiers(probe)).toEqual([
      'modules/source-control/public/participants.ts -> modules/source-control/infrastructure/local/gitRepository',
      'modules/source-control/public/participants.ts -> modules/source-control/composition/repositoryRevisionContent',
      'modules/source-control/public/participants.ts -> modules/source-control/infrastructure/crewstation/workspaceCommands',
    ])
  })
})

describe('RFC-725 G2 — composition.ts offers none of the RFC-308 path binders', () => {
  test('the module root neither declares nor re-exports them', () => {
    expect(offeredBinders(unitAt('modules/source-control/composition.ts'))).toEqual([])
    for (const name of RFC308_BINDERS) expect(name in sourceControlComposition).toBe(false)
  })

  test('negative control: a declared or re-exported binder is reported', () => {
    const probe = parseUnit(
      resolve(SC, 'composition.ts'),
      [
        "export { bindWorkspaceExcludeParticipant } from './infrastructure/workspaceExcludeBinding'",
        "export { bindRepositoryCommitParticipant as commits } from './application/repositoryCommitParticipant'",
        'export function ensureBoundPlatformWorkspaceDirectory() {}',
      ].join('\n'),
    )
    expect(offeredBinders(probe)).toEqual([
      'bindWorkspaceExcludeParticipant',
      'ensureBoundPlatformWorkspaceDirectory',
    ])
  })
})

describe('RFC-725 G3 — the storage root and the preparation layout are source-control’s', () => {
  test('no production source outside source-control names the storage root or declares the reclaim', () => {
    expect(storageRootOwnership(PRODUCTION)).toEqual([])
    // Positive control: the reclaim and the `{appHome}/worktrees` scan live in source-control's local infrastructure.
    const reclaim = readFileSync(
      resolve(SC, 'infrastructure', 'local', 'stalePreparationReclaim.ts'),
      'utf8',
    )
    expect(reclaim).toContain('export async function reclaimStalePrepArtifacts(')
    expect(reclaim).toContain("const worktreesRoot = join(appHome, 'worktrees')")
    const deferred = readFileSync(
      resolve(MODULES, 'task-execution', 'infrastructure', 'deferredRepositoryPreparation.ts'),
      'utf8',
    )
    expect(deferred).toContain('repositoryPreparation.reclaimStalePreparation(task, log)')
    expect(deferred).not.toContain("'worktrees'")
    expect(deferred).not.toContain('readdirSync')
  })

  test('negative control: a binding with a storage root or a local reclaim outside source-control is reported', () => {
    const probe = parseUnit(
      resolve(MODULES, 'task-execution', 'engine', 'kernel', 'probe.ts'),
      [
        'export const binding = { taskId: "t", storageRootRef: "/home", repositories: [] }',
        'async function reclaimStalePrepArtifacts() {}',
      ].join('\n'),
    )
    expect(storageRootOwnership([probe])).toEqual([
      'modules/task-execution/engine/kernel/probe.ts:storageRootRef',
      'modules/task-execution/engine/kernel/probe.ts:reclaimStalePrepArtifacts',
    ])
  })
})

describe('RFC-725 G4 — only the listed adapters resolve workspace locations', () => {
  test('outside source-control, the location participant is named only by the adapter list', () => {
    expect(locationReaders(PRODUCTION)).toEqual([])
    // Positive control: every listed adapter exists and still resolves through the participant.
    for (const path of LOCATION_ADAPTERS) {
      const unit = unitAt(path)
      expect([
        path,
        identifiers(
          unit,
          (text) =>
            text === 'WorkspaceLocations' ||
            text === 'hostedVolumeLocation' ||
            text === 'locations',
        ).length > 0,
      ]).toEqual([path, true])
    }
  })

  test('negative control: an unlisted reader is reported', () => {
    const probe = parseUnit(
      resolve(MODULES, 'task-execution', 'application', 'probe.ts'),
      [
        "import type { WorkspaceLocations } from '@/modules/source-control/public/participants'",
        "import { hostedVolumeLocation } from '@/modules/source-control/public/participants'",
        'export const at = (l: WorkspaceLocations) => hostedVolumeLocation(l, "x")',
      ].join('\n'),
    )
    expect(locationReaders([probe])).toEqual([
      'modules/task-execution/application/probe.ts:WorkspaceLocations',
      'modules/task-execution/application/probe.ts:hostedVolumeLocation',
      'modules/task-execution/application/probe.ts:WorkspaceLocations',
      'modules/task-execution/application/probe.ts:hostedVolumeLocation',
    ])
  })
})

describe('RFC-733 G6 — a hosted reference is asked about, never taken apart', () => {
  const OWNER = 'modules/source-control/infrastructure/crewstation/crewstationWorkspace.ts'

  test('the hosted owner hands out the participant and no closure of its own', () => {
    const owner = unitAt(OWNER)
    expect(ownerClosures(owner)).toEqual([])
    // Positive control: the object the scan reads is the one that hands the participant out.
    expect(owner.source.text).toContain('locations: createHostedWorkspaceLocations(),')
    for (const root of ['bootstrap/crewstation.ts', 'bootstrap/crewstationMaintenance.ts'])
      expect(unitAt(root).source.text).toContain('locations: workspace.locations,')
  })

  test('no production code outside source-control spells the scheme of a hosted reference', () => {
    expect(schemeSpellings(PRODUCTION)).toEqual([])
    // Positive control: source-control's parser does.
    expect(
      unitAt('modules/source-control/infrastructure/crewstation/workspaceReference.ts').source.text,
    ).toContain("const PREFIX = 'cs-workspace:'")
  })

  test('negative control: a closure on the owner and a spelled scheme are reported', () => {
    expect(
      ownerClosures(
        parseUnit(
          resolve(SRC, OWNER),
          [
            'export function composeCrewStationWorkspaceOwner(input: Input) {',
            '  return {',
            '    reference: hostedWorkspaceReference,',
            '    locate(reference: string) { return parseHostedWorkspaceReference(reference) },',
            '    whereIs: (reference: string) => parseHostedWorkspaceReference(reference),',
            '    ...closures,',
            '    locations: createHostedWorkspaceLocations(),',
            '  }',
            '}',
          ].join('\n'),
        ),
      ),
    ).toEqual(['reference', 'locate', 'whereIs', '...closures'])
    const probe = parseUnit(
      resolve(MODULES, 'development-automation', 'infrastructure', 'crewstation', 'probe.ts'),
      [
        '// a comment may say cs-workspace:',
        "export const remote = (reference: string) => reference.startsWith('cs-workspace:')",
        'export const mint = (owner: string) => `cs-workspace:${owner}/x`',
        'export const matched = (reference: string) => /^cs-workspace:/.test(reference)',
      ].join('\n'),
    )
    expect(schemeSpellings([probe])).toEqual([
      'modules/development-automation/infrastructure/crewstation/probe.ts: cs-workspace:',
      'modules/development-automation/infrastructure/crewstation/probe.ts: cs-workspace:',
      'modules/development-automation/infrastructure/crewstation/probe.ts: /^cs-workspace:/',
    ])
  })
})

describe('RFC-725 G5 — no deployment-independent assembly binds the local git', () => {
  test('the shared assemblies and the daemon roots name no local git implementation', () => {
    for (const path of DEPLOYMENT_INDEPENDENT)
      expect([path, localGitBindings(unitAt(path))]).toEqual([path, []])
    expect(localGitSelectors(PRODUCTION)).toEqual(['bootstrap/standalone.ts'])
  })

  test('outside source-control, only the standalone profile and its review inspector bind a local git', () => {
    expect(strayLocalGitBindings(PRODUCTION)).toEqual([])
  })

  test('the hosted root selects source-control’s explicit refusal', () => {
    expect(hostedGitSelection(unitAt('bootstrap/crewstation.ts'))).toEqual([
      'workspaceGitOperations: workspace.gitOperations',
    ])
    expect(
      hostedGitSelection(
        unitAt('modules/source-control/infrastructure/crewstation/crewstationWorkspace.ts'),
      ),
    ).toEqual(["gitOperations: createUnavailableWorkspaceGitOperations('hosted')"])
  })

  test('negative control: a local function, the local factory or their files are reported', () => {
    const probe = parseUnit(
      resolve(SRC, 'bootstrap', 'crossContextClosure.ts'),
      [
        "import { rollbackToSnapshot } from '@/modules/source-control/infrastructure/local/gitRepository'",
        "import { createLocalWorkspaceGitOperations } from '@/modules/source-control/composition'",
        "import { gitCommitExists } from '@/platform/workspace/local/gitQueries'",
        'export const bindings = { rollbackWorkspaceToSnapshot: rollbackToSnapshot }',
        // A participant method of the same name is not a binding.
        'export const act = (git: { rollbackToSnapshot(): void }) => git.rollbackToSnapshot()',
      ].join('\n'),
    )
    expect(localGitBindings(probe).sort()).toEqual(
      [
        'bootstrap/crossContextClosure.ts:rollbackToSnapshot',
        'bootstrap/crossContextClosure.ts:createLocalWorkspaceGitOperations',
        'bootstrap/crossContextClosure.ts:gitCommitExists',
        'bootstrap/crossContextClosure.ts -> modules/source-control/infrastructure/local/gitRepository',
      ].sort(),
    )
    expect(localGitSelectors([probe])).toEqual(['bootstrap/crossContextClosure.ts'])
    const engine = parseUnit(
      resolve(MODULES, 'task-execution', 'infrastructure', 'nodeRollback.ts'),
      "import { gitCommitExists } from '@/platform/workspace/local/gitQueries'\n",
    )
    expect(
      hostedGitSelection(
        parseUnit(
          resolve(SC, 'infrastructure', 'crewstation', 'crewstationWorkspace.ts'),
          'export const owner = { gitOperations: createLocalWorkspaceGitOperations() }',
        ),
      ),
    ).toEqual(['gitOperations: createLocalWorkspaceGitOperations()'])
    expect(strayLocalGitBindings([engine])).toEqual([
      'modules/task-execution/infrastructure/nodeRollback.ts:gitCommitExists',
    ])
    // The platform git query file's other helpers (the runtime material's `gitMetaDirsFor`) are not a workspace git binding.
    const material = parseUnit(
      resolve(MODULES, 'runtime-management', 'infrastructure', 'local', 'claudeAgentMaterial.ts'),
      "import { gitMetaDirsFor } from '@/platform/workspace/local/gitQueries'\n",
    )
    expect(strayLocalGitBindings([material])).toEqual([])
  })
})

// Implementation gate S2: two rewired hosted call sites have no behaviour test cheap enough to drive (they sit inside the
// hosted runtime's composition), so their exact expressions are pinned here: a hosted script runs in the volume path of
// its reference (not the relative part), and the System Agent / MCP diagnostic families mint run references through the
// location participant.
describe('RFC-725 — the hosted script path and the diagnostic reference closure', () => {
  const compact = (text: string) => text.replace(/\s+/g, '')
  const SCRIPT_PATH = compact(
    'path: (reference) => hostedVolumeLocation(input.locations, reference).path,',
  )
  const DIAGNOSTIC_REFERENCE = compact(
    'reference: (owner: string, path: string) => input.locations.reference(owner, path),',
  )
  test('the expressions are the ones recorded on the base behaviour', () => {
    const selection = readFileSync(
      resolve(SRC, 'modules/task-execution/composition/crewstationTaskRunSelection.ts'),
      'utf8',
    )
    const execution = readFileSync(
      resolve(SRC, 'modules/task-execution/composition/crewstationExecution.ts'),
      'utf8',
    )
    expect(compact(selection)).toContain(SCRIPT_PATH)
    expect(compact(execution)).toContain(DIAGNOSTIC_REFERENCE)
  })
  test('negative control: the relative part, or a closure that bypasses the participant, is not accepted', () => {
    expect(
      compact('path: (reference) => hostedVolumeLocation(input.locations, reference).relative,'),
    ).not.toContain(SCRIPT_PATH)
    expect(
      compact('reference: (owner: string, path: string) => `cs-workspace:${owner}/${path}`,'),
    ).not.toContain(DIAGNOSTIC_REFERENCE)
  })
})
