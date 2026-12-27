// RFC-036 — current actor + permission set from /api/auth/me.
// Returns null while loading or when unauthenticated.
//
// Cache strategy: the auth token participates in the queryKey so logging
// out + back in with a different account invalidates the prior actor's
// /me payload immediately (instead of holding stale role/permission data
// until the 30-s staleTime elapses). A null token short-circuits the
// fetch and returns null.

import { useQuery, type QueryClient, type UseQueryResult } from '@tanstack/react-query'
import { useMemo, useSyncExternalStore } from 'react'
import type {
  PatPublic,
  Permission,
  UserIdentity,
  UserPrivateProfile,
  UserPublic,
} from '@agent-workflow/shared'
import { api } from '@/api/client'
import { readEditedListsAgain } from '@/lib/edited-list'
import { ACCESS_VERDICT_QUERY_KEYS } from '@/lib/query-keys'
import { getAuthSessionRevision, getToken, subscribeAuth } from '@/stores/auth'

export interface MeResponse {
  user: UserPublic
  profile: UserPrivateProfile
  source: 'session' | 'pat' | 'daemon'
  permissions: Permission[]
  linkedIdentities: UserIdentity[]
  pats: PatPublic[]
}

/** Base queryKey prefix. Components that want to invalidate every actor
 *  variant can do `queryClient.invalidateQueries({ queryKey: ACTOR_QUERY_KEY })`. */
export const ACTOR_QUERY_KEY = ['auth', 'me'] as const

export function useAuthTokenSnapshot(): string | null {
  return useSyncExternalStore(subscribeAuth, getToken, () => null)
}

/**
 * Opaque, non-secret credential identity. It changes synchronously whenever
 * setToken/clearToken installs a different credential, so resource caches and
 * stale event handlers can be bound to the actor that created them without
 * retaining another copy of the token.
 */
export function useAuthSessionRevision(): number {
  return useSyncExternalStore(subscribeAuth, getAuthSessionRevision, () => 0)
}

/**
 * The /me query as a shareable options object.
 *
 * RFC-270 extracted this out of `useActor` so the `/settings` route guard can
 * `ensureQueryData` the SAME query: a guard that built its own key would fire a
 * second request per navigation and answer from a cache the components never
 * see, which is exactly how "the gear is hidden but the page still opens"
 * happens a second time.
 */
export function meQueryOptions(token: string | null) {
  return {
    // Including the token in the key makes "log out → log in as someone
    // else" surface fresh /me data instantly. Token is process-local state
    // (not network-bound), so leaking it through the React Query devtools
    // is no different from leaking it through localStorage.
    queryKey: [...ACTOR_QUERY_KEY, token ?? 'no-token'],
    // RFC-208: consume the query's `signal`. Without it query-core never marks
    // the signal used (query.js `#abortSignalConsumed`), so unmounting does not
    // abort — and a first-load fetch that hangs can never be superseded either
    // (invalidate/refetch hand back the same never-settling promise). That made
    // a stalled /api/auth/me permanently strand every permission check in the
    // app: nav entries vanish and the account page spins forever, with a reload
    // the only way out. This query is mounted app-wide, so it is the single
    // highest-value place to get this right.
    queryFn: async ({ signal }: { signal: AbortSignal }): Promise<MeResponse | null> => {
      if (!token) return null
      return api.get<MeResponse>('/api/auth/me', undefined, signal)
    },
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    // Drop the previously-cached value on token change so consumers don't
    // briefly render last-user data while the new query is in-flight.
    placeholderData: undefined,
  }
}

/**
 * What a page is told about `/me`: whether it has answered, and what. That it is being asked again is not part of it
 * (see `actorInForce`), so no page can act on that.
 */
export type ActorAnswer = Pick<
  UseQueryResult<MeResponse | null>,
  'status' | 'data' | 'error' | 'isPending' | 'isLoading' | 'refetch'
>

export function useActor(): ActorAnswer {
  const token = useAuthTokenSnapshot()
  return useQuery<MeResponse | null>(meQueryOptions(token))
}

