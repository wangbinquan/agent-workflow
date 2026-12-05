// RFC-639: the HTTP bindings of identity-access live in `inbound/http`; the assembly root takes their mount functions,
// and the OIDC connectivity probe that only the provider administration route uses, from here (RFC-439's shape, as
// system-operations' `composition/routes.ts`). Nothing but re-exports: the module root stays free of the routes, the route
// registry and the OIDC adapters' module-level caches.
export { createOidcProviderProbe } from '../infrastructure/oidc/providerProbe'
export { mountAuthRoutes } from '../inbound/http/authRoutes'
export { mountOidcAuthRoutes } from '../inbound/http/oidcAuthRoutes'
export { mountOidcRoutes } from '../inbound/http/oidcProviderRoutes'
export { mountUserRoutes } from '../inbound/http/userRoutes'
