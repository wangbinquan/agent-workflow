// RFC-732 (RFC-294 W4-E8) — the files of the former code-capability module inside development-automation: its two family folders
// at any depth, files that carry a family's name in a folder the whole module shares, the migration folder (it holds the archive's
// probes only), and the few single files with a neutral name.
//
// The guards that used to find those files by their module directory (RFC-308, RFC-349, RFC-655) take the set from here, so one
// pattern decides what they cover. Entries the merge folded into files of development-automation itself (`composition.ts`,
// `composition/{mcp,schema}.ts`, `inbound/http/operationRefs.ts`, `public/types.ts`) are not in it.
// `rfc732-code-capability-merge-boundary` pins what belongs and what does not. What nobody can recognise by its path is a new file
// with a neutral name in a shared folder: list it in SINGLE_FILES.

const MODULE = 'packages/backend/src/modules/development-automation/'
const FAMILY_FOLDER = /(?:^|\/)(?:capability-templates|code-history)\/|^infrastructure\/migration\//
const FAMILY_NAMED = /(?:^|\/)(?:capabilityTemplate|codeHistory|codeRoutes)[^/]*\.ts$/
const SINGLE_FILES: ReadonlySet<string> = new Set([
  'application/adapters/resource-catalog-adapter.ts',
  'composition/conversion.ts',
  'inbound/mcp/resourceKinds.ts',
])

/** The single files, relative to the repository root. */
export const CAPABILITY_SINGLE_FILES: readonly string[] = [...SINGLE_FILES].map(
  (rest) => MODULE + rest,
)

/** `path` is relative to the repository root. */
export function isCapabilityFamilyFile(path: string): boolean {
  if (!path.startsWith(MODULE)) return false
  const rest = path.slice(MODULE.length)
  return FAMILY_FOLDER.test(rest) || FAMILY_NAMED.test(rest) || SINGLE_FILES.has(rest)
}
