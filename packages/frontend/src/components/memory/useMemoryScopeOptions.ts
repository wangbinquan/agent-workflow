// What a memory can belong to, by the names the pickers of this product use: the name, its owner,
// and the end of the id where two would otherwise read the same.
//
// The form offers these as targets, and the comparison says with them whose a memory is. Both read
// them here, so the agent named in the comparison is found under the same name when the candidate
// is to be moved to it.

import { useQuery } from '@tanstack/react-query'
import type {
  Agent,
  CachedRepo,
  MemoryScope,
  RepoGroup,
  WorkflowListItem,
} from '@agent-workflow/shared'
import { api } from '@/api/client'
import { useUserLookup } from '@/hooks/useUserLookup'
import { buildResourceOptionLabeler, type ResourceOptionRow } from '@/lib/resource-option-label'
import type { ScopeOption } from './MemoryFormFields'

export interface ScopeTargets {
  options: ScopeOption[]
  /** Nothing is known yet; an id that is missing from `options` may still turn up. */
  isLoading: boolean
}

/** A memory of the scope `global` belongs to nothing in particular. */
export type MemoryScopeOptions = Record<Exclude<MemoryScope, 'global'>, ScopeTargets>

function optionsOf(rows: readonly ResourceOptionRow[]): ScopeOption[] {
  const labelOf = buildResourceOptionLabeler(rows)
  return rows.map((row) => ({ id: row.id, label: labelOf(row) }))
}

/** Asks only for the lists of the scopes named. */
export function useMemoryScopeOptions(scopes: readonly MemoryScope[]): MemoryScopeOptions {
  const agents = useQuery<Agent[]>({
    queryKey: ['agents'],
    queryFn: ({ signal }) => api.get<Agent[]>('/api/agents', undefined, signal),
    enabled: scopes.includes('agent'),
  })
  const workflows = useQuery<WorkflowListItem[]>({
    queryKey: ['workflows'],
    queryFn: ({ signal }) => api.get<WorkflowListItem[]>('/api/workflows', undefined, signal),
    enabled: scopes.includes('workflow'),
  })
  const repos = useQuery<{ items: CachedRepo[] }>({
    queryKey: ['cached-repos'],
    queryFn: ({ signal }) =>
      api.get<{ items: CachedRepo[] }>('/api/cached-repos', undefined, signal),
    enabled: scopes.includes('repo'),
  })
  const repoGroups = useQuery<{ items: RepoGroup[] }>({
    queryKey: ['repo-groups'],
    queryFn: ({ signal }) => api.get<{ items: RepoGroup[] }>('/api/repo-groups', undefined, signal),
    enabled: scopes.includes('repo_group'),
  })
  const owners = useUserLookup([
    ...(agents.data ?? []).map((agent) => agent.ownerUserId),
    ...(workflows.data ?? []).map((workflow) => workflow.ownerUserId),
  ])
  const owned = (row: Pick<Agent | WorkflowListItem, 'id' | 'name' | 'ownerUserId'>) => ({
    id: row.id,
    name: row.name,
    owner: owners.get(row.ownerUserId)?.displayName ?? row.ownerUserId ?? undefined,
  })

  return {
    agent: {
      options: optionsOf((agents.data ?? []).map(owned)),
      isLoading: agents.isLoading,
    },
    workflow: {
      options: optionsOf((workflows.data ?? []).map(owned)),
      isLoading: workflows.isLoading,
    },
    repo: {
      options: optionsOf(
        (repos.data?.items ?? []).map((repo) => ({ id: repo.id, name: repo.urlRedacted })),
      ),
      isLoading: repos.isLoading,
    },
    repo_group: {
      options: optionsOf(repoGroups.data?.items ?? []),
      isLoading: repoGroups.isLoading,
    },
  }
}
