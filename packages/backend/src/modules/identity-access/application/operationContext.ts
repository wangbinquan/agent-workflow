import { SYSTEM_USER_ID } from '@agent-workflow/shared'
import type {
  AdmittedDaemonCredential,
  AdmittedPatCredential,
  AdmittedSessionCredential,
  AuthenticatedAuthoritySnapshot,
  AuthenticatedPrincipal,
  CommandContext,
  CurrentSubjectAccessResolver,
  DelegatedAuthorityAdmission,
  DelegatedRequestAuthority,
  DelegatedRequestAuthorityFactory,
  DirectAuthenticatedAuthority,
  DirectAuthorityAdmission,
  DirectAuthorityBinding,
  DirectAuthorityIdentity,
  DirectCommandContextFactory,
  DirectQueryContextFactory,
  DirectRequestAuthority,
  DirectTransport,
  IdempotentCommandContext,
  LegacyActorProjection,
  PrincipalSource,
  QueryContext,
  RequestAuthority,
  ValidatedIdempotencyKey,
} from '../public/participants'
import {
  projectOwnerlessLegacyActor,
  projectDelegatedLegacyActor,
  projectDirectLegacyActor,
  type DirectLegacyProjection,
} from './legacyActorProjection'

export type {
  AdmittedDaemonCredential,
  AdmittedPatCredential,
  AdmittedSessionCredential,
  AuthenticatedPrincipal,
  CommandContext,
  DelegatedAuthorityAdmission,
  DelegatedRequestAuthority,
  DirectAuthenticatedAuthority,
  DirectAuthorityIdentity,
  DirectRequestAuthority,
  DirectTransport,
  IdempotentCommandContext,
  LegacyActorProjection,
  PrincipalSource,
  QueryContext,
  RequestAuthority,
  ValidatedIdempotencyKey,
} from '../public/participants'

interface AuthorizationSubjectRef {
  readonly userId: string
}

type DelegatedSource =
  | 'schedule'
  | 'webhook'
  | 'event-automation'
  | 'task-execution'
  | 'call-workflow'
  | 'call-workgroup'
  | 'code-host'

interface TrustedContextMetadata {
  readonly source: PrincipalSource | DelegatedSource
  readonly transport: DirectTransport | 'delegated'
}

interface DelegatedClaim {
  readonly userId: string
  readonly revision: number
  readonly source: Extract<
    DelegatedSource,
    | 'schedule'
    | 'webhook'
    | 'event-automation'
    | 'task-execution'
    | 'call-workflow'
    | 'call-workgroup'
  >
  readonly actor: LegacyActorProjection
  readonly correlationId: string
  readonly attemptId?: string
}

const authoritySubjectResolver = Symbol('identity-access.authority-subject-resolver')
const contextMetadataResolver = Symbol('identity-access.context-metadata-resolver')

type InternallyOwnedContext = (CommandContext | QueryContext) & {
  readonly [contextMetadataResolver]?: () => TrustedContextMetadata
}
function subjectRef(userId: string): AuthorizationSubjectRef {
  return Object.freeze({ userId })
}

/** Every runtime owns these WeakMaps.  The non-enumerable resolver closes over
 * the owning instance so application use cases can validate a handle without a
 * process-global registry. */
export class AuthorityClaimRegistry {
  private readonly authorityClaims = new WeakMap<RequestAuthority, AuthorizationSubjectRef>()
  private readonly directClaims = new WeakMap<
    DirectRequestAuthority,
    Readonly<{ principal: AuthenticatedPrincipal; actor: DirectAuthenticatedAuthority }>
  >()
  private readonly authorityByProjection = new WeakMap<
    AuthenticatedAuthoritySnapshot,
    DirectRequestAuthority
  >()
  private readonly delegatedClaims = new WeakMap<DelegatedRequestAuthority, DelegatedClaim>()
  private readonly contextMetadata = new WeakMap<object, TrustedContextMetadata>()

  mintLocalAuthority(principal: AuthenticatedPrincipal): RequestAuthority {
    const authority = {} as RequestAuthority & Record<PropertyKey, unknown>
    this.registerAuthority(authority, principal.userId)
    return Object.freeze(authority)
  }

