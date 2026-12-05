import type { PatPurpose, Permission, Role } from '@agent-workflow/shared'
import type { OpaqueIdentity } from '@/platform/contracts/opaqueIdentity'
import type { ResolvedAuthoritySubject } from './types'

export type DirectTransport = 'http' | 'mcp' | 'cli'
export type PrincipalSource = 'session' | 'pat' | 'daemon' | 'cli' | 'system'

declare const requestAuthorityBrand: unique symbol
declare const directRequestAuthorityBrand: unique symbol
declare const admittedSessionCredentialBrand: unique symbol
declare const admittedPatCredentialBrand: unique symbol
declare const admittedDaemonCredentialBrand: unique symbol
declare const idempotencyKeyBrand: unique symbol
declare const delegatedAuthorityBrand: unique symbol
declare const directAuthenticatedAuthorityBrand: unique symbol
declare const legacyActorProjectionBrand: unique symbol
declare const presenceLeaseBrand: unique symbol

/** Opaque current-request authority. The subject claim lives only in the
 * identity-access runtime registry and cannot be spread, forged or serialized. */
export interface RequestAuthority {
  readonly [requestAuthorityBrand]: 'current-request-authority'
}

/** Opaque authority minted exactly once after a credential adapter admits a
 * session, PAT or daemon credential.  Account facts stay in the owning runtime
 * registry; transports pass this handle by identity. */
export interface DirectRequestAuthority extends RequestAuthority {
  readonly [directRequestAuthorityBrand]: 'direct-request-authority-v1'
}

/** Credential adapters freeze one of these branded facts only after the
 * corresponding token/session check succeeds.  The authority factory never
 * accepts a plain `{ userId, source }` mint request. */
export interface AdmittedSessionCredential {
  readonly [admittedSessionCredentialBrand]: 'admitted-session-credential-v1'
  readonly userId: string
}

export interface AdmittedPatCredential {
  readonly [admittedPatCredentialBrand]: 'admitted-pat-credential-v1'
  readonly userId: string
  readonly scopes: ReadonlyArray<Permission>
  readonly purpose: PatPurpose
  readonly patId: string
}

export interface AdmittedDaemonCredential {
  readonly [admittedDaemonCredentialBrand]: 'admitted-daemon-credential-v1'
}

export interface CommandContext {
  readonly authority: RequestAuthority
  readonly operationId: string
  readonly correlationId: string
  readonly causationId?: string
  readonly now: number
}

export interface QueryContext {
  readonly authority: RequestAuthority
  readonly operationId: string
  readonly correlationId: string
}

export type ValidatedIdempotencyKey = string & {
  readonly [idempotencyKeyBrand]: 'validated-idempotency-key'
}

export interface IdempotentCommandContext extends CommandContext {
  readonly idempotencyKey: ValidatedIdempotencyKey
}

export interface AuthenticatedPrincipal {
  readonly userId: string
  readonly source: PrincipalSource
}

/**
 * Current-request authority frozen by the authenticated transport. Unlike a
 * plain Actor this value can only be minted by the identity-access factory, so
 * operation descriptors cannot accept a forgeable role/permission bag.
 */
export interface AuthenticatedAuthoritySnapshot {
  readonly user: Readonly<{
    readonly id: string
    readonly username: string
    readonly displayName: string
    readonly role: Role
    readonly status: 'active' | 'disabled' | 'invited'
  }>
  readonly source: Extract<PrincipalSource, 'session' | 'pat' | 'daemon'>
  /** Already-resolved effective account permissions, narrowed by the token's matrix for `source: 'pat'`. */
  readonly permissions: ReadonlySet<Permission>
  /**
   * RFC-247 D2 — present only for `source: 'pat'`. Kept on the principal rather than re-read per request so the
   * purpose gate is a field comparison instead of another database round trip on every call.
   */
  readonly purpose?: PatPurpose
  /**
   * RFC-247 D16 — which token this is, for the call audit. Present only for `source: 'pat'`. The audit is keyed on
   * the token rather than the user: two of someone's tokens doing different things is precisely the distinction an
   * operator is trying to make when they open the log.
   */
  readonly patId?: string
  /** RFC-305 OCC/revalidation fence for role + per-account grants. */
  readonly authorityRevision?: number
}

/** The sole compatibility projection for bounded contexts that still consume
 * the legacy Actor shape.  It is produced from a registered authority claim,
 * never from caller-supplied account facts. */
export interface LegacyActorProjection extends AuthenticatedAuthoritySnapshot {
  readonly [legacyActorProjectionBrand]: 'legacy-actor-projection-v1'
  readonly userId: string
}

export interface DirectAuthenticatedAuthority extends LegacyActorProjection {
  readonly [directAuthenticatedAuthorityBrand]: 'direct-authenticated-authority'
}

export interface DelegatedRequestAuthority extends RequestAuthority {
  readonly [delegatedAuthorityBrand]: 'delegated-request-authority-v1'
}

export interface DirectAuthorityIdentity {
  readonly authority: DirectRequestAuthority
  readonly actor: DirectAuthenticatedAuthority
}

/** Deployment-selected credential admission. The shared HTTP transport binds
 * request facts without selecting a credential scheme or persistence store. */
export interface HttpAuthenticationParticipant {
  authenticate(request: {
    readonly method: string
    readonly path: string
    header(name: string): string | null
  }): Promise<
    | { readonly kind: 'public' }
    | { readonly kind: 'authenticated'; readonly identity: DirectAuthorityIdentity }
  >
}

/** An adapter-owned in-memory reference; transports never inspect its shape. */
export type WebSocketCredential = OpaqueIdentity<'websocket-credential'>

