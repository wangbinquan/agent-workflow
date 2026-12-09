import { composeFusionResourceSeedParticipant } from '@/modules/resource-catalog/composition/fusionResourceSeed'
import { createWorkflowExecutionQueries } from '@/modules/resource-catalog/composition'
import { composeFusionOperationsFor } from '@/modules/knowledge-evolution/composition/fusion'
import { composeSkillMemoryFusionParticipantFactory } from '@/modules/memory/composition'
import { composeSkillVersionCommitParticipantFactory } from '@/modules/resource-catalog/composition/skillVersionCommit'
import { createFusionSkillRows } from '@/modules/resource-catalog/composition/fusionSkillRows'

/** One fusion stack; task execution owns runtime configuration. */
export function composeDaemonFusionModules(
  input: Omit<
    Parameters<typeof composeFusionOperationsFor>[0],
    | 'memoryMembership'
    | 'skillVersionCommit'
    | 'resourceSeed'
    | 'createWorkflowExecutionQueries'
    | 'createSkillRows'
  > & {
    readonly skillContent: NonNullable<
      Parameters<typeof composeSkillVersionCommitParticipantFactory>[0]
    >['skillContent']
  },
) {
  const fusionOperations = composeFusionOperationsFor({
    db: input.db,
    appHome: input.appHome,
    memories: input.memories,
    tasks: input.tasks,
    resourceSeed: composeFusionResourceSeedParticipant(),
    // RFC-568: Resource Catalog's workflow read factory (the built-in fusion workflow's summary).
    createWorkflowExecutionQueries,
    // RFC-666: Resource Catalog's skill rows (the target skill re-checks, the grant, the recorded versions).
    createSkillRows: createFusionSkillRows,
    memoryMembership: composeSkillMemoryFusionParticipantFactory(),
    skillVersionCommit: composeSkillVersionCommitParticipantFactory({
      skillContent: input.skillContent,
    }),
  })
  return Object.freeze({
    fusionOperations,
  })
}
export type DaemonFusionModules = ReturnType<typeof composeDaemonFusionModules>