  mintDirectAuthority(
    principal: AuthenticatedPrincipal,
    projection: DirectLegacyProjection,
  ): DirectAuthorityIdentity {
    const actor = this.mintDirectAuthenticatedAuthority(projection)
    const authority = this.mintDirectRequestAuthority(principal.userId)
    this.directClaims.set(authority, Object.freeze({ principal, actor }))
    this.authorityByProjection.set(actor, authority)
    return Object.freeze({ authority, actor })
  }

  mintDelegatedAuthority(claim: DelegatedClaim): DelegatedRequestAuthority {
    const authority = {} as DelegatedRequestAuthority & Record<PropertyKey, unknown>
    this.registerAuthority(authority, claim.userId)
    this.delegatedClaims.set(authority, Object.freeze(claim))
    return Object.freeze(authority)
  }

  directClaim(authority: DirectRequestAuthority) {
    const claim = this.directClaims.get(authority)
    if (claim === undefined) throw new Error('foreign-direct-request-authority')
    return claim
  }

  directAuthorityForProjection(projection: AuthenticatedAuthoritySnapshot): DirectRequestAuthority {
    const authority = this.authorityByProjection.get(projection)
    if (authority === undefined) throw new Error('foreign-legacy-actor-projection')
    return authority
  }

  delegatedClaim(authority: DelegatedRequestAuthority): DelegatedClaim {
    const claim = this.delegatedClaims.get(authority)
    if (claim === undefined) throw new Error('foreign-delegated-request-authority')
    return claim
  }

  mintContext<T extends CommandContext | QueryContext>(
    value: T,
    metadata: TrustedContextMetadata,
  ): T {
    const context = value as T & Record<PropertyKey, unknown>
    Object.defineProperty(context, contextMetadataResolver, {
      enumerable: false,
      value: () => {
        const found = this.contextMetadata.get(context)
        if (found === undefined) throw new Error('untrusted-operation-context')
        return found
      },
    })
    this.contextMetadata.set(context, Object.freeze(metadata))
    return Object.freeze(context) as T
  }

  private mintDirectRequestAuthority(userId: string): DirectRequestAuthority {
    const authority = {} as DirectRequestAuthority & Record<PropertyKey, unknown>
    this.registerAuthority(authority, userId)
    return Object.freeze(authority)
  }

  private mintDirectAuthenticatedAuthority(
    projection: DirectLegacyProjection,
  ): DirectAuthenticatedAuthority {
    return Object.freeze({ ...projection }) as DirectAuthenticatedAuthority
  }

  private registerAuthority<T extends RequestAuthority>(handle: T, userId: string): void {
    Object.defineProperty(handle, authoritySubjectResolver, {
      enumerable: false,
      value: () => {
        const found = this.authorityClaims.get(handle)
        if (found === undefined) throw new Error('untrusted-request-authority')
        return found
      },
    })
    this.authorityClaims.set(handle, subjectRef(userId))
  }
}

export function subjectRefOf(authority: RequestAuthority): AuthorizationSubjectRef {
  const resolver: unknown = Reflect.get(authority, authoritySubjectResolver)
  if (typeof resolver !== 'function') throw new Error('untrusted-request-authority')
  return resolver()
}

export interface OperationContextFactoryDeps {
  readonly id: () => string
  readonly now: () => number
}

export class DirectAuthorityRuntime implements DirectAuthorityAdmission, DirectAuthorityBinding {
  constructor(
    private readonly currentSubjects: CurrentSubjectAccessResolver,
    private readonly registry: AuthorityClaimRegistry,
  ) {}

  fromSession(credential: AdmittedSessionCredential): Promise<DirectAuthorityIdentity | null> {
    return this.admit(credential.userId, { source: 'session' })
  }

  fromPat(credential: AdmittedPatCredential): Promise<DirectAuthorityIdentity | null> {
    return this.admit(credential.userId, {
      source: 'pat',
      patScopes: credential.scopes,
      patPurpose: credential.purpose,
      patId: credential.patId,
    })
  }

  fromDaemon(_credential: AdmittedDaemonCredential): Promise<DirectAuthorityIdentity | null> {
    return this.admit(SYSTEM_USER_ID, { source: 'daemon' })
  }

