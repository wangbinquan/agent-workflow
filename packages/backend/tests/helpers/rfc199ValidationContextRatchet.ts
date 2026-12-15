// RFC-199 B3 / RFC-705 T2c: Shared TypeScript checker ratchet for workflow validation context.
// Runs directly on `backendSharedProgram` inside `rfc629-shared-program-guards.test.ts`
// (eliminating a redundant full-repo `ts.createProgram` cold build) while keeping the
// fixture context & projection assertions reusable in `rfc199-workflow-validation-context-ratchet.test.ts`.
import { type Agent, type Skill } from '@agent-workflow/shared'
import { relative, resolve, sep } from 'node:path'
import ts from 'typescript'
import {
  projectWorkflowValidationContext,
  type ValidatorContext,
} from '../../src/modules/resource-catalog/domain/workflowValidator'

export type InventoryFamily = 'agent' | 'skill' | 'mcp' | 'plugin'

export const RFC199_REPO_ROOT = resolve(import.meta.dir, '..', '..', '..', '..')
export const RFC199_VALIDATOR_SOURCE = resolve(
  RFC199_REPO_ROOT,
  'packages',
  'backend',
  'src',
  'modules',
  'resource-catalog',
  'domain',
  'workflowValidator.ts',
)

const LOCAL_SOURCE_ROOTS = [
  resolve(RFC199_REPO_ROOT, 'packages', 'backend', 'src') + sep,
  resolve(RFC199_REPO_ROOT, 'packages', 'shared', 'src') + sep,
]

const DIRECT_INVENTORY_TYPES = new Map<string, InventoryFamily>([
  ['Agent', 'agent'],
  ['PortLookupAgent', 'agent'],
  ['Skill', 'skill'],
  ['ValidatorMcpResource', 'mcp'],
  ['ValidatorPluginResource', 'plugin'],
])

const INVENTORY_CARRIER_TYPES = new Set([
  ...DIRECT_INVENTORY_TYPES.keys(),
  'AgentLookup',
  'PortAgentLookup',
  'ValidatorContext',
])

export const RFC199_EXPECTED_SEMANTIC_SOURCES = [
  'packages/backend/src/modules/resource-catalog/domain/workflowValidator.ts',
  'packages/shared/src/nodePorts.ts',
  // RFC-395 II-a A5: the shared collector reads the same authored reference fields.
  'packages/shared/src/resourceReferences.ts',
  'packages/shared/src/wrapperFanout.ts',
] as const

export const RFC199_EXPECTED_SEMANTIC_READS = {
  // RFC-223 (PR-1): closure/ref checks resolve BY ID, so the validator now
  // reads agent.id + skill.id + plugin.id (was skill.name / plugin.name).
  agent: [
    // RFC-306: nodePorts' agent deriver reads it to mark branch ports.
    'branchPorts',
    'dependsOn',
    'id',
    'mcp',
    'name',
    'outputKinds',
    'outputWrapperPortNames',
    'outputs',
    'plugins',
    'role',
    'skills',
  ],
  skill: ['id'],
  mcp: ['id'],
  plugin: ['enabled', 'id'],
} as const

export function rfc199FixtureAgent(name = 'coder'): Agent {
  return {
    id: `agent-${name}`,
    name,
    description: 'description',
    ownerUserId: 'owner-1',
    visibility: 'private',
    builtin: false,
    inputs: [{ name: 'query', kind: 'string', required: true }],
    outputs: ['answer'],
    outputKinds: { answer: 'markdown' },
    outputWrapperPortNames: { answer: 'accepted' },
    role: 'normal',
    syncOutputsOnIterate: true,
    runtime: 'opencode',
    permission: { bash: 'deny' },
    // RFC-223 (PR-1): refs are stored by id; skills are typed refs.
    skills: [{ kind: 'managed', skillId: 'skill-reviewing' }],
    dependsOn: [],
    mcp: ['mcp-filesystem'],
    plugins: ['plugin-formatter'],
    frontmatterExtra: { token: 'secret' },
    bodyMd: 'SECRET PROMPT',
    schemaVersion: 4,
    createdAt: 10,
    updatedAt: 20,
  }
}

