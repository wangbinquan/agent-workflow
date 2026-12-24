// RFC-737: Development Automation's designated adapter for the ports Digital Employee declares: which of the two kinds of
// employees handles a platform work item, and one catalog out of the generated tools and the graph's own.
import type { PlatformWorkItemExecutionPort } from '@/modules/digital-employee/composition/required-ports'
import type { DigitalEmployeeAgentTemplateCatalogParticipant } from '@/modules/digital-employee/public/participants'
import type { DigitalEmployeePlatformToolCatalogParticipant } from '@/modules/digital-employee/public/types'
import { ensureDigitalEmployeeAgentTemplates } from '../digitalEmployeeAgentTemplates'
import { isGraphPlan } from '../graph-development/reactionMaterial'

export function platformWorkItemsByPlan(input: {
  readonly graph: PlatformWorkItemExecutionPort
  readonly development: PlatformWorkItemExecutionPort
}): PlatformWorkItemExecutionPort {
  return {
    execute: (plan, context) =>
      (isGraphPlan(JSON.stringify(plan)) ? input.graph : input.development).execute(plan, context),
  }
}

type LoadedCatalog = DigitalEmployeePlatformToolCatalogParticipant & { load(): Promise<void> }

/**
 * One catalog for the authoring pages and the rounds. A listing shows the generated tools before the graph's; a tool that
 * is asked for by its id belongs to the graph when the graph knows it (RFC-628: the graph maps its own upgrade
 * successors, type-v2 → type-v3), and to the generated catalog otherwise.
 */
export function joinPlatformToolCatalogs(input: {
  readonly agentTemplates: DigitalEmployeeAgentTemplateCatalogParticipant
  readonly generated: LoadedCatalog
  readonly graph: LoadedCatalog
}): LoadedCatalog {
  const { generated, graph } = input
  return {
    async load() {
      await ensureDigitalEmployeeAgentTemplates(input.agentTemplates)
      await generated.load()
      await graph.load()
    },
    listJson: (typeRefJson, workItemRef) =>
      JSON.stringify([
        ...(JSON.parse(generated.listJson(typeRefJson, workItemRef)) as unknown[]),
        ...(JSON.parse(graph.listJson(typeRefJson, workItemRef)) as unknown[]),
      ]),
    getRevisionJson: (refJson) =>
      graph.getRevisionJson(refJson) ?? generated.getRevisionJson(refJson),
    isPlatformTool: (toolId) => graph.isPlatformTool(toolId) || generated.isPlatformTool(toolId),
    resolveCompatibleRevisionJson: (sourceRefJson, targetTypeRefJson, workItemRef) =>
      graph.resolveCompatibleRevisionJson(sourceRefJson, targetTypeRefJson, workItemRef) ??
      generated.resolveCompatibleRevisionJson(sourceRefJson, targetTypeRefJson, workItemRef),
  }
}
