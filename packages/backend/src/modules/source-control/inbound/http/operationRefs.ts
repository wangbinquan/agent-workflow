// RFC-670 — the operations this module's repo, cached-repo and repo-group routes terminate that an MCP
// tool binds. Pure values: `registerRoute` declares each one when its route is mounted (method and path
// must match).
import { httpOperationRef } from '@/platform/operations/catalog'

export const REPO_OPERATION_REFS = Object.freeze({
  repoRefsList: httpOperationRef({
    id: 'source-control.list-repo-refs.v1',
    method: 'GET',
    path: '/api/repos/refs',
  }),
})

export const CACHED_REPO_OPERATION_REFS = Object.freeze({
  list: httpOperationRef({
    id: 'source-control.list-cached-repos.v1',
    method: 'GET',
    path: '/api/cached-repos',
  }),
  create: httpOperationRef({
    id: 'source-control.import-cached-repos.v1',
    method: 'POST',
    path: '/api/cached-repos/batch-import',
  }),
  delete: httpOperationRef({
    id: 'source-control.delete-cached-repo.v1',
    method: 'DELETE',
    path: '/api/cached-repos/:id',
  }),
})

export const REPO_GROUP_OPERATION_REFS = Object.freeze({
  list: httpOperationRef({
    id: 'source-control.list-repo-groups.v1',
    method: 'GET',
    path: '/api/repo-groups',
  }),
  get: httpOperationRef({
    id: 'source-control.get-repo-group.v1',
    method: 'GET',
    path: '/api/repo-groups/:id',
  }),
  create: httpOperationRef({
    id: 'source-control.create-repo-group.v1',
    method: 'POST',
    path: '/api/repo-groups',
  }),
  update: httpOperationRef({
    id: 'source-control.update-repo-group.v1',
    method: 'PUT',
    path: '/api/repo-groups/:id',
  }),
  delete: httpOperationRef({
    id: 'source-control.delete-repo-group.v1',
    method: 'DELETE',
    path: '/api/repo-groups/:id',
  }),
})