export function rfc199FixtureSkill(): Skill {
  return {
    id: 'skill-reviewing',
    name: 'reviewing',
    description: 'description',
    ownerUserId: 'owner-1',
    visibility: 'private',
    sourceKind: 'managed',
    managedPath: '/secret/skill/path',
    schemaVersion: 2,
    contentVersion: 7,
    metaRevision: 3,
    createdAt: 10,
    updatedAt: 30,
  }
}

export function rfc199FixtureContext(): ValidatorContext {
  return {
    agents: [rfc199FixtureAgent()],
    skills: [rfc199FixtureSkill()],
    mcps: [
      {
        id: 'mcp-filesystem',
        name: 'filesystem',
        ownerUserId: 'owner-1',
        visibility: 'private',
        enabled: true,
        schemaVersion: 1,
        updatedAt: 35,
      },
    ],
    plugins: [
      {
        id: 'plugin-formatter',
        name: 'formatter',
        ownerUserId: 'owner-1',
        visibility: 'private',
        enabled: true,
        sourceKind: 'npm',
        resolvedVersion: '1.2.3',
        schemaVersion: 3,
        updatedAt: 40,
      },
    ],
  }
}

function typeNames(type: ts.Type): string[] {
  const names = [type.aliasSymbol?.getName(), type.getSymbol()?.getName()]
  return names.filter((name): name is string => name !== undefined)
}

function inventoryFamilyOf(checker: ts.TypeChecker, type: ts.Type): InventoryFamily | undefined {
  if (type.isUnionOrIntersection()) {
    for (const member of type.types) {
      const family = inventoryFamilyOf(checker, member)
      if (family !== undefined) return family
    }
  }
  for (const name of typeNames(type)) {
    const family = DIRECT_INVENTORY_TYPES.get(name)
    if (family !== undefined) return family
  }
  // Agent/Skill are z.infer aliases and TypeScript may expand away their alias
  // symbols at call sites. These structural discriminators use capability
  // fields unique to each inventory resource, never variable-name heuristics.
  const properties = new Set(
    checker.getPropertiesOfType(type).map((property) => property.getName()),
  )
  if (properties.has('outputs') && properties.has('outputKinds') && properties.has('role')) {
    return 'agent'
  }
  if (properties.has('managedPath') && properties.has('contentVersion')) return 'skill'
  if (properties.has('enabled') && properties.has('resolvedVersion')) return 'plugin'
  return undefined
}

function isInventoryCarrier(checker: ts.TypeChecker, type: ts.Type): boolean {
  if (inventoryFamilyOf(checker, type) !== undefined) return true
  if (typeNames(type).some((name) => INVENTORY_CARRIER_TYPES.has(name))) return true
  if (
    type.isUnionOrIntersection() &&
    type.types.some((member) => isInventoryCarrier(checker, member))
  ) {
    return true
  }
  if ((type.flags & ts.TypeFlags.Object) === 0) return false
  const reference = type as ts.TypeReference
  return checker
    .getTypeArguments(reference)
    .some((argument) => isInventoryCarrier(checker, argument))
}

function calledLocalSource(
  checker: ts.TypeChecker,
  call: ts.CallExpression,
): ts.SourceFile | undefined {
  const receiver = ts.isPropertyAccessExpression(call.expression)
    ? call.expression.expression
    : undefined
  const carriesInventory =
    call.arguments.some((argument) =>
      isInventoryCarrier(checker, checker.getTypeAtLocation(argument)),
    ) ||
    (receiver !== undefined && isInventoryCarrier(checker, checker.getTypeAtLocation(receiver)))
  if (!carriesInventory) return undefined

  let symbol = checker.getSymbolAtLocation(call.expression)
  if (symbol !== undefined && (symbol.flags & ts.SymbolFlags.Alias) !== 0) {
    symbol = checker.getAliasedSymbol(symbol)
  }
  const source = symbol?.declarations?.[0]?.getSourceFile()
  if (source === undefined || source.isDeclarationFile) return undefined
  const absolute = resolve(source.fileName)
  return LOCAL_SOURCE_ROOTS.some((root) => absolute.startsWith(root)) ? source : undefined
}

