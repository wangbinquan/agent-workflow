import type { DeploymentSelections } from '@/bootstrap/deploymentProfile'
import {
  expectDeploymentSelection,
  expectNoDeploymentSelection,
} from './helpers/deploymentSelectionSource'
import { readDaemonGraphSource } from './helpers/daemonGraphSource'
// RFC-370: check each real call argument rather than matching unrelated source text.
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
const compact = (node: ts.Node, source: ts.SourceFile) => node.getText(source).replace(/\s/g, '')
function descendants<T extends ts.Node>(
  root: ts.Node,
  predicate: (node: ts.Node) => node is T,
): T[] {
  const found: T[] = []
  const visit = (node: ts.Node) => {
    if (predicate(node)) found.push(node)
    ts.forEachChild(node, visit)
  }
  visit(root)
  return found
}
function namedCalls(root: ts.Node, source: ts.SourceFile, name: string) {
  return descendants(
    root,
    (node): node is ts.CallExpression =>
      ts.isCallExpression(node) && compact(node.expression, source) === name,
  )
}
function objectArgument(call: ts.CallExpression): ts.ObjectLiteralExpression {
  if (call.expression.getText() === 'composeDaemonApplication') {
    expect(call.arguments).toHaveLength(2)
    expect(call.arguments[1]!.getText()).toBe("{ kind: 'daemon' }")
  } else expect(call.arguments).toHaveLength(1)
  const value = call.arguments[0]!
  if (!ts.isObjectLiteralExpression(value)) throw new Error('explicit root object required')
  const names = value.properties
    .filter((node) => ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node))
    .map((node) => node.name!.getText())
  expect(new Set(names).size).toBe(names.length)
  return value
}
function property(value: ts.ObjectLiteralExpression, source: ts.SourceFile, key: string) {
  const properties = value.properties.filter(
    (node): node is ts.PropertyAssignment =>
      ts.isPropertyAssignment(node) && compact(node.name, source) === key,
  )
  expect(properties).toHaveLength(1)
  return properties[0]!.initializer
}
function oneRoot(source: ts.SourceFile, name: string) {
  const calls = namedCalls(source, source, name)
  expect(calls).toHaveLength(1)
  return objectArgument(calls[0]!)
}
function expectLexicalInput(node: ts.Node, source: ts.SourceFile, expected: string) {
  let owner: ts.Node | undefined = node.parent
  while (owner !== undefined && !ts.isFunctionDeclaration(owner)) owner = owner.parent
  if (owner === undefined || !ts.isFunctionDeclaration(owner))
    throw new Error('lexical composition owner missing')
  expect(owner.name?.text).toBe(expected)
  expect(owner.parameters.some((parameter) => compact(parameter.name, source) === 'input')).toBe(
    true,
  )
}
const fields = {
  // RFC-432: a session factory each session calls with its own database.
  resourcePackageSkillArtifacts:
    '(session: DeploymentSessionStorage,) => ResourcePackageSkillArtifactOwner',
  resourcePackagePluginArtifacts: 'ResourcePackagePluginArtifactOwner',
  workspaceContent: 'WorkspaceContentEffectsFactory',
  employeeCaseWorkspaceEffects: 'EmployeeCaseWorkspaceEffectsFactory',
  repositoryBaselines: 'RepositoryBaselineEffectsFactory',
} as const

test('RFC-383 roots forward baselines and the three bundle consumers retain their lexical selection', () => {
  for (const [path, receiver] of [['bootstrap/daemonApplication.ts', 'input']] as const) {
    const source = load(path)
    for (const name of [
      'composeDaemonDigitalEmployeeModules',
      'composeDaemonDevelopmentAutomationModules',
    ]) {
      expect(compact(property(oneRoot(source, name), source, 'repositoryBaselines'), source)).toBe(
        receiver + '.repositoryBaselines',
      )
    }
  }
  for (const [path, factories, ownerName] of [
    [
      'bootstrap/daemonModules/digitalEmployee.ts',
      ['composeDevelopmentEmployeePlatformWorkItems'],
      'composeDaemonDigitalEmployeeModules',
    ],
    [
      'bootstrap/daemonModules/developmentAutomation.ts',
      ['composeDevelopmentAutomation', 'composeDevelopmentMissionOperations'],
      'composeDaemonDevelopmentAutomationModules',
    ],
  ] as const) {
    const source = load(path)
    for (const name of factories) {
      const calls = namedCalls(source, source, name)
      expect(calls).toHaveLength(1)
      expect(
        compact(property(objectArgument(calls[0]!), source, 'repositoryBaselines'), source),
      ).toBe('input.repositoryBaselines')
      let owner: ts.Node | undefined = calls[0]!.parent
      while (owner && !ts.isFunctionDeclaration(owner)) owner = owner.parent
      expect(owner && ts.isFunctionDeclaration(owner) && owner.name?.text).toBe(ownerName)
      expectLexicalInput(calls[0]!, source, ownerName)
    }
  }
})

