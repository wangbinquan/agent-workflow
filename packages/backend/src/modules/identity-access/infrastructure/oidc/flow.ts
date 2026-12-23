// RFC-036 — in-memory PKCE + state table for OIDC login/link flows. 5-minute TTL + one-shot consume (callback
// retrieves and deletes the entry in one step) per design.md §5.2.
// RFC-698 (RFC-294 S20, identity-access): the table is an instance — the daemon start builds one per daemon start and
// hands it through the session, the application and the HTTP composition to the login start and callback routes (both
// provider applications of one daemon share it, so a login in flight across a provider switch still completes). Nothing
// lives at module level.

import { createHash, randomBytes } from 'node:crypto'
import type { OidcLoginFlows, PendingFlow } from '../../application/ports/oidcSignIn'

const TTL_MS = 5 * 60 * 1000

/**
 * Reduce a caller-supplied post-login redirect to a safe same-origin relative
 * path, or undefined. Must start with a single '/' and not '//' or '/\'
 * (protocol-relative / backslash open-redirect tricks). Mirrors the frontend
 * safeInternalRedirect (routes/auth.tsx). The flow table's `start` is the ONLY
 * entry point for postLoginRedirect, so applying it there keeps both redirect
 * sites in the OIDC callback route structurally safe — critical because one of
 * them appends the freshly-minted session token in the URL fragment.
 */
export function sanitizePostLoginRedirect(raw: string | undefined): string | undefined {
  if (raw === undefined || !/^\/(?![/\\])/.test(raw)) return undefined
  return raw
}

/** A fresh, empty flow table. A plain object literal, so the singleton census sees its mutators. */
export function createOidcLoginFlows(): OidcLoginFlows {
  const pending = new Map<string, PendingFlow>()
  return {
    start(providerId, opts) {
      const state = base64url(randomBytes(32))
      const codeVerifier = base64url(randomBytes(48))
      const codeChallenge = base64url(createHash('sha256').update(codeVerifier).digest())
      const nonce = base64url(randomBytes(16))
      const now = opts.now ?? Date.now()
      const flow: PendingFlow = {
        providerId,
        redirectUri: opts.redirectUri,
        codeVerifier,
        nonce,
        expiresAt: now + TTL_MS,
        linkUserId: opts.linkUserId,
        postLoginRedirect: sanitizePostLoginRedirect(opts.postLoginRedirect),
      }
      pending.set(state, flow)
      return { ...flow, state, codeChallenge }
    },
    consume(state, now = Date.now()) {
      const flow = pending.get(state)
      if (!flow) return null
      pending.delete(state)
      if (flow.expiresAt < now) return null
      return flow
    },
    sweepExpired(now = Date.now()) {
      let removed = 0
      for (const [k, v] of pending) {
        if (v.expiresAt < now) {
          pending.delete(k)
          removed++
        }
      }
      return removed
    },
  }
}

function base64url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}
