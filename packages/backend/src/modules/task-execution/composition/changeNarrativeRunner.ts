import { createChangeNarrativeGeneration } from '../infrastructure/changeNarrativeGeneration'

/** RFC-730: the change narrative's model run on the system agent family selected at bootstrap. */
export function composeChangeNarrativeRunner(input: {
  registry: Parameters<typeof createChangeNarrativeGeneration>[0]['registry']
  binding: Pick<Parameters<typeof createChangeNarrativeGeneration>[0], 'family' | 'bindRuntime'>
}) {
  return createChangeNarrativeGeneration({
    registry: input.registry,
    family: input.binding.family,
    bindRuntime: input.binding.bindRuntime,
  })
}