test('three original baseline policies receive the same selected factory at their actual call arguments', () => {
  for (const [path, name, expected] of [
    [
      'modules/development-automation/composition.ts',
      'createActionBaselineResolver',
      ['persistence.repositoryLocations', 'deps.repositoryBaselines'],
    ],
    [
      'modules/development-automation/composition/missionOperations.ts',
      'createRepositoryBaselineResolverFromLocations',
      ['persistence.repositories', 'deps.repositoryBaselines'],
    ],
    [
      // RFC-495: the use case receives a bound reader; the binding (and its selected factory) stays in composition.
      'modules/development-automation/composition/digitalEmployeePlatformWorkItems.ts',
      'createGitBaselineReader',
      ['baselineRepoPath', 'baselineSha', 'input.repositoryBaselines'],
    ],
  ] as const) {
    const source = load(path)
    const calls = namedCalls(source, source, name)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.arguments.map((argument) => compact(argument, source))).toEqual([...expected])
  }
})

test('CLI initial and replacement sessions forward the same selected storage objects and Worker descriptor', () => {
  const source = load('bootstrap/daemonStart.ts')
  expect(compact(oneRoot(source, 'composeDaemonApplication'), source)).toContain(
    '...deploymentSelectionsOf(input),',
  )
  const sqliteHttp = oneRoot(source, 'composeProviderAppComposition')
  expect(sqliteHttp.properties.some((node) => node.name?.getText(source) === 'selections')).toBe(
    true,
  )
  const employee = oneRoot(source, 'composeDaemonDigitalEmployeeModules')
  expect(compact(employee, source)).toContain(
    'employeeCaseWorkspaceEffects:input.employeeCaseWorkspaceEffects',
  )
  expect(compact(employee, source)).toContain('repositoryBaselines:input.repositoryBaselines')
  expect(compact(employee, source)).toContain('workspaceEffects:developmentWorkspaceEffects')
  const session = descendants(
    source,
    (node): node is ts.VariableDeclaration =>
      ts.isVariableDeclaration(node) && compact(node.name, source) === 'sessionInput',
  )
  expect(session).toHaveLength(1)
  const initializer = session[0]!.initializer
  if (!initializer || !ts.isCallExpression(initializer)) throw new Error('frozen session required')
  expect(compact(initializer.expression, source)).toBe('Object.freeze')
  const value = objectArgument(initializer)
  expect(compact(value, source)).toContain('...profile.selections,')
  // RFC-431: a hosted-only capability; the standalone profile states null.
  expectDeploymentSelection(
    'maintenanceEffectsBootstrap',
    'MaintenanceWorkerEffectsDescriptor | null',
  )
  const sessions = namedCalls(source, source, 'composeDaemonSession')
  expect(sessions).toHaveLength(2)
  for (const call of sessions) {
    const argument = objectArgument(call)
    const spreads = argument.properties.filter(ts.isSpreadAssignment)
    expect(
      spreads.filter((node) => compact(node.expression, source) === 'sessionInput'),
    ).toHaveLength(1)
    expect(
      argument.properties.some(
        (node) => node.name && Object.hasOwn(fields, compact(node.name, source)),
      ),
    ).toBe(false)
  }
  const workers = namedCalls(source, source, 'startMaintenanceWorkerSupervisor')
  expect(workers).toHaveLength(1)
  for (const call of workers) {
    const argument = objectArgument(call)
    expect(compact(property(argument, source, 'effectsBootstrap'), source)).toBe(
      'input.maintenanceEffectsBootstrap',
    )
    expect(property(argument, source, 'databaseInit')).toBeDefined()
    expect(argument.properties.filter(ts.isSpreadAssignment)).toHaveLength(1)
  }
})

