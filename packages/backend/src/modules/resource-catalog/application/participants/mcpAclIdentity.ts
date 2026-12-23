import type { Mcp } from '@agent-workflow/shared'
import type { McpAclIdentityParticipant } from '../../public/participants'
import type { McpAclIdentity } from '../../public/types'
import type { McpRepository } from '../mcps/ports'

const trustedMcpAclIdentityParticipants = new WeakSet<object>()

function identityOf(row: Mcp | null): McpAclIdentity | null {
  if (row === null) return null
  return Object.freeze({
    id: row.id,
    name: row.name,
    ownerUserId: row.ownerUserId ?? null,
    visibility: row.visibility ?? 'public',
    aclRevision: row.aclRevision ?? 0,
    updatedAt: row.updatedAt,
  })
}

export function createMcpAclIdentityParticipant(input: {
  readonly repository: McpRepository
}): McpAclIdentityParticipant {
  const participant = Object.freeze({
    async load(id: string): Promise<McpAclIdentity | null> {
      return identityOf(await input.repository.get(id))
    },
  }) as unknown as McpAclIdentityParticipant
  trustedMcpAclIdentityParticipants.add(participant)
  return participant
}
