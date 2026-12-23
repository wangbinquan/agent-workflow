// RFC-732 (RFC-294 W4-E8) — the files of the former code-capability module inside development-automation: its two family folders
// in every layer, and the single files that live in a folder the whole module shares.
//
// The guards that used to find those files by their module directory (RFC-308, RFC-349, RFC-655) take the set from here, so one
// pattern decides what they cover. Entries the merge folded into files of development-automation itself (`composition.ts`,
// `composition/{mcp,schema}.ts`, `inbound/http/operationRefs.ts`, `public/types.ts`) are not in it.

const MODULE = 'packages/backend/src/modules/development-automation/'
const FAMILY_FOLDER =
  /^(?:application|application\/ports|domain|infrastructure)\/(?:capability-templates|code-history)\//
const FAMILY_NAMED =
  /^(?:composition|inbound\/http|infrastructure\/persistence)\/(?:capabilityTemplate|codeHistory|codeRoutes)/
const SINGLE_FILES: ReadonlySet<string> = new Set([
  'application/adapters/resource-catalog-adapter.ts',
  'composition/conversion.ts',
  'inbound/mcp/resourceKinds.ts',
  'infrastructure/migration/probes.ts',
])

/** `path` is relative to the repository root. */
export function isCapabilityFamilyFile(path: string): boolean {
  if (!path.startsWith(MODULE)) return false
  const rest = path.slice(MODULE.length)
  return FAMILY_FOLDER.test(rest) || FAMILY_NAMED.test(rest) || SINGLE_FILES.has(rest)
}
