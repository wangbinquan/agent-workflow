import {
  executableReachability,
  laterLoads,
  startReachability,
  EPOCH2_COMMAND_ENTRIES,
  EPOCH2_RUNTIME_ENTRIES,
} from '../helpers/epochMigrationReachability'
// RFC-395 AD-7/BF-D2: conversion stays offline; boot recovery uses only durable pointer/journal mechanics.
import { describe, expect, test } from 'bun:test'
import { resolve } from 'node:path'
import ts from 'typescript'
import { packageSrcUnits, sourceUnit, type SourceUnit } from './census'
import { BACKEND_PREFIX } from './rfc294Gates'

// Converter and recovery reachability walk the whole backend import graph: up to 4.5 s on Ubuntu CI
// (run 40298205725) and 3.9 s on the macOS nightly; allow 20 s per test.
const TEST_TIMEOUT_MS = 20_000

// RFC-749: `selectedPointer` only reads the file that names the database in use.
const runtimeRecovery = new Set(
  ['fileJournal', 'pointerReplacement', 'sourceRetention', 'bootAdmission', 'selectedPointer'].map(
    (name) => BACKEND_PREFIX + `modules/system-operations/infrastructure/epochSwitch/${name}.ts`,
  ),
)

// PGX-B: restore and provider moves borrow the migration connection policy.
// Only that named import is shared with runtime; scratch/target provisioning stays offline.
const runtimeConnection =
  BACKEND_PREFIX + 'platform/persistence/migration/freeze/postgresqlDatabases.ts'
const runtimeMechanisms = new Set([...runtimeRecovery, runtimeConnection])

/**
 * RFC-739: the files of the switch that live next to files the daemon needs, by their exact names. A rule by folder or by
 * the beginning of a name would also take in what the daemon loads for good (`autoUpgradeChild.ts`, `epochBootAdmission.ts`).
 */
const SWITCH_FILES = [
  'bootstrap/epochSwitchProgram.ts',
  'cli/databaseMigrationDispatch.ts',
  'cli/epochMigration.ts',
  'modules/system-operations/application/ports/epochSwitch.ts',
  'modules/system-operations/composition/epochMigration.ts',
  'modules/system-operations/composition/hostedEpochSwitch.ts',
  'modules/system-operations/composition/localEpochSwitch.ts',
  'modules/system-operations/infrastructure/crewstation/epochSwitchControl.ts',
  'modules/system-operations/infrastructure/crewstation/epochSwitchInstallation.ts',
  'modules/system-operations/infrastructure/crewstation/epochSwitchTargets.ts',
  'modules/system-operations/infrastructure/local/epochSwitchEmptyTables.ts',
  'modules/system-operations/infrastructure/local/epochSwitchInstallation.ts',
  'modules/system-operations/infrastructure/local/epochSwitchQuiesce.ts',
  'modules/system-operations/infrastructure/local/restoreArtifactClassification.ts',
] as const
const switchFiles = new Set<string>(SWITCH_FILES.map((file) => BACKEND_PREFIX + file))

/** RFC-739: where the command line and the deployments load the switch, each in the command that needs it. */
const SWITCH_LOADS = [
  'bootstrap/deployment.ts -> bootstrap/epochSwitchProgram.ts',
  'bootstrap/migrate.ts -> bootstrap/epochSwitchProgram.ts',
  'main.ts -> bootstrap/epochSwitchProgram.ts',
  'main.ts -> cli/databaseMigrationDispatch.ts',
]

