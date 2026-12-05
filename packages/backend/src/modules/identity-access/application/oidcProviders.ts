// RFC-036 — OIDC providers service. CRUD with AES-256-GCM-wrapped client
// secret at rest (via platform/crypto/secretBox), discovery probe for the /test endpoint,
// and a redacted-for-output view that never leaks the secret.
// RFC-639: the probe itself is an infrastructure adapter behind `OidcProviderProbe`
// (infrastructure/oidc/providerProbe.ts); the composition root wires the repository and the probe.

import { ulid } from 'ulid'
import type {
  CreateOidcProviderBody,
  OidcProvider,
  OidcProviderPublic,
  PatchOidcProviderBody,
} from '@agent-workflow/shared'
import { OidcProviderSchema } from '@agent-workflow/shared'
import type { SecretBox } from '@/platform/contracts/secretBox'
import type { OidcProviderRepository } from './ports/oidcProviderPersistence'
import type { OidcProviderProbe, ProbeResult } from './ports/oidcProviderProbe'
import { ConflictError, NotFoundError, ValidationError } from '@/platform/errors/domainErrors'

type OidcProviderPersistenceRecord = NonNullable<
  Awaited<ReturnType<OidcProviderRepository['findById']>>
>
type PatchOidcProviderRecord = Parameters<OidcProviderRepository['patch']>[0]['updates']

export interface OidcProvidersService {
  list(): Promise<OidcProvider[]>
  listPublic(): Promise<OidcProviderPublic[]>
  findById(id: string): Promise<OidcProvider | null>
  findBySlug(slug: string): Promise<OidcProvider | null>
  /** Returns the *raw* client_secret value — only call from token-exchange code paths. */
  resolveClientSecret(id: string): Promise<string | null>
  create(body: CreateOidcProviderBody, now?: number): Promise<OidcProvider>
  patch(id: string, body: PatchOidcProviderBody, now?: number): Promise<OidcProvider>
  remove(id: string, force?: boolean): Promise<void>
  probe(provider: OidcProvider, fetcher?: typeof fetch): Promise<ProbeResult>
}

