// RFC-652 — the session's skill boot availability (RFC-170 §invariant④). Bootstrap constructs one per daemon session
// and attaches it to the session's own database (RFC-548 per-database state, like RFC-633's fact sinks); Resource
// Catalog's readers and writers take it from the handle they work on. A handle nobody attached one to stays ungated.
export { attachSkillBootAvailability } from '../infrastructure/skills/skillBootAvailability'
export { createSkillBootAvailability } from '../domain/skills/skillBootAvailability'
