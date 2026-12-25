// RFC-370 — which platform Agent profile runs each runtime and model (`AW_AGENT_PROFILES`).
// RFC-739: read here; the hosted deployment profile only hands the text over.
import { z } from 'zod'
import type { HostedRuntimeProfileMapping } from './runtimeManagementEffects'

const AgentProfiles = z
  .array(
    z.object({
      protocol: z.enum(['opencode', 'claude-code']),
      model: z.string().nullable(),
      agentProfileId: z.guid({ error: 'Invalid uuid' }).meta({ format: 'uuid' }),
    }),
  )
  .min(1)

/** At least one profile, and one answer per runtime and model: a run could not choose between two. */
export function readHostedAgentProfiles(
  text: string | undefined,
): readonly HostedRuntimeProfileMapping[] {
  const profiles = AgentProfiles.parse(JSON.parse(text ?? '[]'))
  const keys = profiles.map((profile) => `${profile.protocol}:${profile.model ?? ''}`)
  if (new Set(keys).size !== keys.length)
    throw new Error('AW_AGENT_PROFILES contains duplicate runtime/model mappings')
  return profiles
}
