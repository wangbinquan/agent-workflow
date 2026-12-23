// RFC-474: knowledge-evolution's HTTP bindings live in this module's inbound layer (RFC-353 T8 / T9); the application root
// (`bootstrap/httpRoutes.ts`) mounts them through this entry. It only re-exports, so
// `composition.ts` stays the schema-only root RFC-395 reviewed.
export { mountFusionRoutes } from '../inbound/http/fusionRoutes'
export { mountSkillProvenanceRoutes } from '../inbound/http/skillProvenanceRoutes'
