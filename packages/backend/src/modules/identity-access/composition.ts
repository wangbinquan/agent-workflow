import { SYSTEM_USER_ID } from '@agent-workflow/shared'
import { ulid } from 'ulid'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { SecretBox } from '@/platform/contracts/secretBox'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import { createAuthRuntime, type AuthRuntime } from './application/authRuntime'
import type {
  AuthRuntimeOptions,
  DatabaseSourceWriteWindow,
} from './application/ports/authPersistence'
import {
  createTokenCallAuditParticipant,
  type TokenCallAuditParticipant,
} from './application/tokenCallAudit'
import { createOidcProvidersService, type OidcProvidersService } from './application/oidcProviders'
import { createAuthPersistence } from './infrastructure/authPersistence'
import { createTokenCallAuditPersistence } from './infrastructure/tokenCallAuditPersistence'
import { DrizzleOidcProviderRepository } from './infrastructure/oidcProviderRepository'
import type { OidcProviderProbe } from './application/ports/oidcProviderProbe'
import { TrackUserPresence } from './application/commands/trackUserPresence'
import { RuntimePresenceConnections } from './application/runtimePresenceConnections'
import { GetUserPresence } from './application/queries/getUserPresence'
import {
  InMemoryUserPresenceStore,
  PerformanceMonotonicClock,
  TimeoutPresenceTimer,
} from './infrastructure/inMemoryPresence'
import { CreateManagedUser } from './application/commands/createManagedUser'
import { UpdateUserAccess } from './application/commands/updateUserAccess'
import {
  AuthorityClaimRegistry,
  DelegatedOperationContextFactory,
  DirectAuthorityRuntime,
  DirectOperationContextFactory,
  LocalOperatorContextFactory,
} from './application/operationContext'
import { GetUserAccess } from './application/queries/getUserAccess'
import { createAuthorityFence, type AuthorityFence } from './application/authorityFence'
import { GetUserGitCommitIdentity } from './application/queries/getUserGitCommitIdentity'
import { GetUserProfile } from './application/queries/getUserProfile'
import { UpdateOwnProfile } from './application/commands/updateOwnProfile'
import { SyncOidcProfile } from './application/commands/syncOidcProfile'
import { ResolveAuthority } from './application/queries/resolveAuthority'
import {
  AuthorityFenceCache,
  createUserAccessRepository,
  createUserAccessTransactionRunner,
} from './infrastructure/userAccessPersistence'
import {
  IdentityAccessObservability,
  type IdentityAccessDiagnostics,
} from './infrastructure/identityAccessObservability'
import type {
  DelegatedRequestAuthorityFactory,
  DirectCommandContextFactory,
  DirectAuthorityAdmission,
  DirectAuthorityBinding,
  DirectQueryContextFactory,
  PresenceConnectionTracker,
  PresenceQuery,
} from './public/participants'
import type {
  PublicUserDirectory,
  UserAccessFenceReader,
  UserAccessReadRepository,
} from './application/ports/userAccessRepository'
import type { UserAccessTransactionRunner } from './application/ports/userAccessTransaction'
import type { DisabledOwnerRuntimeTests } from './application/ports/disabledOwnerRuntimeTests'

interface RuntimeIdentityAccessEventSink {
  authorityRevisionChanged(input: {
    readonly userId: string
    readonly revision: number
    readonly onFailure: (error: unknown) => void
  }): void
}

interface RuntimePresenceProjectionSink {
  publish(changes: ReadonlyArray<{ readonly userId: string; readonly online: boolean }>): void
}