export function discoverRfc199SemanticSources(
  program: ts.Program,
  checker: ts.TypeChecker = program.getTypeChecker(),
): ts.SourceFile[] {
  const first = program.getSourceFile(RFC199_VALIDATOR_SOURCE)
  if (first === undefined) throw new Error(`missing compiler source: ${RFC199_VALIDATOR_SOURCE}`)

  const found = new Map<string, ts.SourceFile>([[resolve(first.fileName), first]])
  const queue = [first]
  while (queue.length > 0) {
    const source = queue.shift()!
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const delegated = calledLocalSource(checker, node)
        if (delegated !== undefined) {
          const path = resolve(delegated.fileName)
          if (!found.has(path)) {
            found.set(path, delegated)
            queue.push(delegated)
          }
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  return [...found.values()].sort((left, right) => left.fileName.localeCompare(right.fileName))
}

export function collectRfc199SemanticFieldReads(
  sources: readonly ts.SourceFile[],
  checker: ts.TypeChecker,
): Map<InventoryFamily, Set<string>> {
  const reads = new Map<InventoryFamily, Set<string>>([
    ['agent', new Set()],
    ['skill', new Set()],
    ['mcp', new Set()],
    ['plugin', new Set()],
  ])

  for (const source of sources) {
    const visit = (node: ts.Node, excluded = false): void => {
      const insideProjection =
        excluded ||
        (ts.isFunctionDeclaration(node) && node.name?.text === 'projectWorkflowValidationContext')
      if (insideProjection) return

      if (ts.isPropertyAccessExpression(node)) {
        const family = inventoryFamilyOf(checker, checker.getTypeAtLocation(node.expression))
        if (family !== undefined) reads.get(family)!.add(node.name.text)
      } else if (
        ts.isElementAccessExpression(node) &&
        ts.isStringLiteralLike(node.argumentExpression)
      ) {
        const family = inventoryFamilyOf(checker, checker.getTypeAtLocation(node.expression))
        if (family !== undefined) reads.get(family)!.add(node.argumentExpression.text)
      } else if (ts.isSpreadElement(node)) {
        const family = inventoryFamilyOf(checker, checker.getTypeAtLocation(node.expression))
        if (family !== undefined) reads.get(family)!.add('*')
      }
      ts.forEachChild(node, (child) => visit(child, insideProjection))
    }
    visit(source)
  }
  return reads
}

export function evaluateRfc199ValidationContextRatchet(
  program: ts.Program,
  checker: ts.TypeChecker = program.getTypeChecker(),
): {
  readonly sourceRelPaths: string[]
  readonly readsByFamily: Record<InventoryFamily, string[]>
  readonly missingByFamily: Record<InventoryFamily, string[]>
} {
  const sources = discoverRfc199SemanticSources(program, checker)
  const sourceRelPaths = sources.map((source) =>
    relative(RFC199_REPO_ROOT, source.fileName).replaceAll('\\', '/'),
  )
  const reads = collectRfc199SemanticFieldReads(sources, checker)
  const readsByFamily = Object.fromEntries(
    [...reads].map(([family, fields]) => [family, [...fields].sort()]),
  ) as Record<InventoryFamily, string[]>

  const projected = projectWorkflowValidationContext(rfc199FixtureContext())
  const projectionFields = new Map<InventoryFamily, Set<string>>([
    ['agent', new Set(Object.keys(projected.agents[0]!))],
    ['skill', new Set(Object.keys(projected.skills[0]!))],
    ['mcp', new Set(Object.keys(projected.mcps[0]!))],
    ['plugin', new Set(Object.keys(projected.plugins[0]!))],
  ])
  const missingByFamily = Object.fromEntries(
    [...reads].map(([family, fields]) => [
      family,
      [...fields].filter((field) => !projectionFields.get(family)!.has(field)).sort(),
    ]),
  ) as Record<InventoryFamily, string[]>

  return { sourceRelPaths, readsByFamily, missingByFamily }
}