export function createOidcProvidersService(deps: {
  readonly repository: OidcProviderRepository
  readonly secretBox: SecretBox
  readonly prober: OidcProviderProbe
}): OidcProvidersService {
  const { repository, secretBox } = deps

  function materialize(row: OidcProviderPersistenceRecord): OidcProvider {
    return OidcProviderSchema.parse({
      id: row.id,
      slug: row.slug,
      displayName: row.displayName,
      issuerUrl: row.issuerUrl,
      clientId: row.clientId,
      scopes: row.scopes,
      provisioning: row.provisioning,
      allowedEmailDomains: safeJson<string[]>(row.allowedEmailDomainsJson) ?? [],
      iconUrl: row.iconUrl,
      enabled: row.enabled,
      authorizationEndpoint: row.authorizationEndpoint ?? null,
      tokenEndpoint: row.tokenEndpoint ?? null,
      userinfoEndpoint: row.userinfoEndpoint ?? null,
      userinfoRequestStyle: row.userinfoRequestStyle,
      jwksUri: row.jwksUri ?? null,
      trustEmailVerified: row.trustEmailVerified,
      usernameClaim: row.usernameClaim ?? null,
      gitNameClaim: row.gitNameClaim ?? null,
      emailClaim: row.emailClaim ?? null,
      subjectClaim: row.subjectClaim ?? null,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    })
  }

  return {
    async list() {
      const rows = await repository.list()
      return rows.map(materialize)
    },
    async listPublic() {
      const rows = await repository.listEnabled()
      return rows.map((r) => ({ slug: r.slug, displayName: r.displayName, iconUrl: r.iconUrl }))
    },
    async findById(id) {
      const row = await repository.findById(id)
      return row === null ? null : materialize(row)
    },
    async findBySlug(slug) {
      const row = await repository.findBySlug(slug)
      return row === null ? null : materialize(row)
    },
    async resolveClientSecret(id) {
      const row = await repository.findById(id)
      if (row === null) return null
      return secretBox.unseal(row.clientSecretEnc)
    },
    async create(body, now = Date.now()) {
      const id = ulid()
      const result = await repository.insert({
        id,
        slug: body.slug,
        displayName: body.displayName,
        issuerUrl: body.issuerUrl,
        clientId: body.clientId,
        clientSecretEnc: secretBox.seal(body.clientSecret),
        scopes: body.scopes,
        provisioning: body.provisioning,
        allowedEmailDomainsJson: JSON.stringify(body.allowedEmailDomains ?? []),
        iconUrl: body.iconUrl,
        enabled: body.enabled,
        authorizationEndpoint: body.authorizationEndpoint ?? null,
        tokenEndpoint: body.tokenEndpoint ?? null,
        userinfoEndpoint: body.userinfoEndpoint ?? null,
        userinfoRequestStyle: body.userinfoRequestStyle ?? 'get_bearer',
        jwksUri: body.jwksUri ?? null,
        trustEmailVerified: body.trustEmailVerified ?? false,
        usernameClaim: body.usernameClaim ?? null,
        gitNameClaim: body.gitNameClaim ?? null,
        emailClaim: body.emailClaim ?? null,
        subjectClaim: body.subjectClaim ?? null,
        createdAt: now,
        updatedAt: now,
        schemaVersion: 1,
      })
      if (!result.ok) throw providerWriteError(result.code, id, body.slug)
      return materialize(result.value)
    },
    async patch(id, body, now = Date.now()) {
      const cur = await this.findById(id)
      if (!cur) throw new NotFoundError('oidc-provider-not-found', `provider ${id} not found`)
      // RFC-220 — subject namespace lock. Changing subjectClaim re-keys future
      // identities; rows written under the old namespace could then miss
      // (duplicate accounts) or collide with another user's old subject (login
      // as someone else). While ANY identity exists the change is refused; the
      // zero-identity predicate and the provider update share one synchronous
      // transaction so an in-flight callback's identity insert (also dbTxSync,
      // userIdentities.ts) serializes strictly before or after us — either we
      // 409 here or the callback's write-time recheck rejects with
      // provider-config-changed. Equal-value rewrites pass untouched.
      const subjectClaimChanges =
        body.subjectClaim !== undefined && body.subjectClaim !== cur.subjectClaim
      // Persistence records deliberately expose readonly fields. Build one
      // immutable patch value instead of mutating a DTO after construction;
      // this keeps the same closed contract for SQLite and PostgreSQL.
      const updates: PatchOidcProviderRecord = {
        updatedAt: now,
        ...(body.slug !== undefined && body.slug !== cur.slug ? { slug: body.slug } : {}),
        ...(body.displayName === undefined ? {} : { displayName: body.displayName }),
        ...(body.issuerUrl === undefined ? {} : { issuerUrl: body.issuerUrl }),
        ...(body.clientId === undefined ? {} : { clientId: body.clientId }),
        ...(body.scopes === undefined ? {} : { scopes: body.scopes }),
        ...(body.provisioning === undefined ? {} : { provisioning: body.provisioning }),
        ...(body.allowedEmailDomains === undefined
          ? {}
          : { allowedEmailDomainsJson: JSON.stringify(body.allowedEmailDomains) }),
        ...(body.iconUrl === undefined ? {} : { iconUrl: body.iconUrl }),
        ...(body.enabled === undefined ? {} : { enabled: body.enabled }),
        ...(body.authorizationEndpoint === undefined
          ? {}
          : { authorizationEndpoint: body.authorizationEndpoint }),
        ...(body.tokenEndpoint === undefined ? {} : { tokenEndpoint: body.tokenEndpoint }),
        ...(body.userinfoEndpoint === undefined ? {} : { userinfoEndpoint: body.userinfoEndpoint }),
        ...(body.userinfoRequestStyle === undefined
          ? {}
          : { userinfoRequestStyle: body.userinfoRequestStyle }),
        ...(body.jwksUri === undefined ? {} : { jwksUri: body.jwksUri }),
        ...(body.trustEmailVerified === undefined
          ? {}
          : { trustEmailVerified: body.trustEmailVerified }),
        ...(body.usernameClaim === undefined ? {} : { usernameClaim: body.usernameClaim }),
        ...(body.gitNameClaim === undefined ? {} : { gitNameClaim: body.gitNameClaim }),
        ...(body.emailClaim === undefined ? {} : { emailClaim: body.emailClaim }),
        ...(typeof body.clientSecret === 'string' && body.clientSecret.length > 0
          ? { clientSecretEnc: secretBox.seal(body.clientSecret) }
          : {}),
        ...(subjectClaimChanges ? { subjectClaim: body.subjectClaim } : {}),
      }
      const result = await repository.patch({ id, updates, subjectClaimChanges })
      if (!result.ok) throw providerWriteError(result.code, id, body.slug, 'disable')
      return materialize(result.value)
    },
    async remove(id, force = false) {
      const result = await repository.remove({ id, force })
      if (!result.ok) throw providerWriteError(result.code, id, undefined, 'delete')
    },
    async probe(provider, fetcher) {
      return await deps.prober.probe(provider, fetcher)
    },
  }
}

function providerWriteError(
  code:
    | 'oidc-provider-not-found'
    | 'oidc-slug-taken'
    | 'last-enabled-oidc-required'
    | 'subject-claim-locked-by-identities'
    | 'provider-still-linked',
  id: string,
  slug?: string,
  lastProviderOperation?: 'disable' | 'delete',
): Error {
  switch (code) {
    case 'oidc-provider-not-found':
      return new NotFoundError(code, `provider ${id} not found`)
    case 'oidc-slug-taken':
      return new ConflictError(code, `slug '${slug ?? ''}' already exists`)
    case 'last-enabled-oidc-required':
      return new ConflictError(
        code,
        `cannot ${lastProviderOperation ?? 'disable'} the last enabled identity provider while password login is disabled`,
      )
    case 'subject-claim-locked-by-identities':
      return new ConflictError(
        code,
        'subjectClaim cannot change while identities are linked to this provider; delete and recreate the provider instead',
      )
    case 'provider-still-linked':
      return new ConflictError(
        code,
        'one or more users still have identities linked to this provider',
      )
  }
}

function safeJson<T>(raw: string): T | null {
  try {
    return JSON.parse(raw) as T
  } catch {
    return null
  }
}

/** Redact a provider for API output — drops the encrypted secret. */
export function redactedProvider(p: OidcProvider): OidcProvider & { clientSecret: '***' } {
  // Schema doesn't include clientSecret; we still emit a sentinel so the UI
  // form can show "(hidden — enter a new value to overwrite)".
  return { ...p, clientSecret: '***' as const }
}

export { ValidationError as OidcValidationError }