// RFC-431: the profile states both owners (standalone: local workspace content and the local plugin root).
test('the application and HTTP composer take the stated workspace and package owners', () => {
  {
    const source = load('bootstrap/daemonApplication.ts')
    const workspaceReceiver = 'input'
    const workspace = oneRoot(source, 'composeTaskWorkspaceQueries')
    const scope = property(workspace, source, 'contentScope')
    if (!ts.isArrowFunction(scope)) throw new Error('selected scope must retain owner lifetime')
    expect(scope.parameters).toHaveLength(1)
    expect(scope.parameters[0]!.name.getText(source)).toBe('workspaceRef')
    const scopes = namedCalls(scope.body, source, 'createWorkspaceContentScope')
    expect(scopes).toHaveLength(1)
    expect(scopes[0]!.arguments.map((node) => compact(node, source))).toEqual([
      'workspaceRef',
      `${workspaceReceiver}.workspaceContent`,
    ])
    let owner: ts.Node | undefined = scopes[0]!.parent
    while (owner !== undefined && !ts.isFunctionDeclaration(owner)) owner = owner.parent
    if (owner === undefined || !ts.isFunctionDeclaration(owner))
      throw new Error('workspace binding must have an actual composition owner')
    expect(owner.parameters.map((parameter) => compact(parameter.name, source))).toContain('input')
  }
  {
    const source = load('bootstrap/daemonHttpComposition.ts')
    const receiver = 'input.selections'
    // RFC-520: the daemon takes the module's one resource-package graph; the owners are its inputs.
    const packages = oneRoot(source, 'composeResourcePackageRuntime')
    expect(compact(property(packages, source, 'skillArtifacts'), source)).toBe(
      `${receiver}.resourcePackageSkillArtifacts`,
    )
    expect(compact(property(packages, source, 'skillPackageContent'), source)).toBe(
      `${receiver}.resourcePackageSkillContent`,
    )
    expect(packages.properties.filter(ts.isSpreadAssignment)).toHaveLength(0)
    expect(compact(property(packages, source, 'pluginArtifacts'), source)).toBe(
      `${receiver}.resourcePackagePluginArtifacts`,
    )
    expect(namedCalls(source, source, 'createResourcePackagePluginInstaller')).toHaveLength(0)
  }
})

test('HTTP callers forward selected workspace and package owners into the neutral binding', () => {
  for (const [path, receiver] of [['bootstrap/daemonApplication.ts', 'input']] as const) {
    const source = load(path)
    const selection = property(
      oneRoot(source, 'composeProviderAppComposition'),
      source,
      'selections',
    )
    if (!ts.isObjectLiteralExpression(selection)) throw new Error('explicit selections required')
    for (const key of [
      'resourcePackageSkillArtifacts',
      'resourcePackagePluginArtifacts',
      'resourcePackageSkillContent',
      'workspaceContent',
    ])
      // RFC-430: package content is the selected skill content's own reader, no deployment selection.
      // RFC-432: the package skill owner is the deployment's session factory, called for this session.
      expect(compact(property(selection, source, key), source)).toBe(
        key === 'resourcePackageSkillContent'
          ? 'skillContent.packageContent'
          : key === 'resourcePackageSkillArtifacts'
            ? `${receiver}.${key}(session)`
            : `${receiver}.${key}`,
      )
  }
})

test('RFC-383 one employee case participant supplies workspace and platform work items', () => {
  for (const [path, receiver] of [['bootstrap/daemonApplication.ts', 'input']] as const) {
    const source = load(path)
    const root = oneRoot(source, 'composeDaemonDigitalEmployeeModules')
    expect(compact(root, source)).toContain(
      `employeeCaseWorkspaceEffects:${receiver}.employeeCaseWorkspaceEffects`,
    )
    expect(namedCalls(source, source, 'bindEmployeeCaseWorkspaceParticipant')).toHaveLength(0)
  }
  const source = load('bootstrap/daemonModules/digitalEmployee.ts')
  const calls = namedCalls(source, source, 'bindEmployeeCaseWorkspaceParticipant')
  expect(calls).toHaveLength(1)
  expectLexicalInput(calls[0]!, source, 'composeDaemonDigitalEmployeeModules')
  expect(compact(property(objectArgument(calls[0]!), source, 'effects'), source)).toBe(
    'input.adapters.employeeCaseWorkspaceEffects',
  )
  expect(compact(oneRoot(source, 'composeDevelopmentEmployeeWorkspace'), source)).toContain(
    'sourceControl,',
  )
  expect(compact(oneRoot(source, 'composeDevelopmentEmployeePlatformWorkItems'), source)).toContain(
    '...sourceControl,',
  )
})

test('all three original checkpoint consumers await the selected receipt before their next owner statement', () => {
  for (const [path, expression, count] of [
    [
      // RFC-496: the workspace use case moved to development-automation's application layer.
      'modules/development-automation/application/employeeWorkspace.ts',
      'sourceControl.checkpoint',
      2,
    ],
    [
      // RFC-495: the platform work-item use cases moved to development-automation's application layer.
      'modules/development-automation/application/employeePlatformWorkItems.ts',
      'workspaceOps.checkpoint',
      1,
    ],
  ] as const) {
    const source = load(path)
    const calls = namedCalls(source, source, expression)
    expect(calls).toHaveLength(count)
    for (const call of calls) {
      expect(ts.isAwaitExpression(call.parent)).toBe(true)
      expect(ts.isVariableDeclaration(call.parent.parent)).toBe(true)
      expect(compact((call.parent.parent as ts.VariableDeclaration).name, source)).toBe(
        'checkpoint',
      )
    }
  }
})

