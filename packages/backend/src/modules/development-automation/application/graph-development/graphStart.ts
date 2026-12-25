// RFC-737: what a daemon does for the graph employees when it starts: once the employee types can be used, interrupted
// planning goes on, and the jobs the platform ships exist. The default job names the first tool of each work item it needs.
import type { DigitalEmployeePlatformToolCatalogParticipant } from '@/modules/digital-employee/public/types'
import { buildGraphDeliveryJobs } from './deliveryJobs'
import { GRAPH_EMPLOYEE_TYPE } from './employeeType'

type ToolCatalog = Pick<DigitalEmployeePlatformToolCatalogParticipant, 'listJson'>

interface BuiltinJob {
  readonly id: string
  readonly name: string
  readonly content: unknown
}

const GRAPH_DEVELOPMENT_JOB_ID = 'platform:graph-development:job:v2'

function buildGraphDevelopmentJob(catalog: ToolCatalog): BuiltinJob {
  const typeRef = GRAPH_EMPLOYEE_TYPE
  return {
    id: GRAPH_DEVELOPMENT_JOB_ID,
    name: '图驱动研发 v2',
    content: {
      schemaVersion: 1,
      typeRef,
      description: '自适应视图设计、澄清、批准依据、代码和测试生成与实际验证。',
      defaultToolBindings: ['design-and-clarify', 'review-design', 'implement-change'].map(
        (workItemRef) => {
          const [tool] = JSON.parse(
            catalog.listJson(JSON.stringify(typeRef), workItemRef),
          ) as readonly { readonly id: string; readonly publishedRevision: number }[]
          if (tool === undefined) throw new Error(`graph-default-tool-missing:${workItemRef}`)
          return {
            workItemRef,
            slotRef: 'default',
            registrationRef: { id: tool.id, revision: tool.publishedRevision },
          }
        },
      ),
      defaultAdapterBindings: [],
      defaultCollaborationBindings: [],
      orderedDispatchConfigurations: [],
      reactionLaneOrder: [],
    },
  }
}

export function createGraphEmployeeStart(input: {
  /** RFC-739: the employee types and their packages; planning and jobs refer to them. */
  readonly employeesReady: () => Promise<unknown>
  readonly recover: () => Promise<unknown>
  /** The graph's own tools, for the default job. */
  readonly graphTools: ToolCatalog
  /** The joined catalog, for the jobs that deliver and care for merge requests. */
  readonly platformTools: ToolCatalog
  readonly jobs: {
    ensure(job: BuiltinJob): Promise<unknown>
    ensureDraft(job: BuiltinJob): Promise<unknown>
  }
}): () => Promise<void> {
  return async () => {
    await input.employeesReady()
    await input.recover()
    await input.jobs.ensure(buildGraphDevelopmentJob(input.graphTools))
    const delivery = buildGraphDeliveryJobs({ catalog: input.platformTools })
    await input.jobs.ensure(delivery.defaultJob)
    await input.jobs.ensureDraft(delivery.pipelineJobDraft)
  }
}
