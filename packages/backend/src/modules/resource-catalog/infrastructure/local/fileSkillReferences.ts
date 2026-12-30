import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { resolve, join } from 'node:path'
import type { ContentRef } from '@/platform/content/contentRef'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import {
  createSkillContentLocationQuery,
  readTreeRows,
  fileNodesOf,
  treeExists,
} from '../skills/databaseSkillTrees'
import type { SkillContentReference } from '../../application/skills/contentReader'
import type { FileNode } from '@agent-workflow/shared'
import { realpathInside } from '@/platform/workspace/local/safePath'
import { ValidationError } from '@/platform/errors/domainErrors'
import { hasSkillEntry } from './fileSkillTree'

/**
 * File reads retain the original local semantics; a full-tree listing is not a file lookup. A file answers to its own
 * spelling only, on a disk that folds case too. SKILL.md is asked for by this process, whatever case the disk has it in.
 */
export async function readFileSkillReferenceFile(
  appHome: string,
  db: PersistenceDb,
  ref: ContentRef | null,
  path: string,
): Promise<Uint8Array | null> {
  if (!ref) return null
  if (ref.kind === 'local-file') {
    const root = fileSkillReferencePath(appHome, ref)
    const absolute = join(root, path)
    if (!existsSync(absolute) || (path !== 'SKILL.md' && !hasSkillEntry(root, path))) return null
    const actual = realpathInside(root, absolute)
    if (statSync(actual).isDirectory())
      throw new ValidationError('skill-file-is-dir', `'${path}' is a directory`)
    return new Uint8Array(readFileSync(actual))
  }
  return (
    (await readFileSkillReference(appHome, db, ref))?.files.find((file) => file.path === path)
      ?.bytes ?? null
  )
}

export async function fileSkillTreeReference(
  db: PersistenceDb,
  skillId: string,
  version?: number,
): Promise<ContentRef | null> {
  return createSkillContentLocationQuery(db).locate(
    skillId,
    version === undefined ? { kind: 'live' } : { kind: 'version', version },
  )
}
export function fileSkillReferencePath(appHome: string, ref: ContentRef): string {
  if (
    ref.kind !== 'local-file' ||
    ref.location.codec !== 'skill-path' ||
    typeof ref.location.value !== 'string'
  )
    throw new Error('skill-tree-reference-invalid')
  return resolve(appHome, ref.location.value)
}
function databaseTree(ref: ContentRef): { skillId: string; tree: string } {
  if (ref.kind !== 'database-bytes' || ref.location.codec !== 'skill-tree')
    throw new Error('skill-tree-reference-invalid')
  const location = ref.location.value as { skillId?: unknown; tree?: unknown }
  if (typeof location?.skillId !== 'string' || typeof location.tree !== 'string')
    throw new Error('skill-tree-reference-invalid')
  return { skillId: location.skillId, tree: location.tree }
}
export async function fileSkillReferenceExists(
  appHome: string,
  db: PersistenceDb,
  ref: ContentRef | null,
): Promise<boolean> {
  if (!ref) return false
  if (ref.kind === 'local-file') return existsSync(fileSkillReferencePath(appHome, ref))
  const { skillId, tree } = databaseTree(ref)
  return treeExists(db, skillId, tree)
}
export async function currentFileSkillReference(
  appHome: string,
  db: PersistenceDb,
  reference: SkillContentReference,
): Promise<ContentRef | null> {
  if (reference.contentVersion > 0) {
    const snapshot = await fileSkillTreeReference(db, reference.id, reference.contentVersion)
    if (await fileSkillReferenceExists(appHome, db, snapshot)) return snapshot
  }
  // Epoch-1 serves live between the version row commit and snapshot publication.
  return fileSkillTreeReference(db, reference.id)
}
export async function readFileSkillReference(
  appHome: string,
  db: PersistenceDb,
  ref: ContentRef | null,
): Promise<{ files: { path: string; bytes: Uint8Array }[]; nodes: FileNode[] } | null> {
  if (!(await fileSkillReferenceExists(appHome, db, ref)) || !ref) return null
  if (ref.kind === 'database-bytes') {
    const { skillId, tree } = databaseTree(ref)
    const rows = await readTreeRows(db, skillId, tree)
    return {
      files: rows
        .map(({ path, bytes }) => ({ path, bytes }))
        .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
      nodes: fileNodesOf(rows),
    }
  }
  const root = fileSkillReferencePath(appHome, ref)
  const files: { path: string; bytes: Uint8Array }[] = [],
    nodes: FileNode[] = []
  const walk = (directory: string) => {
    for (const entry of readdirSync(join(root, directory), { withFileTypes: true })) {
      const path = directory ? `${directory}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        const before = nodes.length
        walk(path)
        // As in rows, a folder is there as long as a file lies below it. Deleting used to leave empty ones behind.
        if (nodes.length > before) nodes.splice(before, 0, { path, type: 'dir' })
      } else if (entry.isFile()) {
        const stat = statSync(join(root, path))
        nodes.push({ path, type: 'file', size: stat.size, modifiedAt: Math.floor(stat.mtimeMs) })
        files.push({ path, bytes: new Uint8Array(readFileSync(join(root, path))) })
      }
    }
  }
  walk('')
  return { files: files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)), nodes }
}
