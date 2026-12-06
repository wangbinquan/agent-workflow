// RFC-321 — session-only self-service code-host push credentials.
//
// RFC-638 (RFC-294 S14 step 1): moved verbatim from `routes/accountRepositoryTransportCredentials.ts` into source-control's
// inbound HTTP bindings — the credential service it calls is source-control's (RFC-321). The identity probe is now a port
// this binding declares (`RepositoryCredentialIdentityProbe`); bootstrap hands integration's probe over, which satisfies it
// structurally, so the binding no longer reads integration's types. The route registry (RFC-640) and the request principal
// accessor (RFC-642) have since moved into platform/http; the actor type is this module's own port.
//
// The plaintext token exists only in the PUT seal command or one-shot POST
// identity probe. Validation failures deliberately return a generic error
// without serializing Zod issues or request data.

import type { Hono, Context } from 'hono'
import {
  CodeHostProviderSchema,
  PutOwnCodeHostPushCredentialRequestSchema,
  TestOwnCodeHostPushCredentialRequestSchema,
  type CodeHostProvider,
  type CodeHostTestResult,
  type OwnCodeHostPushCredentialList,
  type OwnCodeHostPushCredentialSummary,
  type PutOwnCodeHostPushCredentialRequest,
  type TestOwnCodeHostPushCredentialRequest,
} from '@agent-workflow/shared'
import type { Actor } from '../../application/ports/actor'
import { requestPrincipalOf } from '@/platform/http/requestPrincipal'
import type { CurrentSubjectAccessResolver } from '@/modules/identity-access/public/participants'
import {
  RepositoryTransportCredentialError,
  type OwnRepositoryCredentialSubject,
} from '../../domain/repositoryTransportCredential'
import { registerRoute } from '@/platform/http/routeRegistry'
import {
  ConflictError,
  DomainError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '@/platform/errors/domainErrors'
import { safeJsonOrEmpty } from '@/platform/http/requestParsing'

const OPERATION_LIMIT_PER_MINUTE = 20
const OPERATION_LIMIT_WINDOW_MS = 60_000

type AccountPersonalCredentialResolution =
  | {
      readonly ok: true
      readonly credential: {
        readonly provider: CodeHostProvider
        readonly baseUrl: string
        readonly token: string
        readonly rejectUnauthorized: boolean
      }
    }
  | {
      readonly ok: false
      readonly code:
        | 'code-host-push-credential-connection-missing'
        | 'code-host-push-credential-stale'
        | 'code-host-push-credential-unavailable'
    }

interface AccountRepositoryTransportCredentials {
  list(subject: OwnRepositoryCredentialSubject): Promise<OwnCodeHostPushCredentialList>
  put(
    subject: OwnRepositoryCredentialSubject,
    provider: CodeHostProvider,
    request: PutOwnCodeHostPushCredentialRequest,
  ): Promise<OwnCodeHostPushCredentialSummary>
  remove(
    subject: OwnRepositoryCredentialSubject,
    provider: CodeHostProvider,
  ): Promise<{ readonly removed: boolean }>
  resolvePersonalForTest(
    subject: OwnRepositoryCredentialSubject,
    provider: CodeHostProvider,
    request: TestOwnCodeHostPushCredentialRequest,
  ): Promise<AccountPersonalCredentialResolution>
}

/** The code-host identity probe this binding needs; integration's probe satisfies it structurally (bootstrap binds it). */
export interface RepositoryCredentialIdentityProbe {
  probe(credential: {
    readonly provider: CodeHostProvider
    readonly baseUrl: string
    readonly token: string
    readonly rejectUnauthorized: boolean
  }): Promise<CodeHostTestResult>
}

export interface AccountRepositoryTransportCredentialRouteDeps {
  readonly credentials: AccountRepositoryTransportCredentials
  /** identity-access owns this port; re-declaring its shape here only hid the
   *  fact that the route already depends on it. */
  readonly currentSubjects: CurrentSubjectAccessResolver
  /** RFC-450: integration's identity probe; the outbound fetch is bound by assembly. RFC-638: typed by this binding's port. */
  readonly connectionProbe: RepositoryCredentialIdentityProbe
}

class AccountCredentialOperationLimiter {
  private readonly hits = new Map<string, number[]>()

  allow(userId: string, now = Date.now()): boolean {
    const cutoff = now - OPERATION_LIMIT_WINDOW_MS
    const retained = (this.hits.get(userId) ?? []).filter((hit) => hit >= cutoff)
    if (retained.length >= OPERATION_LIMIT_PER_MINUTE) {
      this.hits.set(userId, retained)
      return false
    }
    retained.push(now)
    this.hits.set(userId, retained)
    return true
  }
}

function providerOf(raw: string): CodeHostProvider {
  const parsed = CodeHostProviderSchema.safeParse(raw)
  if (!parsed.success) {
    throw new NotFoundError('code-host-provider-unknown', `unknown code host provider '${raw}'`)
  }
  return parsed.data
}

async function credentialCall<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation()
  } catch (error) {
    if (!(error instanceof RepositoryTransportCredentialError)) throw error
    if (error.kind === 'validation') throw new ValidationError(error.code, error.message)
    if (error.kind === 'conflict') throw new ConflictError(error.code, error.message)
    throw new NotFoundError(error.code, error.message)
  }
}

