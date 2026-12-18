// RFC-717 (RFC-294 W9-E, third batch) — Resource Catalog's members of a portable backup archive:
//
//   workflows/<id>.yaml   every catalog workflow (the `workflows` table; reserved definition anchors excluded), its
//                         definition decoded and migrated by the catalog's one decoder, written as canonical YAML;
//   skills/               the skills filesystem (the source of truth of skill content): contributed to a backup, checked
//                         at the restore door against the incoming `skills` rows, staged, swapped in, rolled back.
//
// System Operations drives both through its consumer-owned ports (`system-operations/application/ports/
// backupArchiveMembers.ts`); this module satisfies them structurally (it imports nothing of System Operations — RFC-562)
// and bootstrap binds them. Moved here from `platform/persistence/portableApplicationAssets.ts` (the workflow export),
// `platform/persistence/portableBackupArchive.ts` (the skills copy), `platform/persistence/sqlite/systemProviderRestore.ts`
// (the payload check) and the two providers' restore adapters (stage / swap / rollback), unchanged except that every
// copy keeps symbolic links verbatim and the payload check is skipped with `--skip-integrity-check` on both engines.
import { stringifyWorkflowYaml } from '@agent-workflow/shared'
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { archiveEntry } from '@/platform/content/locations/directories'
import { fsyncDirectory } from '@/platform/persistence/archivePublication'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { openSqliteForRead } from '@/platform/persistence/sqlite/openForRead'
import { copyTreePreservingLinks, isRealDirectory } from '@/platform/persistence/treeCopy'
import { workflowCatalogPredicate } from '../workflowCatalogPredicate'
import { decodeStoredWorkflowDefinition } from '../workflowPersistence'

/** The logical table and the SQLite table that hold the skill rows. */
const SKILLS_TABLE = 'skills'

export function createWorkflowArchiveExport() {
  return Object.freeze({
    async exportWorkflows(destination: string, db: PersistenceDb): Promise<number> {
      const { workflows } = tablesOf(db)
      const rows = await db
        .select({
          id: workflows.id,
          name: workflows.name,
          description: workflows.description,
          definition: workflows.definition,
        })
        .from(workflows)
        .where(workflowCatalogPredicate(workflows.id))
        .orderBy(workflows.id)
      for (const row of rows) {
        writeFileSync(
          join(destination, `${row.id}.yaml`),
          stringifyWorkflowYaml({
            id: row.id,
            name: row.name,
            description: row.description,
            definition: decodeStoredWorkflowDefinition(row.id, row.definition),
          }),
          'utf-8',
        )
      }
      return rows.length
    },
  })
}

function countFiles(directory: string): number {
  if (!existsSync(directory)) return 0
  let count = 0
  const stack: string[] = [directory]
  while (stack.length > 0) {
    const current = stack.pop()!
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const child = join(current, entry.name)
      if (entry.isDirectory()) stack.push(child)
      else count += 1
    }
  }
  return count
}

/** Whether a raw SQLite database file holds a skill row (a database without the table holds none). */
function rawDatabaseHasSkillRows(path: string): boolean {
  const db = openSqliteForRead(path)
  try {
    const table = db
      .query("SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name=? LIMIT 1")
      .get(SKILLS_TABLE)
    if (table === null) return false
    return db.query(`SELECT 1 AS present FROM ${SKILLS_TABLE} LIMIT 1`).get() !== null
  } finally {
    db.close()
  }
}

export function createSkillsArchiveMember() {
  return Object.freeze({
    async contribute(root: string, appHome: string): Promise<{ readonly files: number }> {
      const source = archiveEntry(join, appHome, 'skills')
      if (!existsSync(source)) return { files: 0 }
      const destination = archiveEntry(join, root, 'skills')
      copyTreePreservingLinks(source, destination)
      return { files: countFiles(destination) }
    },

    async validate(
      extracted: string,
      incoming: {
        readonly tableRows: Readonly<Record<string, number>> | null
        readonly rawDatabase: string | null
      },
      options: {
        readonly skipIntegrityCheck: boolean
        readonly refusal: 'stage refused' | 'restore refused'
      },
    ): Promise<void> {
      // `--skip-integrity-check` (CLI only) admits a salvage restore: it must not be stopped, nor read a damaged
      // database, merely to check this invariant.
      if (options.skipIntegrityCheck) return
      // Filesystem first: when the payload is present the database is never read.
      if (isRealDirectory(join(extracted, 'skills'))) return
      const hasRows =
        incoming.tableRows !== null
          ? (incoming.tableRows[SKILLS_TABLE] ?? 0) > 0
          : incoming.rawDatabase !== null && rawDatabaseHasSkillRows(incoming.rawDatabase)
      if (hasRows)
        throw new Error(
          `${options.refusal}: backup contains skill rows but no matching skills filesystem payload`,
        )
    },

    async stage(extracted: string, staged: string): Promise<{ readonly restored: boolean }> {
      const restored = isRealDirectory(join(extracted, 'skills'))
      rmSync(join(staged, 'skills'), { recursive: true, force: true })
      if (restored) copyTreePreservingLinks(join(extracted, 'skills'), join(staged, 'skills'))
      else mkdirSync(join(staged, 'skills'), { recursive: true })
      return { restored }
    },

    async swap(staged: string, previous: string, appHome: string): Promise<void> {
      const live = join(appHome, 'skills')
      const parked = join(previous, 'skills')
      mkdirSync(previous, { recursive: true })
      if (existsSync(live) && !existsSync(parked)) {
        renameSync(live, parked)
        fsyncDirectory(previous)
      } else if (!existsSync(parked)) {
        // A home without a skills tree (a fresh install) parks an empty one: rollback then removes the restored tree,
        // and a resumed step never parks the restored tree as if it were the original.
        mkdirSync(parked, { recursive: true })
        fsyncDirectory(previous)
      }
      // The live tree is either missing or a (partial) copy of the staged one: the original is parked.
      rmSync(live, { recursive: true, force: true })
      const temporary = join(appHome, `.skills.restore-${process.pid}.tmp`)
      rmSync(temporary, { recursive: true, force: true })
      copyTreePreservingLinks(join(staged, 'skills'), temporary)
      renameSync(temporary, live)
      fsyncDirectory(appHome)
    },

    async rollback(previous: string, appHome: string): Promise<void> {
      const parked = join(previous, 'skills')
      if (!existsSync(parked)) return
      rmSync(join(appHome, 'skills'), { recursive: true, force: true })
      renameSync(parked, join(appHome, 'skills'))
      fsyncDirectory(appHome)
    },
  })
}