  private async admit(
    userId: string,
    input: Parameters<typeof projectDirectLegacyActor>[1],
  ): Promise<DirectAuthorityIdentity | null> {
    const current = await this.currentSubjects.resolveCurrentSubject(userId)
    if (current === null) return null
    return this.registry.mintDirectAuthority(
      Object.freeze({ userId: current.userId, source: input.source }),
      projectDirectLegacyActor(current, input),
    )
  }

  authorityForLegacyProjection(projection: AuthenticatedAuthoritySnapshot): DirectRequestAuthority {
    return this.registry.directAuthorityForProjection(projection)
  }

  legacyProjectionForAuthority(authority: DirectRequestAuthority): DirectAuthenticatedAuthority {
    return this.registry.directClaim(authority).actor
  }

  authenticatedAuthorityForLegacyProjection(
    projection: AuthenticatedAuthoritySnapshot,
  ): DirectAuthenticatedAuthority {
    return this.legacyProjectionForAuthority(this.authorityForLegacyProjection(projection))
  }
}

export class DirectOperationContextFactory
  implements DirectCommandContextFactory, DirectQueryContextFactory
{
  constructor(
    private readonly deps: OperationContextFactoryDeps,
    private readonly registry: AuthorityClaimRegistry,
  ) {}

  fromAuthority(
    authority: DirectRequestAuthority,
    transport: DirectTransport,
    at?: number,
  ): CommandContext {
    const claim = this.registry.directClaim(authority)
    return this.command(authority, claim.principal.source, transport, at)
  }

  fromAuthorityWithIdempotency(
    authority: DirectRequestAuthority,
    transport: DirectTransport,
    key: ValidatedIdempotencyKey,
  ): IdempotentCommandContext {
    const claim = this.registry.directClaim(authority)
    const operationId = this.deps.id()
    return this.registry.mintContext<IdempotentCommandContext>(
      {
        authority,
        operationId,
        correlationId: operationId,
        now: this.deps.now(),
        idempotencyKey: key,
      },
      { source: claim.principal.source, transport },
    )
  }

  /** Composition-only Task subcommand: preserve the admitted authority and use
   * the already allocated launch ID as its durable source-preparation key. */
  forTaskPreparation(authority: RequestAuthority, taskId: string): IdempotentCommandContext {
    const part = durableAttemptPart(taskId)
    const operationId = this.deps.id()
    return this.registry.mintContext<IdempotentCommandContext>(
      {
        authority,
        operationId,
        correlationId: taskId,
        causationId: taskId,
        now: this.deps.now(),
        idempotencyKey: JSON.stringify(['task-repository-source', part]) as ValidatedIdempotencyKey,
      },
      { source: 'task-execution', transport: 'delegated' },
    )
  }

  queryFromAuthority(authority: DirectRequestAuthority, transport: DirectTransport): QueryContext {
    const claim = this.registry.directClaim(authority)
    const operationId = this.deps.id()
    return this.registry.mintContext<QueryContext>(
      { authority, operationId, correlationId: operationId },
      { source: claim.principal.source, transport },
    )
  }

  resolveCommandContext(context: CommandContext): AuthenticatedPrincipal {
    const metadata = trustedContextMetadata(context)
    if (metadata.transport === 'delegated') throw new Error('direct-command-context-required')
    return Object.freeze({
      userId: subjectRefOf(context.authority).userId,
      source: metadata.source as PrincipalSource,
    })
  }

  resolveQueryContext(context: QueryContext): AuthenticatedPrincipal {
    const metadata = trustedContextMetadata(context)
    if (metadata.transport === 'delegated') throw new Error('direct-query-context-required')
    return Object.freeze({
      userId: subjectRefOf(context.authority).userId,
      source: metadata.source as PrincipalSource,
    })
  }

  /** Explicit local/test fixture surface.  It is intentionally absent from
   * the public Direct*ContextFactory contracts and has no production HTTP/MCP
   * consumer after RFC-347. */
  fromAuthenticatedPrincipal(
    principal: AuthenticatedPrincipal,
    transport: DirectTransport,
    at?: number,
  ): CommandContext {
    return this.command(
      this.registry.mintLocalAuthority(principal),
      principal.source,
      transport,
      at,
    )
  }

  fromAuthenticatedPrincipalWithIdempotency(
    principal: AuthenticatedPrincipal,
    transport: DirectTransport,
    key: ValidatedIdempotencyKey,
  ): IdempotentCommandContext {
    const authority = this.registry.mintLocalAuthority(principal)
    const operationId = this.deps.id()
    return this.registry.mintContext<IdempotentCommandContext>(
      {
        authority,
        operationId,
        correlationId: operationId,
        now: this.deps.now(),
        idempotencyKey: key,
      },
      { source: principal.source, transport },
    )
  }

  queryFromAuthenticatedPrincipal(
    principal: AuthenticatedPrincipal,
    transport: DirectTransport,
  ): QueryContext {
    const authority = this.registry.mintLocalAuthority(principal)
    const operationId = this.deps.id()
    return this.registry.mintContext<QueryContext>(
      { authority, operationId, correlationId: operationId },
      { source: principal.source, transport },
    )
  }

  private command(
    authority: RequestAuthority,
    source: PrincipalSource,
    transport: DirectTransport,
    at?: number,
  ): CommandContext {
    const operationId = this.deps.id()
    return this.registry.mintContext<CommandContext>(
      {
        authority,
        operationId,
        correlationId: operationId,
        now: at ?? this.deps.now(),
      },
      { source, transport },
    )
  }
}

