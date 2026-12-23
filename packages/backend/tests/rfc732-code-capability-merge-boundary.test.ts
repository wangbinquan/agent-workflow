// RFC-732 (RFC-294 W4-E8) — keeps the former code-capability module merged into development-automation.
//
// ① Every module directory is a target context of RFC-294, `modules/code-capability/` has no source file and no production import
//    resolves into it (syntax tree, so a comment or a retired-path list does not count; relative specifiers and re-exports do).
// ② A persistence owner is a label written into the schema contract, not a directory. Every owner outside `platform/` is a module,
//    except the two labels that module left behind; both belong to development-automation.
// ③ The two labels are closed: exactly the fourteen tables they had at the merge. A new table takes the owner of its module.
// ④ The definition the re-rooted guards share (`architecture/capabilityFamilies.ts`) covers the two families in every layer.
import { resolve } from 'node:path'
import { describe, expect, test } from 'bun:test'
import { persistenceSchema } from '@/bootstrap/persistenceSchema'
import { importEdges, packageSrcUnits, sourceUnit, targetModule } from './architecture/census'
import { CAPABILITY_SINGLE_FILES, isCapabilityFamilyFile } from './architecture/capabilityFamilies'
import { TARGET_PUBLIC_CONTEXTS } from './architecture/rfc294Target'
import { tableOwnerContext } from './architecture/tableOwnership'

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..')
const MODULES = 'packages/backend/src/modules/'
const MERGED = 'code-capability'
const LABELS: Readonly<Record<string, readonly string[]>> = {
  'code-capability': ['capability_templates', 'repo_capability_config'],
  'code-capability/history': [
    'code_history_archives',
    'code_history_id_index',
    'code_history_metric_prefixes',
    'code_history_metric_totals',
    'code_history_query_attempts',
    'code_history_query_builds',
    'code_history_query_deliveries',
    'code_history_query_records',
    'code_history_query_rounds',
    'code_history_query_stages',
    'code_history_query_states',
    'code_history_query_work_items',
  ],
}
const units = packageSrcUnits(REPO_ROOT, 'backend')

type Unit = (typeof units)[number]
/** Modules that have source files (an empty directory a checkout left behind does not count). */
const modulesOf = (paths: readonly string[]): string[] =>
  [
    ...new Set(
      paths
        .filter((path) => path.startsWith(MODULES))
        .map((path) => path.slice(MODULES.length).split('/')[0]!),
    ),
  ].sort()
const importsOfMerged = (sources: readonly Unit[]): string[] =>
  sources.flatMap((unit) =>
    importEdges(unit)
      .filter((edge) => targetModule(edge)?.context === MERGED)
      .map((edge) => `${unit.path} -> ${edge.specifier}`),
  )
const modules = modulesOf(units.map((unit) => unit.path))
/** Owners that are neither a module nor a platform path. */
const labelOwners = (owners: readonly string[]): string[] =>
  owners.filter((owner) => !owner.startsWith('platform/') && !modules.includes(owner))

describe('RFC-732 — code-capability stays merged into development-automation', () => {
  test('every module is a target context, and no production import resolves into the merged one', () => {
    expect(units.length).toBeGreaterThanOrEqual(3000)
    expect(modules).toEqual([...TARGET_PUBLIC_CONTEXTS].sort())
    expect(modules).toHaveLength(18)
    expect(modules).not.toContain(MERGED)
    expect(importsOfMerged(units)).toEqual([])
    // Positive control: the files the module brought along are found where the re-rooted guards look for them.
    expect(units.filter((unit) => isCapabilityFamilyFile(unit.path)).length).toBeGreaterThanOrEqual(
      50,
    )
  })

  test('negative control: a file put back is a module again; alias, relative, type and re-export specifiers count, a comment does not', () => {
    expect(
      modulesOf([
        ...units.map((unit) => unit.path),
        `${MODULES}${MERGED}/domain/stageGraph.ts`,
      ]).filter((module) => !modules.includes(module)),
    ).toEqual([MERGED])
    const probe = (text: string, path = `${MODULES}development-automation/domain/probe.ts`) =>
      importsOfMerged([sourceUnit(path, text)])
    expect(probe("import { a } from '@/modules/code-capability/domain/stageGraph'\n")).toHaveLength(
      1,
    )
    expect(probe("import type { A } from '../../code-capability/public/types'\n")).toHaveLength(1)
    expect(probe("export * from '@/modules/code-capability/composition'\n")).toHaveLength(1)
    expect(
      probe("// from '@/modules/code-capability/domain/stageGraph'\nexport const a = 1\n"),
    ).toEqual([])
  })

  test('the shared definition covers both families in every layer, and every file it names exists', () => {
    const paths = new Set(units.map((unit) => unit.path))
    expect(CAPABILITY_SINGLE_FILES.filter((path) => !paths.has(path))).toEqual([])
    const at = (rest: string) => `${MODULES}development-automation/${rest}`
    const covered = [
      'domain/capability-templates/stageGraph.ts',
      'application/ports/code-history/codeRoundReads.ts',
      // Folders and names neither family has today: a new file there belongs all the same.
      'composition/code-history/exportQueries.ts',
      'inbound/http/code-history/exportRoutes.ts',
      'engine/capability-templates/runner.ts',
      'infrastructure/crewstation/codeHistoryMirror.ts',
      'infrastructure/persistence/capabilityTemplateSchema.ts',
      'infrastructure/migration/historyProbes.ts',
      // The single files: dropping one from the definition fails here.
      'application/adapters/resource-catalog-adapter.ts',
      'composition/conversion.ts',
      'inbound/mcp/resourceKinds.ts',
    ].map(at)
    expect(covered.filter((path) => !isCapabilityFamilyFile(path))).toEqual([])
    const foreign = [
      ...['composition.ts', 'composition/schema.ts', 'public/types.ts'].map(at),
      at('application/adapters/integration-adapter.ts'),
      `${MODULES}integration/application/code-history/reader.ts`,
    ]
    expect(foreign.filter(isCapabilityFamilyFile)).toEqual([])
  })

  test('the only persistence owners that are not modules are the two labels, and both belong to development-automation', () => {
    const owners = persistenceSchema.contributions.map((contribution) => contribution.owner)
    expect(labelOwners(owners)).toEqual(Object.keys(LABELS))
    for (const label of Object.keys(LABELS))
      expect([label, tableOwnerContext(label)]).toEqual([label, 'development-automation'])
    expect(labelOwners(['development-automation', 'platform/content', 'no-such-module'])).toEqual([
      'no-such-module',
    ])
  })

  test('the two labels are closed: a new table takes the owner development-automation', () => {
    for (const [label, tables] of Object.entries(LABELS)) {
      const contribution = persistenceSchema.contributions.find((entry) => entry.owner === label)
      const ids = contribution?.tables.map((table): string => table.id).sort()
      expect([label, ids]).toEqual([label, [...tables]])
    }
  })
})