export interface IdentityAccessRuntime {
  /** Root-only context for an already admitted Task preparation subcommand. */
  readonly taskPreparationContext: DirectOperationContextFactory['forTaskPreparation']
  readonly contexts: DirectCommandContextFactory & DirectQueryContextFactory
  readonly directAuthority: DirectAuthorityAdmission & DirectAuthorityBinding
  /** Composition-only local CLI participant; not an HTTP/MCP authority mint. */
  readonly localOperator: LocalOperatorContextFactory
  readonly delegatedRequests: DelegatedRequestAuthorityFactory
  readonly createManagedUser: CreateManagedUser
  readonly updateUserAccess: UpdateUserAccess
  readonly getUserAccess: GetUserAccess
  readonly getUserProfile: GetUserProfile
  readonly getUserGitCommitIdentity: GetUserGitCommitIdentity
  readonly updateOwnProfile: UpdateOwnProfile
  readonly userDirectory: PublicUserDirectory
  readonly syncOidcProfile: SyncOidcProfile
  readonly resolveAuthority: ResolveAuthority
  /** RFC-650 — the outbound authority fence's verdict; bootstrap hands it to the WebSocket adapter. */
  readonly accountFence: AuthorityFence
  readonly diagnostics: IdentityAccessDiagnostics
  readonly presenceConnections: PresenceConnectionTracker
  readonly presenceQuery: PresenceQuery
  shutdown(): void
}

export type IdentityAccessModule = IdentityAccessRuntime
export type IdentityAccessFixtureRuntime = Omit<IdentityAccessRuntime, 'contexts'> & {
  /** Explicit test-only plain-principal context seam. */
  readonly contexts: DirectOperationContextFactory
  readonly trackUserPresence: TrackUserPresence
  readonly getUserPresence: GetUserPresence
}

export interface CreateIdentityAccessRuntimeInput {
  /** 两个 provider 同一份持久化（RFC-359 W4-D8）；装配入口收中立句柄。 */
  readonly db: PersistenceDb
  /**
   * RFC-666: Resource Catalog ends a disabled account's MCP runtime tests in the account write's transaction (its table);
   * bootstrap hands the owner over on every root. Required: a root that forgot it would disable accounts but leave their
   * runtime tests running.
   */
  readonly runtimeTests: DisabledOwnerRuntimeTests
  readonly events?: RuntimeIdentityAccessEventSink
  readonly presenceProjection?: RuntimePresenceProjectionSink
  readonly id?: () => string
  readonly now?: () => number
}

interface IdentityAccessPersistence {
  readonly repository: UserAccessReadRepository & UserAccessFenceReader
  readonly transactions: UserAccessTransactionRunner
}

/** Pure composition factory（两个 provider 同一份实现，RFC-359 W4-D8）.  Runtime lifetime belongs to
 * the caller; there is deliberately no DB-keyed cache and no WS import in this module. */
export function createIdentityAccessRuntime(
  input: CreateIdentityAccessRuntimeInput,
): IdentityAccessRuntime {
  return buildIdentityAccessRuntime(input, neutralPersistence(input.db, input.runtimeTests), false)
}

