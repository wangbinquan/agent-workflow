// RFC-376 T1: independent target contracts copied from RFC-294; no inventory dependency.

export const TARGET_PUBLIC_CONTEXTS = [
  'collaboration',
  'development-automation',
  'digital-employee',
  'event-center',
  'execution-contract',
  'identity-access',
  'integration',
  'intent',
  'knowledge-evolution',
  'memory',
  'resource-catalog',
  'run-observability',
  'runtime-management',
  'source-control',
  'system-operations',
  'task-catalog',
  'task-execution',
  'workspace-insight',
] as const

/** The layers of a module: these folders, and `composition.ts` beside them. */
export type ModuleLayer =
  | 'domain'
  | 'application'
  | 'engine'
  | 'infrastructure'
  | 'inbound'
  | 'public'
  | 'composition'

/**
 * RFC-737: what a layer takes of its own module, in the words of RFC-294 design §3 (`rfc294-design-parity` compares the
 * two). `any`: everything; `types`: further places a type may come from. `application` and `engine` name each other because
 * one module's engine calls its application and another's is called by it; within one module it goes one way.
 */
export const MODULE_LAYERS: Readonly<
  Record<ModuleLayer, { readonly any: readonly ModuleLayer[]; readonly types: readonly string[] }>
> = {
  domain: { any: ['domain'], types: [] },
  application: {
    any: ['domain', 'application', 'engine'],
    types: ['public', 'composition/required-ports'],
  },
  engine: { any: ['domain', 'engine', 'application'], types: [] },
  infrastructure: {
    any: ['domain', 'application', 'infrastructure'],
    types: ['public', 'composition/required-ports'],
  },
  inbound: { any: ['domain', 'application', 'public', 'inbound'], types: [] },
  public: { any: ['domain', 'application', 'public'], types: [] },
  composition: {
    any: ['domain', 'application', 'engine', 'infrastructure', 'inbound', 'public', 'composition'],
    types: [],
  },
}

export type TargetContext = (typeof TARGET_PUBLIC_CONTEXTS)[number]
export type TargetOwner = TargetContext | 'bootstrap' | 'frontend' | 'platform' | 'shared-contracts'

export type ContextEdgeRole =
  | 'authority-type-only'
  | 'offered-consumption'
  | 'required-implementation'

export interface TargetContextEdge {
  readonly id: string
  readonly fromContext: TargetContext
  readonly toContext: TargetContext
  readonly role: ContextEdgeRole
  readonly contract: string
}

export const OFFERED_CONTEXT_EDGES: ReadonlyArray<readonly [TargetContext, TargetContext]> = [
  ['task-execution', 'identity-access'],
  ['task-execution', 'resource-catalog'],
  ['task-execution', 'source-control'],
  ['task-execution', 'runtime-management'],
  ['task-execution', 'run-observability'],
  ['runtime-management', 'resource-catalog'],
  ['run-observability', 'runtime-management'],
  ['task-catalog', 'identity-access'],
  ['collaboration', 'task-execution'],
  ['memory', 'resource-catalog'],
  ['memory', 'source-control'],
  ['memory', 'collaboration'],
  ['memory', 'task-execution'],
  ['intent', 'resource-catalog'],
  ['integration', 'task-execution'],
  ['integration', 'resource-catalog'],
  ['knowledge-evolution', 'memory'],
  ['knowledge-evolution', 'resource-catalog'],
  ['knowledge-evolution', 'task-execution'],
  ['workspace-insight', 'source-control'],
  ['workspace-insight', 'task-execution'],
  ['workspace-insight', 'runtime-management'],
  ['development-automation', 'identity-access'],
  ['development-automation', 'resource-catalog'],
  ['development-automation', 'source-control'],
  ['development-automation', 'digital-employee'],
  ['development-automation', 'execution-contract'],
  ['digital-employee', 'event-center'],
  ['digital-employee', 'execution-contract'],
  ['resource-catalog', 'digital-employee'],
  ['task-execution', 'event-center'],
  ['event-center', 'identity-access'],
  ['task-execution', 'execution-contract'],
  ['integration', 'event-center'],
  ['integration', 'development-automation'],
]

export const OFFERED_CONTEXT_PAIRS = new Set(
  OFFERED_CONTEXT_EDGES.map(([fromContext, toContext]) => `${fromContext}->${toContext}`),
)

/**
 * Who implements a port another module declared: the left module's `application/adapters/*-adapter.ts` takes the type from
 * the right one's `composition/required-ports`. One row for a pair, whatever the number of ports: the names are in the
 * adapter. The rows are what the code does, no more and no less (`rfc294-review-offered-edge-dag`). An implementation the
 * assembly root hands over because its shape fits is no row: neither module names the other.
 */
export const REQUIRED_CONTEXT_EDGES: ReadonlyArray<readonly [TargetContext, TargetContext]> = [
  ['collaboration', 'task-execution'],
  ['development-automation', 'digital-employee'],
  ['development-automation', 'integration'],
  ['development-automation', 'resource-catalog'],
  ['development-automation', 'task-execution'],
  ['digital-employee', 'event-center'],
  ['digital-employee', 'task-catalog'],
  ['identity-access', 'event-center'],
  ['integration', 'event-center'],
  ['memory', 'task-execution'],
  ['resource-catalog', 'collaboration'],
  ['resource-catalog', 'execution-contract'],
  ['resource-catalog', 'integration'],
  ['resource-catalog', 'runtime-management'],
  ['resource-catalog', 'task-execution'],
  ['task-execution', 'collaboration'],
  ['task-execution', 'digital-employee'],
  ['task-execution', 'event-center'],
  ['task-execution', 'execution-contract'],
  ['task-execution', 'integration'],
  ['task-execution', 'knowledge-evolution'],
  ['task-execution', 'resource-catalog'],
  ['task-execution', 'runtime-management'],
  ['task-execution', 'source-control'],
  ['task-execution', 'system-operations'],
  ['task-execution', 'task-catalog'],
]

export const REQUIRED_CONTEXT_PAIRS = new Set(
  REQUIRED_CONTEXT_EDGES.map(([fromContext, toContext]) => `${fromContext}->${toContext}`),
)

const AUTHORITY_CONTEXTS = TARGET_PUBLIC_CONTEXTS.filter((context) => context !== 'identity-access')

function edgeId(
  role: ContextEdgeRole,
  fromContext: TargetContext,
  toContext: TargetContext,
  contract: string,
): string {
  return `${role}:${fromContext}->${toContext}:${slug(contract)}`
}

export const TARGET_CONTEXT_EDGES: readonly TargetContextEdge[] = [
  ...OFFERED_CONTEXT_EDGES.map(([fromContext, toContext]) => ({
    id: edgeId('offered-consumption', fromContext, toContext, 'public'),
    fromContext,
    toContext,
    role: 'offered-consumption' as const,
    contract: 'exact-public-entrypoint',
  })),
  ...REQUIRED_CONTEXT_EDGES.map(([fromContext, toContext]) => ({
    id: edgeId('required-implementation', fromContext, toContext, 'required-ports'),
    fromContext,
    toContext,
    role: 'required-implementation' as const,
    contract: 'composition/required-ports',
  })),
  ...AUTHORITY_CONTEXTS.map((fromContext) => ({
    id: edgeId('authority-type-only', fromContext, 'identity-access', 'public-types'),
    fromContext,
    toContext: 'identity-access' as const,
    role: 'authority-type-only' as const,
    contract: 'identity-access/public/types:AuthorizationSubjectRef+opaque-authority',
  })),
].sort((left, right) => left.id.localeCompare(right.id))

function slug(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .toLowerCase()
}
