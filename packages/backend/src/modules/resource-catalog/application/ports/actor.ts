// RFC-642 — the authenticated principal this context's use cases and bindings act for.
//
// It is identity-access's public `AuthenticatedAuthoritySnapshot`, taken as a type: every context may hold this
// authority-type-only edge (RFC-294). Declaring it once here keeps the context's other files, bindings included, on
// their own module; a binding reads it off the request with `requestPrincipalOf<Actor>(c)` (platform/http).
import type { AuthenticatedAuthoritySnapshot } from '@/modules/identity-access/public/participants'

export type Actor = AuthenticatedAuthoritySnapshot

/** Where the request came from: a session cookie, a personal access token or the daemon token. */
export type ActorSource = Actor['source']