function isUsableActor(value: unknown): value is MeResponse {
  if (typeof value !== 'object' || value === null) return false
  const actor = value as Partial<MeResponse>
  return (
    typeof actor.user === 'object' &&
    actor.user !== null &&
    typeof actor.user.id === 'string' &&
    actor.user.status === 'active' &&
    Array.isArray(actor.permissions)
  )
}

/**
 * The account a page works with: the last answer of `/me`, if it was a usable account. Undefined until `/me` has
 * answered once, after it failed, and for an account that is not active.
 *
 * That `/me` is being asked again changes nothing. It is asked again all the time (the answer is older than 30 s and
 * something new reads it, `/ws/authority` reconnected), for tens to hundreds of milliseconds. A page that takes this
 * for "no permission" closes the open dialog, turns the editor read-only and drops what is typed in that moment, and
 * nobody is told (`tests/actor-in-force-source-guard.test.ts` keeps pages from it).
 */
export function actorInForce(
  result: { readonly status: string; readonly data?: MeResponse | null } | null | undefined,
): MeResponse | undefined {
  return result?.status === 'success' && isUsableActor(result.data) ? result.data : undefined
}

export function useActorInForce(): MeResponse | undefined {
  return actorInForce(useActor())
}

/** The same for a handler that may be older than the page it came from: it reads the cache, not what was rendered. */
export function currentActorAtRequest(client: QueryClient): MeResponse | undefined {
  const { queryKey } = meQueryOptions(getToken())
  return actorInForce({
    status: client.getQueryState(queryKey)?.status ?? 'pending',
    data: client.getQueryData<MeResponse | null>(queryKey),
  })
}

/** Permission check for a handler that may be older than the page it came from. */
export function hasPermissionAtRequest(client: QueryClient, perm: Permission): boolean {
  return currentActorAtRequest(client)?.permissions.includes(perm) ?? false
}

/**
 * Before a request goes out: wait for the answer of `/me` that is on its way, then check. The request then neither
 * leaves on the answer before it, nor is it refused because the page happens to ask in that moment.
 */
export async function authoritySettled(client: QueryClient): Promise<void> {
  const settled = () =>
    client.getQueryState(meQueryOptions(getToken()).queryKey)?.fetchStatus !== 'fetching'
  if (settled()) return
  await new Promise<void>((resolve) => {
    const unsubscribe = client.getQueryCache().subscribe(() => {
      if (!settled()) return
      unsubscribe()
      resolve()
    })
  })
}

/** The grants of some resource have changed: ask again what the account may do with what is on the screen. */
export function invalidateAccessVerdicts(client: QueryClient): void {
  for (const queryKey of ACCESS_VERDICT_QUERY_KEYS) void client.invalidateQueries({ queryKey })
}

/**
 * What the account may do has changed, or may have while nothing could tell us (the socket was down, the server closed
 * it): ask for the account again, for what it may do with what is on the screen, and for the lists of grants and of
 * members that are open in a dialog. Always all of it. The answers depend on the account's role as well as on the
 * grants, and while a page stays open nothing else asks for them again.
 */
export function reconcileAuthority(client: QueryClient): void {
  void client.invalidateQueries({ queryKey: ACTOR_QUERY_KEY })
  invalidateAccessVerdicts(client)
  readEditedListsAgain(client)
}

export function usePermission(perm: Permission): boolean {
  return useActorInForce()?.permissions.includes(perm) ?? false
}

export interface ResolvedPermissionSnapshot {
  /** Whether there is an account to answer for (see `actorInForce`). Without one, "no" is not a refusal yet. */
  readonly resolved: boolean
  /** Its permissions; empty while there is none. */
  readonly permissions: ReadonlySet<Permission>
}

/** All permissions at once, for what depends on several of them. */
export function useLastResolvedPermissions(): ResolvedPermissionSnapshot {
  const actor = useActorInForce()
  return useMemo(
    () => ({ resolved: actor !== undefined, permissions: new Set<Permission>(actor?.permissions) }),
    [actor],
  )
}