/** Identity mechanism selected once by bootstrap, shared by upgrade, open and
 * active revalidation. Frame expiry and coalescing remain synchronous. */
export interface WebSocketAuthenticationParticipant {
  resolveUpgrade(
    request: { readonly url: string; header(name: string): string | null },
    now?: number,
  ): Promise<{
    readonly actor: AuthenticatedAuthoritySnapshot | null
    readonly authority: DirectRequestAuthority | null
    readonly credential: WebSocketCredential
    readonly rejection?: {
      readonly code: string
      readonly message: string
      readonly status: 401 | 403
    }
  }>
  reresolve(credential: WebSocketCredential, now?: number): Promise<DirectAuthorityIdentity | null>
  revalidationKey(credential: WebSocketCredential): string
  expiresAt(credential: WebSocketCredential): number | null
}

/** Credential adapters may supply only the admitted credential facts.  The
 * runtime re-resolves current account state and mints the handle/projection as
 * one indivisible result. */
export interface DirectAuthorityAdmission {
  fromSession(credential: AdmittedSessionCredential): Promise<DirectAuthorityIdentity | null>
  fromPat(credential: AdmittedPatCredential): Promise<DirectAuthorityIdentity | null>
  fromDaemon(credential: AdmittedDaemonCredential): Promise<DirectAuthorityIdentity | null>
}

export interface DirectCommandContextFactory {
  fromAuthority(
    authority: DirectRequestAuthority,
    transport: DirectTransport,
    at?: number,
  ): CommandContext
  fromAuthorityWithIdempotency(
    authority: DirectRequestAuthority,
    transport: DirectTransport,
    key: ValidatedIdempotencyKey,
  ): IdempotentCommandContext
  resolveCommandContext(context: CommandContext): AuthenticatedPrincipal
}

export interface DirectQueryContextFactory {
  queryFromAuthority(authority: DirectRequestAuthority, transport: DirectTransport): QueryContext
  resolveQueryContext(context: QueryContext): AuthenticatedPrincipal
}

export interface DirectAuthorityBinding {
  authorityForLegacyProjection(projection: AuthenticatedAuthoritySnapshot): DirectRequestAuthority
  legacyProjectionForAuthority(authority: DirectRequestAuthority): DirectAuthenticatedAuthority
  /**
   * RFC-640: authentication already registered this exact compatibility projection at the credential edge; resolve the
   * original handle / projection pair by object identity (the former `routes/operationAuthority.ts` helper, which no
   * context may import as a value).
   */
  authenticatedAuthorityForLegacyProjection(
    projection: AuthenticatedAuthoritySnapshot,
  ): DirectAuthenticatedAuthority
}

/** Credential/inherited adapters receive current account facts, never a token secret or Actor. */
export interface CurrentSubjectAccessResolver {
  resolveCurrentSubject(userId: string): Promise<ResolvedAuthoritySubject | null>
}

export type DelegatedAuthorityAdmission = Readonly<{
  authority: DelegatedRequestAuthority
  actor: LegacyActorProjection
  context: CommandContext | IdempotentCommandContext
}>

export interface DelegatedRequestAuthorityFactory {
  forTaskExecution(input: {
    readonly ownerUserId: string | null
    readonly taskId: string
  }): Promise<DelegatedAuthorityAdmission | null>
  forSchedule(input: {
    readonly ownerUserId: string
    readonly scheduleId: string
    readonly invocation:
      | { readonly kind: 'automatic'; readonly occurrenceAt: number }
      | { readonly kind: 'manual' }
  }): Promise<DelegatedAuthorityAdmission | null>
  forWebhook(input: {
    readonly ownerUserId: string
    readonly triggerId: string
    readonly deliveryId: string
    readonly fireId: string
  }): Promise<DelegatedAuthorityAdmission | null>
  forEventAutomation(input: {
    readonly ownerUserId: string
    readonly origin: string
    readonly portId: 'task-automation-work-start.v1' | 'employee-automation-work-start.v1'
  }): Promise<
    | (Omit<DelegatedAuthorityAdmission, 'context'> & {
        readonly context: IdempotentCommandContext
      })
    | null
  >
  forCall(input: {
    readonly kind: 'call-workflow' | 'call-workgroup'
    readonly ownerUserId: string
    readonly parentTaskId: string
    readonly parentNodeRunId: string
  }): Promise<DelegatedAuthorityAdmission | null>
}

export interface PresenceLease {
  readonly [presenceLeaseBrand]: 'presence-lease-v1'
  release(): void
}

export interface PresenceConnectionTracker {
  /** Returns null for PAT/daemon authorities; only a session contributes online state. */
  open(authority: DirectRequestAuthority): PresenceLease | null
}

export interface PresenceQuery {
  snapshot(): ReadonlyArray<string>
}

// RFC-317 T41（findings TP-03）—— 出站授权围栏的**同步**读契约。传输层（ws/）经这条
// 端口取「账号是否仍有效 + 当前授权版本」，不再自己拼 `users` 表的 SQL。
//
// 放在 participants 而不是 queries：本模块的约定是「可执行查询用例进 queries.ts
// （GetUserAccess / requireUserAccess），**接口型端口**进 participants.ts
// （CurrentSubjectAccessResolver / PresenceQuery …）」。RFC-294 的跨界判据
// 也只允许 participants/events/types 走 type-only 边——一条被 type-only 引用的接口，
// 放 queries.ts 会直接判违规。
export type {
  AuthorityFenceRecord,
  UserAccessFenceReader,
} from '../application/ports/userAccessRepository'
