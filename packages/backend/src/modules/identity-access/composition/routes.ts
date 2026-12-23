// RFC-639: the HTTP bindings of identity-access live in `inbound/http`; the assembly root takes their mount functions,
// the OIDC connectivity probe that only the provider administration route uses and (RFC-698) the factory of the OIDC
// login flow table that the daemon start builds once, from here (RFC-439's shape, as
// system-operations' `composition/routes.ts`). Nothing but re-exports: the module root stays free of the routes, the route
// registry and the OIDC adapters' module-level caches.
export { createOidcLoginFlows } from '../infrastructure/oidc/flow'
export { createOidcProviderProbe } from '../infrastructure/oidc/providerProbe'
export { mountAuthRoutes } from '../inbound/http/authRoutes'
export { mountOidcAuthRoutes } from '../inbound/http/oidcAuthRoutes'
export { mountOidcRoutes } from '../inbound/http/oidcProviderRoutes'
export { mountUserRoutes } from '../inbound/http/userRoutes'
export { mountWhoamiRoute } from '../inbound/http/whoamiRoute'