/** Composition-only local operator participant. It resolves the selected
 * account once for the short-lived CLI process, but never mints an ordinary
 * session/PAT/daemon DirectRequestAuthority. */
export interface LocalOperatorIdentity {
  readonly actor: LegacyActorProjection
  commandContext(at?: number): CommandContext
  queryContext(): QueryContext
}

export class LocalOperatorContextFactory {
  constructor(
    private readonly currentSubjects: CurrentSubjectAccessResolver,
    private readonly contexts: DirectOperationContextFactory,
  ) {}

  async forUser(userId: string): Promise<LocalOperatorIdentity | null> {
    return this.forResolvedUser(userId, 'cli', 'cli')
  }

  /** Compatibility seam for legacy service callers that still carry only the
   * HTTP actor id. Unlike CLI break-glass, this preserves session semantics so
   * self-role and audit guards continue to see the acting account. */
  async forLegacyHttpUser(userId: string): Promise<LocalOperatorIdentity | null> {
    return this.forResolvedUser(userId, 'session', 'http')
  }

  private async forResolvedUser(
    userId: string,
    source: Extract<PrincipalSource, 'cli' | 'session'>,
    transport: Extract<DirectTransport, 'cli' | 'http'>,
  ): Promise<LocalOperatorIdentity | null> {
    const current = await this.currentSubjects.resolveCurrentSubject(userId)
    if (current === null) return null
    const actor = projectDelegatedLegacyActor(current)
    const principal = Object.freeze({ userId: current.userId, source })
    return Object.freeze({
      actor,
      commandContext: (at?: number) =>
        this.contexts.fromAuthenticatedPrincipal(principal, transport, at),
      queryContext: () => this.contexts.queryFromAuthenticatedPrincipal(principal, transport),
    })
  }
}

export function trustedContextMetadata(
  context: CommandContext | QueryContext,
): TrustedContextMetadata {
  const resolver = (context as InternallyOwnedContext)[contextMetadataResolver]
  if (typeof resolver !== 'function') throw new Error('untrusted-operation-context')
  return resolver()
}

export class DelegatedOperationContextFactory implements DelegatedRequestAuthorityFactory {
  constructor(
    private readonly deps: OperationContextFactoryDeps,
    private readonly currentSubjects: CurrentSubjectAccessResolver,
    private readonly registry: AuthorityClaimRegistry,
  ) {}

  forTaskExecution(input: {
    readonly ownerUserId: string | null
    readonly taskId: string
  }): Promise<DelegatedAuthorityAdmission | null> {
    if (input.ownerUserId !== null) {
      return this.admit({
        userId: input.ownerUserId,
        source: 'task-execution',
        correlationId: input.taskId,
      })
    }
    const authority = this.registry.mintDelegatedAuthority({
      userId: SYSTEM_USER_ID,
      revision: 0,
      source: 'task-execution',
      actor: projectOwnerlessLegacyActor(),
      correlationId: input.taskId,
    })
    const registered = this.registry.delegatedClaim(authority)
    return Promise.resolve(
      Object.freeze({
        authority,
        actor: registered.actor,
        context: this.fromAuthority(authority),
      }),
    )
  }