function isV3(path: string): boolean {
  return (
    /\/platform\/persistence\/migration\/(run|target|freeze)\//.test(path) ||
    /\/platform\/content\/inventory\//.test(path) ||
    /\/modules\/system-operations\/(application|infrastructure)\/epochSwitch\//.test(path) ||
    switchFiles.has(path)
  )
}
function violations(
  units: readonly SourceUnit[],
  entries: readonly string[] = EPOCH2_RUNTIME_ENTRIES,
): string[] {
  const { corpus, reachable } = executableReachability(units, entries)
  const out = corpus.edges
    .filter(
      (edge) =>
        isV3(edge.from.path) &&
        edge.from.path.includes('/platform/') &&
        edge.target.startsWith(BACKEND_PREFIX + 'modules/'),
    )
    .map((edge) => `platform-to-module: ${edge.from.path} -> ${edge.target}`)
  for (const unit of corpus.backend)
    if (isV3(unit.path) && !runtimeMechanisms.has(unit.path) && reachable.has(unit.path))
      out.push(`runtime-reaches-v3: ${unit.path}`)
  for (const edge of corpus.edges.filter(
    (edge) =>
      edge.target === runtimeConnection && edge.kind === 'value' && reachable.has(edge.from.path),
  )) {
    const imports = edge.from.source.statements.filter(
      (node) =>
        ts.isImportDeclaration(node) &&
        ts.isStringLiteral(node.moduleSpecifier) &&
        node.moduleSpecifier.text === edge.specifier,
    )
    const connectionOnly =
      edge.syntax === 'static-import' &&
      imports.length > 0 &&
      imports.every((node) => {
        if (!ts.isImportDeclaration(node) || !node.importClause || node.importClause.name)
          return false
        const bindings = node.importClause.namedBindings
        return (
          bindings &&
          ts.isNamedImports(bindings) &&
          bindings.elements.every(
            (binding) =>
              binding.isTypeOnly ||
              (binding.propertyName ?? binding.name).text === 'migrationPostgresqlRuntime',
          )
        )
      })
    if (!connectionOnly)
      out.push(`runtime-v3-connection-import: ${edge.from.path} -> ${edge.target}`)
  }
  return out.sort()
}
/** RFC-739: `start` begins in the command line too, so a command entry must not carry the switch along from its start. */
function commandViolations(
  units: readonly SourceUnit[],
  entries: readonly string[] = EPOCH2_COMMAND_ENTRIES,
): string[] {
  return [...startReachability(units, entries).reachable]
    .filter((path) => isV3(path) && !runtimeMechanisms.has(path))
    .map((path) => `command-starts-with-v3: ${path}`)
    .sort()
}
const destinations = [
  'platform/persistence/migration/run/types.ts',
  'platform/persistence/migration/target/install.ts',
  'platform/persistence/migration/freeze/sourceAccess.ts',
  'platform/content/inventory/manifest.ts',
  'modules/system-operations/application/epochSwitch/runner.ts',
  'modules/system-operations/infrastructure/epochSwitch/metaStore.ts',
  ...SWITCH_FILES,
] as const
describe('RFC-395 V3 migration entry boundary', () => {
  test(
    'daemon and maintenance reach reviewed recovery and connection mechanics, never the V3 runner',
    () => {
      const units = packageSrcUnits(resolve(import.meta.dir, '../../../..'), 'backend')
      expect(units.length).toBeGreaterThan(1000)
      expect(units.filter((unit) => isV3(unit.path)).length).toBeGreaterThanOrEqual(6)
      // A file that moves takes its name in the list along; one that stays behind would watch nothing.
      const present = new Set(units.map((unit) => unit.path))
      expect([...switchFiles].filter((file) => !present.has(file))).toEqual([])
      expect(violations(units)).toEqual([])
      const reachable = executableReachability(units, EPOCH2_RUNTIME_ENTRIES).reachable
      expect([...runtimeMechanisms].filter((path) => reachable.has(path)).sort()).toEqual(
        [...runtimeMechanisms].sort(),
      )
    },
    TEST_TIMEOUT_MS,
  )
  test(
    'the command line and the deployments load the switch only inside the commands that need it',
    () => {
      const units = packageSrcUnits(resolve(import.meta.dir, '../../../..'), 'backend')
      expect(commandViolations(units)).toEqual([])
      // Exact: a new place that loads the switch is a decision, and a place that is gone leaves the list.
      const { corpus, reachable } = startReachability(units, EPOCH2_COMMAND_ENTRIES)
      expect(laterLoads(corpus, isV3)).toEqual(SWITCH_LOADS)
      expect(reachable.has(BACKEND_PREFIX + 'bootstrap/crewstation.ts')).toBe(true)
    },
    TEST_TIMEOUT_MS,
  )
  test(
    'a command entry that loads the switch at its start is reported, an import made later is listed',
    () => {
      for (const destination of destinations) {
        const target = BACKEND_PREFIX + destination
        const corpusOf = (main: string, child: string) => [
          sourceUnit(BACKEND_PREFIX + 'main.ts', main),
          sourceUnit(BACKEND_PREFIX + 'bootstrap/child.ts', child),
          sourceUnit(target, 'export const value=1'),
        ]
        const main = [BACKEND_PREFIX + 'main.ts']
        for (const units of [
          corpusOf(`import '@/${destination}'`, ''),
          corpusOf(`export * from '@/${destination}'`, ''),
          corpusOf(`const value=require('./${destination}')`, ''),
          corpusOf("import './bootstrap/child'", `export * from '@/${destination}'`),
        ])
          expect(commandViolations(units, main)).toEqual([`command-starts-with-v3: ${target}`])
        const later = corpusOf(
          "import './bootstrap/child'",
          `export const load=()=>import('@/${destination}')`,
        )
        expect(commandViolations(later, main)).toEqual([])
        expect(laterLoads(startReachability(later, main).corpus, isV3)).toEqual([
          `bootstrap/child.ts -> ${destination}`,
        ])
      }
    },
    TEST_TIMEOUT_MS,
  )
  test(
    'recovery mechanics cannot hide a transitive converter or a copied recovery file',
    () => {
      for (const target of [
        BACKEND_PREFIX + 'modules/system-operations/application/epochSwitch/runner.ts',
        BACKEND_PREFIX + 'modules/system-operations/infrastructure/epochSwitch/copiedJournal.ts',
      ]) {
        for (const recovery of runtimeMechanisms)
          expect(
            violations(
              [
                sourceUnit(
                  BACKEND_PREFIX + 'main.ts',
                  `import '@/${recovery.slice(BACKEND_PREFIX.length)}'`,
                ),
                sourceUnit(recovery, `import '@/${target.slice(BACKEND_PREFIX.length)}'`),
                sourceUnit(target, 'export const value = 1'),
              ],
              [BACKEND_PREFIX + 'main.ts'],
            ),
          ).toContain(`runtime-reaches-v3: ${target}`)
      }
    },
    TEST_TIMEOUT_MS,
  )
  test(
    'runtime connection imports cannot expose scratch or target provisioning',
    () => {
      const entry = BACKEND_PREFIX + 'main.ts'
      const check = (text: string) =>
        violations(
          [sourceUnit(entry, text), sourceUnit(runtimeConnection, 'export const value = 1')],
          [entry],
        )
      expect(
        check(
          `import { migrationPostgresqlRuntime as runtime } from '@/${runtimeConnection.slice(BACKEND_PREFIX.length)}'`,
        ),
      ).toEqual([])
      for (const shape of [
        'import { openPostgresqlScratch } from',
        'import { migrationPostgresqlRuntime, preparePostgresqlScratch } from',
        'import * as scratch from',
        'export * from',
      ])
        expect(check(`${shape} '@/${runtimeConnection.slice(BACKEND_PREFIX.length)}'`)).toContain(
          `runtime-v3-connection-import: ${entry} -> ${runtimeConnection}`,
        )
      for (const call of ['import', 'require'])
        expect(
          check(`const scratch = ${call}('@/${runtimeConnection.slice(BACKEND_PREFIX.length)}')`),
        ).toContain(`runtime-v3-connection-import: ${entry} -> ${runtimeConnection}`)
    },
    TEST_TIMEOUT_MS,
  )
  test(
    'negative direct imports, re-exports, dynamic imports and require reach every V3 surface',
    () => {
      for (const destination of destinations)
        for (const text of [
          `import '@/${destination}'`,
          `export * from '@/${destination}'`,
          `const value=import('@/${destination}')`,
          `const value=require('./${destination}')`,
        ])
          expect(
            violations(
              [
                sourceUnit(BACKEND_PREFIX + 'main.ts', text),
                sourceUnit(BACKEND_PREFIX + destination, 'export const value=1'),
              ],
              [BACKEND_PREFIX + 'main.ts'],
            ),
          ).toContain(`runtime-reaches-v3: ${BACKEND_PREFIX + destination}`)
    },
    TEST_TIMEOUT_MS,
  )
  test(
    'negative transitive CLI and bootstrap paths cannot load switch code',
    () => {
      for (const destination of destinations) {
        const units = [
          sourceUnit(BACKEND_PREFIX + 'main.ts', "import './cli/database'"),
          sourceUnit(BACKEND_PREFIX + 'cli/database.ts', "export * from '../bootstrap/runtime'"),
          sourceUnit(
            BACKEND_PREFIX + 'bootstrap/runtime.ts',
            `const lazy=import('@/${destination}')`,
          ),
          sourceUnit(BACKEND_PREFIX + destination, 'export const value=1'),
        ]
        expect(violations(units, [BACKEND_PREFIX + 'main.ts'])).toContain(
          `runtime-reaches-v3: ${BACKEND_PREFIX + destination}`,
        )
      }
    },
    TEST_TIMEOUT_MS,
  )
  test(
    'negative platform-to-module edges include type-only and relative imports in all mechanisms',
    () => {
      const target = BACKEND_PREFIX + 'modules/system-operations/domain/epochSwitch/model.ts'
      for (const destination of destinations.filter((path) => path.startsWith('platform/'))) {
        const relative = destination.startsWith('platform/content/') ? '../../../' : '../../../../'
        for (const text of [
          "import type { Fact } from '@/modules/system-operations/domain/epochSwitch/model'",
          "export * from '@/modules/system-operations/domain/epochSwitch/model'",
          "const p=import('@/modules/system-operations/domain/epochSwitch/model')",
          `const p=require('${relative}modules/system-operations/domain/epochSwitch/model')`,
        ])
          expect(
            violations(
              [
                sourceUnit(BACKEND_PREFIX + 'main.ts', ''),
                sourceUnit(BACKEND_PREFIX + destination, text),
                sourceUnit(target, 'export type Fact=string'),
              ],
              [BACKEND_PREFIX + 'main.ts'],
            ),
          ).toContain(`platform-to-module: ${BACKEND_PREFIX + destination} -> ${target}`)
      }
    },
    TEST_TIMEOUT_MS,
  )
})

// RFC-624: the identical four-assertion positive CLI/runtime smoke remains in
// rfc395-v2-dormancy.test.ts. This file retains its distinct V3 negative rules.

// AF-D18: deployment profiles execute before daemonStart and must be traversed.
test(
  'both deployment profile roots reject transitive migration imports',
  () => {
    for (const root of ['bootstrap/standalone.ts', 'bootstrap/crewstation.ts']) {
      expect(EPOCH2_RUNTIME_ENTRIES).toContain(BACKEND_PREFIX + root)
      const target = BACKEND_PREFIX + 'modules/system-operations/application/epochSwitch/runner.ts'
      const units = EPOCH2_RUNTIME_ENTRIES.map((entry) =>
        sourceUnit(entry, entry === BACKEND_PREFIX + root ? "export * from './profileChild'" : ''),
      )
      units.push(
        sourceUnit(
          BACKEND_PREFIX + 'bootstrap/profileChild.ts',
          "const module = import('@/modules/system-operations/application/epochSwitch/runner.ts')",
        ),
        sourceUnit(target, 'export const value = 1'),
      )
      expect(violations(units)).toContain(`runtime-reaches-v3: ${target}`)
    }
  },
  TEST_TIMEOUT_MS,
)