function buildIdentityAccessRuntime(
  input: Omit<CreateIdentityAccessRuntimeInput, 'db' | 'runtimeTests'>,
  persistence: IdentityAccessPersistence,
  exposeFixtures: false,
): IdentityAccessRuntime
function buildIdentityAccessRuntime(
  input: Omit<CreateIdentityAccessRuntimeInput, 'db' | 'runtimeTests'>,
  persistence: IdentityAccessPersistence,
  exposeFixtures: true,
): IdentityAccessFixtureRuntime
function buildIdentityAccessRuntime(
  input: Omit<CreateIdentityAccessRuntimeInput, 'db' | 'runtimeTests'>,
  persistence: IdentityAccessPersistence,
  exposeFixtures: boolean,
): IdentityAccessRuntime | IdentityAccessFixtureRuntime {
  const { repository, transactions } = persistence
  const observability = new IdentityAccessObservability()
  const resolveAuthority = new ResolveAuthority({ repository, observer: observability })
  const factoryDeps = { id: input.id ?? ulid, now: input.now ?? Date.now }
  const registry = new AuthorityClaimRegistry()
  const directAuthority = new DirectAuthorityRuntime(resolveAuthority, registry)
  const contexts = new DirectOperationContextFactory(factoryDeps, registry)
  const delegatedRequests = new DelegatedOperationContextFactory(
    factoryDeps,
    resolveAuthority,
    registry,
  )
  const presenceStore = new InMemoryUserPresenceStore()
  const presenceClock = new PerformanceMonotonicClock()
  const graceTimer = new TimeoutPresenceTimer()
  const batchTimer = new TimeoutPresenceTimer()
  const trackUserPresence = new TrackUserPresence({
    store: presenceStore,
    graceTimer,
    batchTimer,
    clock: presenceClock,
    observer: {
      presenceChanged(changes) {
        input.presenceProjection?.publish(changes)
      },
    },
  })
  const getUserPresence = new GetUserPresence(presenceStore, presenceClock)
  const presenceConnections = new RuntimePresenceConnections(directAuthority, trackUserPresence)
  const publicContexts: DirectCommandContextFactory & DirectQueryContextFactory = Object.freeze({
    fromAuthority: contexts.fromAuthority.bind(contexts),
    fromAuthorityWithIdempotency: contexts.fromAuthorityWithIdempotency.bind(contexts),
    resolveCommandContext: contexts.resolveCommandContext.bind(contexts),
    queryFromAuthority: contexts.queryFromAuthority.bind(contexts),
    resolveQueryContext: contexts.resolveQueryContext.bind(contexts),
  })

  const runtime: IdentityAccessRuntime = Object.freeze({
    contexts: publicContexts,
    taskPreparationContext: contexts.forTaskPreparation.bind(contexts),
    directAuthority,
    localOperator: new LocalOperatorContextFactory(resolveAuthority, contexts),
    delegatedRequests,
    createManagedUser: new CreateManagedUser({
      transactions,
      auditId: factoryDeps.id,
      systemUserId: SYSTEM_USER_ID,
      observer: observability,
    }),
    updateUserAccess: new UpdateUserAccess({
      transactions,
      auditId: factoryDeps.id,
      systemUserId: SYSTEM_USER_ID,
      events: {
        authorityRevisionChanged(event) {
          input.events?.authorityRevisionChanged({
            userId: event.subjectRef.userId,
            revision: event.revision,
            onFailure(error) {
              observability.targetedRefreshFailure({
                userId: event.subjectRef.userId,
                revision: event.revision,
                error,
              })
            },
          })
        },
      },
      observer: observability,
    }),
    getUserAccess: new GetUserAccess(repository),
    getUserProfile: new GetUserProfile(repository),
    getUserGitCommitIdentity: new GetUserGitCommitIdentity(repository, SYSTEM_USER_ID),
    updateOwnProfile: new UpdateOwnProfile({
      transactions,
      systemUserId: SYSTEM_USER_ID,
      auditId: factoryDeps.id,
    }),
    userDirectory: Object.freeze({
      findByUsername: repository.findByUsername.bind(repository),
      search: repository.search.bind(repository),
      lookup: repository.lookup.bind(repository),
    }),
    syncOidcProfile: new SyncOidcProfile({
      transactions,
      auditId: factoryDeps.id,
      operationId: factoryDeps.id,
      now: factoryDeps.now,
    }),
    presenceConnections,
    presenceQuery: Object.freeze({ snapshot: () => getUserPresence.snapshot() }),
    resolveAuthority,
    accountFence: createAuthorityFence(repository),
    diagnostics: observability,
    shutdown() {
      presenceConnections.shutdown()
      graceTimer.clear()
      batchTimer.clear()
    },
  })
  if (!exposeFixtures) return runtime
  return Object.freeze({
    ...runtime,
    contexts,
    trackUserPresence,
    getUserPresence,
  })
}

/** Explicit local/test fixture factory. Production daemon/server code receives
 * one createIdentityAccessRuntime result from its bootstrap root. */
