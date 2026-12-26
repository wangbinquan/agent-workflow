// RFC-740 — where each packable resource type lands in the front end after an
// import. The record is keyed by the closed set, so a new packable type does not
// compile until it says which queries it refreshes and whether it has a page.

import type { QueryKey } from '@tanstack/react-query'
import type { useNavigate } from '@tanstack/react-router'
import type { ResourcePackageType } from '@agent-workflow/shared'

type Navigate = ReturnType<typeof useNavigate>

export interface ResourcePackageSurface {
  /** Queries to invalidate (by prefix) after an import. */
  readonly queryKeys: readonly QueryKey[]
  /** Opens this one resource; null: the front end has no page for it, so no "open" entry may be offered. */
  readonly open: ((navigate: Navigate, id: string) => void) | null
}

export const RESOURCE_PACKAGE_SURFACES: Readonly<
  Record<ResourcePackageType, ResourcePackageSurface>
> = {
  agent: {
    queryKeys: [['agents']],
    open: (navigate, id) => void navigate({ to: '/agents/$id', params: { id } }),
  },
  skill: {
    queryKeys: [['skills']],
    open: (navigate, id) => void navigate({ to: '/skills/$id', params: { id } }),
  },
  mcp: {
    queryKeys: [['mcps']],
    open: (navigate, id) => void navigate({ to: '/mcps/$id', params: { id } }),
  },
  plugin: {
    queryKeys: [['plugins']],
    open: (navigate, id) => void navigate({ to: '/plugins/$id', params: { id } }),
  },
  workflow: {
    queryKeys: [['workflows']],
    open: (navigate, id) => void navigate({ to: '/workflows/$id', params: { id } }),
  },
  workgroup: {
    queryKeys: [['workgroups']],
    open: (navigate, id) => void navigate({ to: '/workgroups/$id', params: { id } }),
  },
  // No detail or list page shows capability templates, and no query reads them.
  capability_template: { queryKeys: [], open: null },
}

export const RESOURCE_PACKAGE_QUERY_KEYS: readonly QueryKey[] = Object.values(
  RESOURCE_PACKAGE_SURFACES,
).flatMap((surface) => surface.queryKeys)