async function currentSessionSubject(
  c: Context,
  currentSubjects: AccountRepositoryTransportCredentialRouteDeps['currentSubjects'],
): Promise<OwnRepositoryCredentialSubject> {
  const actor = requestPrincipalOf<Actor>(c)
  if (actor.source !== 'session') {
    throw new ForbiddenError(
      'session-required',
      'code-host push credentials can only be managed by an interactive user session',
    )
  }
  const subject = await currentSubjects.resolveCurrentSubject(actor.user.id)
  if (subject === null) {
    throw new ForbiddenError('account-subject-unavailable', 'the current account is not active')
  }
  return { kind: 'user', userId: subject.userId }
}

function requireOperationBudget(limiter: AccountCredentialOperationLimiter, userId: string): void {
  if (limiter.allow(userId)) return
  throw new DomainError(
    'code-host-push-credential-rate-limited',
    'too many code-host push credential operations; try again later',
    'rate-limited',
  )
}

export function mountAccountRepositoryTransportCredentialRoutes(
  app: Hono,
  routeDeps: AccountRepositoryTransportCredentialRouteDeps,
): void {
  const credentials = routeDeps.credentials
  const limiter = new AccountCredentialOperationLimiter()

  registerRoute(
    app,
    {
      method: 'GET',
      path: '/api/account/code-host-push-credentials',
      permissions: ['account:self'],
      tokenAccess: 'never',
      summary: 'List the current user code-host push credential summaries',
    },
    async (c) =>
      c.json(await credentials.list(await currentSessionSubject(c, routeDeps.currentSubjects))),
  )

  registerRoute(
    app,
    {
      method: 'PUT',
      path: '/api/account/code-host-push-credentials/:provider',
      permissions: ['account:self'],
      tokenAccess: 'never',
      summary: 'Create or replace the current user code-host push credential',
    },
    async (c) => {
      const subject = await currentSessionSubject(c, routeDeps.currentSubjects)
      requireOperationBudget(limiter, subject.userId)
      const provider = providerOf(c.req.param('provider'))
      const parsed = PutOwnCodeHostPushCredentialRequestSchema.safeParse(
        await safeJsonOrEmpty(c.req.raw),
      )
      if (!parsed.success) {
        throw new ValidationError(
          'code-host-push-credential-invalid',
          'invalid code-host push credential body',
        )
      }
      return c.json(await credentialCall(() => credentials.put(subject, provider, parsed.data)))
    },
  )

  registerRoute(
    app,
    {
      method: 'POST',
      path: '/api/account/code-host-push-credentials/:provider/test',
      permissions: ['account:self'],
      tokenAccess: 'never',
      summary: 'Test the current user code-host push credential identity',
    },
    async (c) => {
      const subject = await currentSessionSubject(c, routeDeps.currentSubjects)
      requireOperationBudget(limiter, subject.userId)
      const provider = providerOf(c.req.param('provider'))
      const parsed = TestOwnCodeHostPushCredentialRequestSchema.safeParse(
        await safeJsonOrEmpty(c.req.raw),
      )
      if (!parsed.success) {
        throw new ValidationError(
          'code-host-push-credential-invalid',
          'invalid code-host push credential test body',
        )
      }
      const resolved = await credentials.resolvePersonalForTest(subject, provider, parsed.data)
      if (!resolved.ok) {
        const message =
          resolved.code === 'code-host-push-credential-connection-missing'
            ? `${provider} has no configured code-host connection`
            : resolved.code === 'code-host-push-credential-stale'
              ? 'the code-host connection changed; refresh before testing the credential'
              : 'no stored personal credential is available; enter a token before testing'
        if (resolved.code === 'code-host-push-credential-unavailable') {
          throw new ValidationError(resolved.code, message)
        }
        throw new ConflictError(resolved.code, message)
      }
      const credential = resolved.credential
      return c.json(
        await routeDeps.connectionProbe.probe({
          provider: credential.provider,
          baseUrl: credential.baseUrl,
          token: credential.token,
          rejectUnauthorized: credential.rejectUnauthorized,
        }),
      )
    },
  )

  registerRoute(
    app,
    {
      method: 'DELETE',
      path: '/api/account/code-host-push-credentials/:provider',
      permissions: ['account:self'],
      tokenAccess: 'never',
      summary: 'Remove the current user code-host push credential',
    },
    async (c) => {
      const subject = await currentSessionSubject(c, routeDeps.currentSubjects)
      requireOperationBudget(limiter, subject.userId)
      return c.json(
        await credentialCall(() =>
          credentials.remove(subject, providerOf(c.req.param('provider'))),
        ),
      )
    },
  )
}