  forSchedule(input: {
    readonly ownerUserId: string
    readonly scheduleId: string
    readonly invocation:
      | { readonly kind: 'automatic'; readonly occurrenceAt: number }
      | { readonly kind: 'manual' }
  }): Promise<DelegatedAuthorityAdmission | null> {
    return this.admit({
      userId: input.ownerUserId,
      source: 'schedule',
      correlationId: input.scheduleId,
      ...(input.invocation.kind === 'automatic'
        ? { attemptId: String(input.invocation.occurrenceAt) }
        : {}),
    })
  }

  forWebhook(input: {
    readonly ownerUserId: string
    readonly triggerId: string
    readonly deliveryId: string
    readonly fireId: string
  }): Promise<DelegatedAuthorityAdmission | null> {
    return this.admit({
      userId: input.ownerUserId,
      source: 'webhook',
      correlationId: JSON.stringify([input.triggerId, input.deliveryId]),
      attemptId: input.fireId,
    })
  }

  async forEventAutomation(input: {
    readonly ownerUserId: string
    readonly origin: string
    readonly portId: 'task-automation-work-start.v1' | 'employee-automation-work-start.v1'
  }): Promise<
    | (Omit<DelegatedAuthorityAdmission, 'context'> & {
        readonly context: IdempotentCommandContext
      })
    | null
  > {
    const admitted = await this.admit({
      userId: input.ownerUserId,
      source: 'event-automation',
      correlationId: input.origin,
      attemptId: input.portId,
    })
    if (admitted === null) return null
    if (!('idempotencyKey' in admitted.context)) {
      throw new Error('event-automation-idempotent-context-required')
    }
    return Object.freeze({ ...admitted, context: admitted.context })
  }

  forCall(input: {
    readonly kind: 'call-workflow' | 'call-workgroup'
    readonly ownerUserId: string
    readonly parentTaskId: string
    readonly parentNodeRunId: string
  }): Promise<DelegatedAuthorityAdmission | null> {
    return this.admit({
      userId: input.ownerUserId,
      source: input.kind,
      correlationId: input.parentTaskId,
      attemptId: input.parentNodeRunId,
    })
  }

  fromAuthority(authority: DelegatedRequestAuthority): CommandContext | IdempotentCommandContext {
    const claim = this.registry.delegatedClaim(authority)
    const operationId = this.deps.id()
    const common = {
      authority,
      operationId,
      correlationId: claim.correlationId,
      now: this.deps.now(),
    }
    if (claim.attemptId === undefined) {
      return this.registry.mintContext<CommandContext>(common, {
        source: claim.source,
        transport: 'delegated',
      })
    }
    const attemptId = durableAttemptPart(claim.attemptId)
    return this.registry.mintContext<IdempotentCommandContext>(
      {
        ...common,
        causationId: attemptId,
        idempotencyKey: JSON.stringify([
          claim.source,
          durableAttemptPart(claim.correlationId),
          attemptId,
        ]) as ValidatedIdempotencyKey,
      },
      { source: claim.source, transport: 'delegated' },
    )
  }

  private async admit(
    claim: Omit<DelegatedClaim, 'revision' | 'actor'>,
  ): Promise<DelegatedAuthorityAdmission | null> {
    const current = await this.currentSubjects.resolveCurrentSubject(claim.userId)
    if (current === null) return null
    const authority = this.registry.mintDelegatedAuthority({
      ...claim,
      userId: current.userId,
      revision: current.accessRevision,
      actor: projectDelegatedLegacyActor(current),
    })
    const registered = this.registry.delegatedClaim(authority)
    return Object.freeze({
      authority,
      actor: registered.actor,
      context: this.fromAuthority(authority),
    })
  }
}

function durableAttemptPart(value: string): string {
  if (value.length === 0 || value.length > 512 || value.trim() !== value) {
    throw new Error('invalid-durable-source-attempt')
  }
  return value
}
