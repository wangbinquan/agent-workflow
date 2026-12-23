// Explicit source conversion fixtures; malformed epoch-1 JSON never enters a target parent row.
import { AgentSkillRefSchema, type AgentSkillRef } from '@agent-workflow/shared'
import { decodeAgentReferenceIds } from '@/modules/resource-catalog/infrastructure/agentReferenceCodec'
import { agentFixture } from './agent'
import { fixtureJson, type FixtureHandle, type FixtureOptions } from './core'
import type { AgentFixtureSpec } from './agent.spec'

/** The epoch-1 `skills` column as its reader took it: what is no skill reference is left out. */
function skillReferences(value: string): AgentSkillRef[] {
  try {
    const decoded: unknown = JSON.parse(value)
    if (!Array.isArray(decoded)) return []
    return decoded.flatMap((entry) => {
      const parsed = AgentSkillRefSchema.safeParse(entry)
      return parsed.success ? [parsed.data] : []
    })
  } catch {
    return []
  }
}

export async function convertedAgentFixture(
  db: FixtureHandle,
  input: AgentFixtureSpec | readonly AgentFixtureSpec[],
  options: FixtureOptions = {},
) {
  const rows = Array.isArray(input) ? input : [input as AgentFixtureSpec]
  return agentFixture(
    db,
    rows.map((row) => ({
      ...row,
      skills: skillReferences(fixtureJson(row.skills ?? '[]') ?? 'null'),
      dependsOn: decodeAgentReferenceIds(fixtureJson(row.dependsOn ?? '[]') ?? 'null'),
      mcp: decodeAgentReferenceIds(fixtureJson(row.mcp ?? '[]') ?? 'null'),
      plugins: decodeAgentReferenceIds(fixtureJson(row.plugins ?? '[]') ?? 'null'),
    })),
    options,
  )
}
