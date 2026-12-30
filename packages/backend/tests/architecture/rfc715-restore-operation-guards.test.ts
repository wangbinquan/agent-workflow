// RFC-715 (RFC-294 W9-E, first batch) — source guards of the restore operation (design §3 "守卫"):
//   1. a restore enters only through System Operations' use cases (no other module imports the restore mechanism);
//   2. platform no longer writes business tables on a restore (the owners' normalization participants do), so the
//      RFC-317 exception of `systemProviderRestore.ts` narrows to the read-only skills check;
//   3. the dead `postOpenRecovery` seam is gone;
//   4. the boot has ONE restore step, before the installation is classified and the database prepared (research M8,
//      M12), and the PostgreSQL post-open apply is gone; what is classified is read after that step (RFC-749 also reads the
//      installation once before it, to refuse one this release does not take: `rfc749-installation-judgement.test.ts`);
//   5. a restore writes the pointer with role `installed` (older binaries refuse `restored` without an epoch-switch
//      journal: `classification.ts` `v3-pointer-operation-missing`) and installs a NEW PostgreSQL generation id;
//   6. the legacy pending-marker directories are only read by the journal's one-time adoption.
// Negative fixtures: each predicate is also run on a hand-written violating source text.
import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const SRC = join(import.meta.dir, '../../src')

function walk(directory: string, out: string[] = []): string[] {
  for (const name of readdirSync(directory)) {
    const path = join(directory, name)
    if (statSync(path).isDirectory()) walk(path, out)
    else if (path.endsWith('.ts')) out.push(path)
  }
  return out
}

const files = walk(SRC).map((path) => ({
  file: relative(SRC, path).split('\\').join('/'),
  text: readFileSync(path, 'utf8'),
}))
const source = (file: string) => {
  const found = files.find((candidate) => candidate.file === file)
  if (found === undefined) throw new Error(`missing source ${file}`)
  return found.text
}

const RESTORE_MECHANISM =
  /from '[^']*(sqliteRestoreGeneration|postgresqlRestoreGeneration|fileRestoreOperationJournal|application\/restoreOperations)'/

export function restoreImportersOutsideSystemOperations(
  sources: readonly { readonly file: string; readonly text: string }[],
): string[] {
  return sources
    .filter(
      (entry) =>
        !entry.file.startsWith('modules/system-operations/') && RESTORE_MECHANISM.test(entry.text),
    )
    .map((entry) => entry.file)
}

export function writesBusinessTables(text: string): boolean {
  return /UPDATE\s+tasks\b|tablesOf\(|recoveryEvents|insertOne\(/.test(text)
}

export function bootRestoreStepFirst(text: string): boolean {
  const restore = text.indexOf('await effects.applyDueRestore()')
  const classified = text.indexOf('classifyEpochInstallation(facts)')
  return (
    restore > -1 &&
    restore < classified &&
    text.slice(restore, classified).includes('facts = await effects.readFacts(') &&
    text.split('effects.applyDueRestore(').length === 2 &&
    !text.includes('applyPendingRestore')
  )
}

describe('RFC-715 restore operation guards', () => {
  test('the scanned corpus is the whole backend source tree (an empty scan would be a false green)', () => {
    expect(files.length).toBeGreaterThanOrEqual(3000)
  })

  test('a restore enters only through System Operations', () => {
    expect(restoreImportersOutsideSystemOperations(files)).toEqual([])
    expect(
      restoreImportersOutsideSystemOperations([
        {
          file: 'bootstrap/x.ts',
          text: "import { createSqliteRestoreGeneration } from '@/modules/system-operations/infrastructure/local/sqliteRestoreGeneration'",
        },
      ]),
    ).toEqual(['bootstrap/x.ts'])
  })

  test('platform writes no business table on a restore; the old use case is gone from platform', () => {
    const platform = source('platform/persistence/sqlite/systemProviderRestore.ts')
    expect(writesBusinessTables(platform)).toBeFalse()
    expect(platform).not.toContain('export async function restoreBackup(')
    expect(platform).not.toContain('RestorePostSwapError')
    expect(
      writesBusinessTables('db.query(`UPDATE tasks SET auto_recovery_suspended = 1`)'),
    ).toBeTrue()
  })

  test('the dead post-open recovery seam is gone', () => {
    expect(
      files.filter((entry) => entry.text.includes('postOpenRecovery')).map((e) => e.file),
    ).toEqual([])
  })

  test('the boot has one restore step, before classification and preparation; no post-open apply', () => {
    expect(
      bootRestoreStepFirst(source('modules/system-operations/application/epochBootAdmission.ts')),
    ).toBeTrue()
    const [read, step, classify] = [
      'facts = await effects.readFacts(x)',
      'await effects.applyDueRestore()',
      'classifyEpochInstallation(facts)',
    ]
    expect(bootRestoreStepFirst([read, step, read, classify].join('\n'))).toBeTrue()
    for (const wrong of [
      [read, step, classify],
      [read, classify, step, read],
      [step, step, read, classify],
    ])
      expect(bootRestoreStepFirst(wrong.join('\n')), wrong.join(' > ')).toBeFalse()
    const adapters = source('bootstrap/daemonSessionAdapters.ts')
    expect(adapters).not.toContain('applyPendingRestore')
    expect(adapters).not.toContain('applyDue')
    // Sorted: the corpus walk follows the file system's directory order (macOS and Linux differ; CI caught it).
    expect(
      files
        .filter((entry) => /applyDueLocalRestoreOperation\(/.test(entry.text))
        .map((e) => e.file)
        .sort(),
    ).toEqual([
      'modules/system-operations/composition.ts',
      'modules/system-operations/composition/daemonDatabaseInstallation.ts',
    ])
  })

  test('restores write role `installed` and a NEW PostgreSQL generation, never the live one', () => {
    for (const file of [
      'modules/system-operations/infrastructure/local/sqliteRestoreGeneration.ts',
      'modules/system-operations/infrastructure/postgresqlRestoreGeneration.ts',
    ]) {
      const text = source(file)
      expect(text).toContain("role: 'installed'")
      expect(text).not.toMatch(/role: 'restored'/)
    }
    const postgresql = source(
      'modules/system-operations/infrastructure/postgresqlRestoreGeneration.ts',
    )
    expect(postgresql).not.toContain('targetGenerationId')
    expect(postgresql).toContain('prepareGeneration({ generationId: p.generationId')
  })

  test('the legacy pending directories are read only by the journal adoption', () => {
    expect(
      files
        .filter((entry) => /'\.restore-pending(-postgresql)?'/.test(entry.text))
        .map((entry) => entry.file),
    ).toEqual(['modules/system-operations/infrastructure/local/fileRestoreOperationJournal.ts'])
  })

  // Implementation gate (mutation M32 survived): dropping the epoch-switch read left every test green. The predicates
  // are unit-tested (rfc715-physical-operation-exclusion); this anchors that the view applies them to both journals.
  // RFC-749: of the open switches only those count that are in the way of another database (rfc749-installation-judgement).
  test('the physical-operation view reads provider moves and epoch switches through their open predicates', () => {
    const view = source(
      'modules/system-operations/infrastructure/local/filePhysicalOperationsView.ts',
    )
    expect(view).toContain('if (providerMoveOpen(manifest.payload))')
    expect(view).toContain(
      'for (const journal of await createFileEpochSwitchJournal({ root }).list())',
    )
    expect(view).toContain('if (switchInTheWay(journal.payload, pointer))')
  })
})