test('public root types expose existing complete contracts without adding partial callback ports', () => {
  for (const [key, type] of Object.entries(fields))
    expectDeploymentSelection(key as keyof DeploymentSelections, type)
  // RFC-431: a hosted-only capability; the standalone profile states null.
  expectDeploymentSelection(
    'maintenanceEffectsBootstrap',
    'MaintenanceWorkerEffectsDescriptor | null',
  )
  // RFC-430: derived from skillContent.packageContent and actionWorkspaceEffects.contents.
  expectNoDeploymentSelection('resourcePackageSkillContent')
  expectNoDeploymentSelection('automationWorkspaceEffects')
})

test('RFC-383 workspace selection reaches the three shared consumers and the HTTP fallback', () => {
  for (const [path, receiver] of [['bootstrap/daemonApplication.ts', 'input']] as const) {
    const source = load(path),
      selection = oneRoot(source, 'selectDevelopmentWorkspaceEffectBinding')
    // RFC-430: automation contents derive from actionWorkspaceEffects.contents inside the binding.
    expect(
      selection.properties.some(
        (node) =>
          ts.isPropertyAssignment(node) &&
          compact(node.name, source) === 'automationWorkspaceEffects',
      ),
    ).toBe(false)
    expect(compact(property(selection, source, 'actionWorkspaceEffects'), source)).toBe(
      receiver + '.actionWorkspaceEffects',
    )
    // RFC-431: every deployment selects the action workspace; no conflict pairing flag remains.
    expect(
      selection.properties.some(
        (node) =>
          ts.isPropertyAssignment(node) &&
          compact(node.name, source) === 'conflictWorkspaceSelected',
      ),
    ).toBe(false)
    for (const name of [
      'composeDaemonDigitalEmployeeModules',
      'composeDaemonDevelopmentAutomationModules',
    ]) {
      expect(compact(property(oneRoot(source, name), source, 'workspaceEffects'), source)).toBe(
        'developmentWorkspaceEffects',
      )
    }
    const http = oneRoot(source, 'composeProviderAppComposition')
    expect(compact(property(http, source, 'modules'), source)).toContain(
      'digitalEmployee:digitalEmployeeModules',
    )
    expect(compact(property(http, source, 'modules'), source)).toContain(
      'developmentAutomation:developmentAutomationModules',
    )
  }
  for (const [path, names] of [
    [
      'bootstrap/daemonModules/digitalEmployee.ts',
      ['composeDevelopmentEmployeeWorkspace', 'composeDevelopmentEmployeePlatformWorkItems'],
    ],
    ['bootstrap/daemonModules/developmentAutomation.ts', ['composeDevelopmentAutomation']],
  ] as const) {
    const source = load(path)
    for (const name of names) {
      const call = oneRoot(source, name)
      expectLexicalInput(
        call,
        source,
        path.endsWith('/digitalEmployee.ts')
          ? 'composeDaemonDigitalEmployeeModules'
          : 'composeDaemonDevelopmentAutomationModules',
      )
      expect(compact(property(call, source, 'automationWorkspaceEffects'), source)).toBe(
        'input.workspaceEffects.automationWorkspaceEffects',
      )
    }
  }
})

test('both real maintenance Worker composers bind the selected recovery content without moving their database owner', () => {
  const source = load('bootstrap/maintenanceWorkerGraph.ts')
  const calls = namedCalls(source, source, 'composeResourcePackageApplyMaintenance')
  expect(calls).toHaveLength(2)
  for (const invocation of calls) {
    const call = objectArgument(invocation)
    // RFC-525: the worker chooses the recovery itself — the hosted selection, or the local one bound to the selected
    // recovery content. RFC-528: chosen once with the worker's other effects (see the selection below).
    expect(compact(property(call, source, 'artifacts'), source)).toBe(
      'effects.resourcePackageRecovery',
    )
    expect(
      call.properties
        .filter(ts.isShorthandPropertyAssignment)
        .map((node) => compact(node.name, source)),
    ).toContain('db')
  }
  const selection = compact(source, source)
  expect(selection).toContain(
    'selected?.resourcePackageRecovery??standalone.resourcePackageRecovery(scope,selected?.resourcePackageRecoveryContent)',
  )
  const standalone = load('bootstrap/standaloneMaintenanceWorker.ts')
  expect(compact(standalone, standalone)).toContain(
    "composeLocalResourcePackageArtifactRecovery({db,appHome,pluginsDir:join(appHome,'plugins'),recoveryEffectsFactory,log,})",
  )
})
