import type {
  Agent,
  CachedRepo,
  Memory,
  MemoryCandidatePromote,
  RepoGroup,
  UserPublic,
  WorkflowListItem,
} from '@agent-workflow/shared'
import { vi } from 'vitest'
import { accountWith } from './accountAnswer'

/** A memory as the server answers it when it is read whole: every field is there. */
export function memoryRow(overrides: Partial<Memory> & Pick<Memory, 'id'>): Memory {
  return {
    scopeType: 'global',
    scopeId: null,
    canManage: true,
    title: `Title of ${overrides.id}`,
    bodyMd: `Text of ${overrides.id}`,
    tags: [],
    status: 'approved',
    sourceKind: 'feedback',
    sourceEventId: 'feedback-1',
    sourceTaskId: 'task-1',
    distillJobId: 'job-1',
    distillAction: 'new',
    referenceMemoryId: null,
    supersedesId: null,
    supersededById: null,
    approvedByUserId: 'u1',
    approvedAt: 2_000,
    createdAt: 1_000,
    version: 1,
    fusedIntoSkill: null,
    fusedIntoSkillId: null,
    fusedIntoSkillVersion: null,
    fusedAt: null,
    fusedByUserId: null,
    ...overrides,
  }
}

/**
 * The server as far as the approval page needs it. What is stored is open to the test, which changes it the way
 * another administrator would. The lists have the fields that the page reads, by the names the server gives them.
 */
export interface MemoryServer {
  memories: Map<string, Memory>
  agents: Array<Pick<Agent, 'id' | 'name' | 'ownerUserId'>>
  workflows: Array<Pick<WorkflowListItem, 'id' | 'name' | 'ownerUserId'>>
  repos: Array<Pick<CachedRepo, 'id' | 'urlRedacted'>>
  repoGroups: Array<Pick<RepoGroup, 'id' | 'name'>>
  users: UserPublic[]
  /** Reading these fails, but not because they are gone. */
  unreadable: Set<string>
  /** While it is set, every decision is refused with it. */
  refusal: { status: number; code: string } | null
  /** A decision is carried out at once and answered after this. */
  beforeAnswering: Promise<void>
  /** The lists with the names of agents, workflows and repositories are answered after this. */
  beforeNames: Promise<void>
  /** What was decided, in the order of arrival. */
  decisions: Array<{ id: string; body: MemoryCandidatePromote }>
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function refused(status: number, code: string): Response {
  return json(status, { ok: false, code, message: `the server says ${code}` })
}

function carryOut(memories: Map<string, Memory>, id: string, decision: MemoryCandidatePromote) {
  const candidate = memories.get(id)
  if (candidate === undefined) return
  if (decision.action === 'reject') {
    memories.set(id, { ...candidate, status: 'rejected' })
    return
  }
  const replaced = decision.action === 'approve_and_supersede' ? decision.supersedeIds : []
  let version = 1
  for (const oldId of replaced) {
    const old = memories.get(oldId)
    if (old === undefined) continue
    version = Math.max(version, old.version + 1)
    memories.set(oldId, { ...old, status: 'superseded', supersededById: id })
  }
  memories.set(id, {
    ...candidate,
    status: 'approved',
    version,
    supersedesId: replaced[0] ?? null,
  })
}

export function serveMemories(rows: readonly Memory[]): MemoryServer {
  const server: MemoryServer = {
    memories: new Map(rows.map((row) => [row.id, row])),
    agents: [],
    workflows: [],
    repos: [],
    repoGroups: [],
    users: [],
    unreadable: new Set(),
    refusal: null,
    beforeAnswering: Promise.resolve(),
    beforeNames: Promise.resolve(),
    decisions: [],
  }

  const answer = async (url: URL, body: unknown): Promise<Response> => {
    const decided = /^\/api\/memories\/([^/]+)\/promote$/.exec(url.pathname)
    if (decided !== null) {
      const id = decodeURIComponent(decided[1]!)
      const decision = body as MemoryCandidatePromote
      server.decisions.push({ id, body: decision })
      if (server.refusal !== null) return refused(server.refusal.status, server.refusal.code)
      carryOut(server.memories, id, decision)
      await server.beforeAnswering
      return json(200, { memory: server.memories.get(id) })
    }
    const read = /^\/api\/memories\/([^/]+)$/.exec(url.pathname)
    if (read !== null) {
      const id = decodeURIComponent(read[1]!)
      if (server.unreadable.has(id)) return refused(500, 'internal-error')
      const memory = server.memories.get(id)
      return memory === undefined
        ? refused(404, 'memory-not-found')
        : json(200, { memory, ancestors: [] })
    }
    switch (url.pathname) {
      case '/api/memories': {
        const status = url.searchParams.get('status')
        return json(200, {
          items: [...server.memories.values()].filter((memory) => memory.status === status),
        })
      }
      case '/api/agents':
        await server.beforeNames
        return json(200, server.agents)
      case '/api/workflows':
        await server.beforeNames
        return json(200, server.workflows)
      case '/api/cached-repos':
        await server.beforeNames
        return json(200, { items: server.repos })
      case '/api/repo-groups':
        await server.beforeNames
        return json(200, { items: server.repoGroups })
      case '/api/auth/me':
        return json(200, accountWith(['users:search']))
      case '/api/users/lookup': {
        const { ids } = body as { ids: string[] }
        return json(
          200,
          server.users.filter((user) => ids.includes(user.id)),
        )
      }
      default:
        return refused(404, 'route-not-found')
    }
  }

  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    return answer(url, typeof init?.body === 'string' ? JSON.parse(init.body) : undefined)
  })
  return server
}