export function composeIdentityAccess(
  db: PersistenceDb,
  runtimeTests: DisabledOwnerRuntimeTests,
): IdentityAccessFixtureRuntime {
  return buildIdentityAccessRuntime({}, neutralPersistence(db, runtimeTests), true)
}

export { createEventAutomationDelegatedContextBinding } from './application/adapters/event-automation-adapter'

function neutralPersistence(
  db: PersistenceDb,
  runtimeTests: DisabledOwnerRuntimeTests,
): IdentityAccessPersistence {
  // 围栏缓存与写事务绑在同一份：提交后刷新的就是围栏读的那份。
  const fenceCache = new AuthorityFenceCache()
  return {
    repository: createUserAccessRepository(db, fenceCache),
    transactions: createUserAccessTransactionRunner(db, fenceCache, runtimeTests),
  }
}

export { schemaContribution } from './composition/schema'

// RFC-359 W4-D9 —— 认证运行时与 PAT 审计的装配：两个 provider 同一份实现，入口收中立句柄。
// RFC-639: moved here from the legacy `auth/composition.ts` (RFC-294 design §2: the module root is the assembly file).

export interface CreateAuthRuntimeInput {
  readonly db: PersistenceDb
  /**
   * Post-commit transport invalidation; never receives a DB handle. Required (RFC-639): the daemon
   * bootstrap passes its WS revalidation hook (the live credential cache), the standalone CLI a no-op;
   * this module takes no WS import, so there is no default here.
   */
  readonly onCredentialRevoked: NonNullable<AuthRuntimeOptions['onCredentialRevoked']>
  /** RFC-349 T10: omitted everywhere except daemon bootstrap (always writable). */
  readonly sourceWriteWindow?: DatabaseSourceWriteWindow
  /**
   * RFC-651: test fixtures only. True keeps the pre-RFC-221 daemon-token fixture access on an administered database;
   * omitted (false) everywhere in production.
   */
  readonly legacyDaemonTestAccess?: boolean
}

export function createAuthRuntimeFor(input: CreateAuthRuntimeInput): AuthRuntime {
  return createAuthRuntime({
    provider: databaseSessionFor(input.db).engine.provider,
    persistence: createAuthPersistence(input.db),
    options: {
      allowLegacyDaemonTestAccess: input.legacyDaemonTestAccess === true,
      onCredentialRevoked: input.onCredentialRevoked,
      ...(input.sourceWriteWindow === undefined
        ? {}
        : { sourceWriteWindow: input.sourceWriteWindow }),
    },
  })
}

export function createTokenCallAudit(db: PersistenceDb): TokenCallAuditParticipant {
  return createTokenCallAuditParticipant(createTokenCallAuditPersistence(db))
}

/**
 * RFC-639: the OIDC provider administration with its persistence. The connectivity probe is handed in: only the HTTP
 * assembly needs this service, and it takes the probe adapter from `composition/routes.ts`, so the module root (which
 * the CLI, the maintenance worker and many tests import) never loads the OIDC adapters or their module-level caches.
 */
export function createOidcProvidersFor(input: {
  readonly db: PersistenceDb
  readonly secretBox: SecretBox
  readonly prober: OidcProviderProbe
}): OidcProvidersService {
  return createOidcProvidersService({
    repository: new DrizzleOidcProviderRepository(input.db),
    secretBox: input.secretBox,
    prober: input.prober,
  })
}

export type { AuthRuntime } from './application/authRuntime'
export type { DatabaseSourceWriteWindow } from './application/ports/authPersistence'
export type { TokenCallAuditParticipant } from './application/tokenCallAudit'
export { createTokenAuditMaintenanceJobHandlers } from './application/tokenAuditMaintenanceJobs'
export { hashPassword } from './infrastructure/passwords'
// RFC-639: the route mounts and the OIDC probe adapter are offered from `composition/routes.ts` (HTTP only).
