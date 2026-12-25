import type { CreateAgent, CreateWorkflow, WorkflowDefinition } from '@agent-workflow/shared'

interface DemoResourceCatalogSeedMarkerContext {
  readonly kind: 'initial-demo-offer'
  readonly ownerUserId: string
  readonly offeredAt: number
}

interface DemoResourceCatalogAgentSample {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly outputs: readonly string[]
  readonly syncOutputsOnIterate: boolean
  readonly readonly: boolean
  readonly bodyMd: string
}

interface DemoResourceCatalogWorkflowSample {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly definition: WorkflowDefinition
}

export interface DemoResourceCatalogSeedInput {
  readonly marker: DemoResourceCatalogSeedMarkerContext
  readonly agent: DemoResourceCatalogAgentSample
  readonly workflows: readonly DemoResourceCatalogWorkflowSample[]
}

interface DemoResourceCatalogOccupiedIdWarning {
  readonly resourceType: 'agent' | 'workflow'
  readonly resourceId: string
  readonly expectedName: string
  readonly occupiedBy: string
}

export interface DemoResourceCatalogSeedReceipt {
  readonly createdAgent: boolean
  readonly createdWorkflowIds: readonly string[]
  readonly occupiedIdWarnings: readonly DemoResourceCatalogOccupiedIdWarning[]
}

export interface DemoResourceCatalogSeedParticipant {
  seed(input: DemoResourceCatalogSeedInput): Promise<DemoResourceCatalogSeedReceipt>
}

export interface PreparedDemoResourceCatalogAgentSample {
  readonly id: string
  readonly value: CreateAgent
}

export interface PreparedDemoResourceCatalogWorkflowSample {
  readonly id: string
  readonly value: CreateWorkflow
}

export interface PreparedDemoResourceCatalogSeed {
  readonly marker: DemoResourceCatalogSeedMarkerContext
  readonly agent: PreparedDemoResourceCatalogAgentSample
  readonly workflows: readonly PreparedDemoResourceCatalogWorkflowSample[]
}

export interface DemoResourceCatalogSeedPersistence {
  seed(input: PreparedDemoResourceCatalogSeed): Promise<DemoResourceCatalogSeedReceipt>
}
