import type { MigrationProgressCallback } from '@/platform/persistence/migration/run/progress'
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  statSync,
  writeFileSync,
  writeSync,
  type Dirent,
  type Stats,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { canonicalSchemaJson } from '@/platform/persistence/schema/canonical'
import type {
  ContentRootSpec,
  FreezeContentManifest,
  FrozenSourceHandle,
} from '@/platform/persistence/migration/run/types'
import type { InventoryObjectReader } from './objects'
import { statInventoryObject } from './objects'
import {
  checkContentManifest,
  chunkedText,
  fileEntryText,
  listedFiles,
  manifestDigest,
  writeCanonicalManifest,
  type ListedFile,
} from './manifestDocument'
import { inventoryManifestPath, inventoryHomePath } from './resolvers'
import { frozenSourceDetails } from '@/platform/persistence/migration/freeze/sourceAccess'
import { readInventorySource } from './databaseTrees'
import { contentByteFacts } from './treeDigest'

/** Writes `canonicalSchemaJson(manifest)` to `destination` without holding it as one string. */
export function writeContentManifest(destination: string, manifest: FreezeContentManifest): void {
  writeManifestText(destination, manifest)
}

function writeManifestText(
  destination: string,
  manifest: FreezeContentManifest,
  texts?: readonly string[],
): void {
  if (!listedFiles(manifest.files)) {
    writeFileSync(destination, canonicalSchemaJson(manifest))
    return
  }
  const descriptor = openSync(destination, 'w')
  try {
    const out = chunkedText((chunk) => {
      const bytes = Buffer.from(chunk, 'utf8')
      for (let offset = 0; offset < bytes.byteLength; )
        offset += writeSync(descriptor, bytes, offset, bytes.byteLength - offset)
    })
    writeCanonicalManifest(out.emit, manifest, { files: manifest.files, texts })
    out.flush()
  } finally {
    closeSync(descriptor)
  }
}

/** The filesystem calls of the content walk; tests count them through this seam. */
export interface InventoryFileSystem {
  readonly readDirectory: (path: string) => Dirent[]
  readonly stat: (path: string) => Stats
  readonly exists: (path: string) => boolean
}
const nodeFileSystem: InventoryFileSystem = {
  readDirectory: (path) => readdirSync(path, { withFileTypes: true }),
  stat: (path) => statSync(path),
  exists: (path) => existsSync(path),
}

export async function captureContentManifest(input: {
  readonly progress?: MigrationProgressCallback
  readonly root: ContentRootSpec
  readonly source: FrozenSourceHandle
  readonly objects?: Pick<InventoryObjectReader, 'stat'>
  readonly destination: string
  readonly fileSystem?: InventoryFileSystem
}): Promise<FreezeContentManifest> {
  input.progress?.({ phase: 'content-capture', detail: 'start', boundary: true })
  const fileSystem = input.fileSystem ?? nodeFileSystem
  const root = resolve(input.root.root)
  const index = await readInventorySource(input.source, input.root, dirname(input.destination))
  const directories = new Set<string>([root])
  let live = false
  try {
    live = frozenSourceDetails(input.source).mode === 'live'
  } catch {
    /* Synthetic handles use frozen semantics. */
  }
  const files = new Map<string, ListedFile>()
  const excluded = (relative: string) =>
    input.root.kind === 'backup' &&
    !input.root.runsSupplied &&
    /^(runs|logs|evidence)(\/|$)/.test(relative)
  // RFC-626 §4.4: typed directory reads tell files from directories, so a directory is listed
  // without a stat and a file is stat'ed once. What the walk used to skip because existsSync
  // could not see it, it still skips: a failed stat, or a failed listing of a path that is not
  // visible, ends the visit; a listing that fails on a visible directory fails as before.
  const walk = (path: string) => {
    if (directories.has(path) && path !== root) return
    let entries: Dirent[]
    try {
      entries = fileSystem.readDirectory(path)
    } catch (error) {
      if (!fileSystem.exists(path)) return
      directories.add(path)
      throw error
    }
    directories.add(path)
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) visit(join(path, entry.name), entry)
  }
  const visit = (path: string, entry?: Dirent) => {
    try {
      const relative = inventoryManifestPath(input.root, path)
      if (excluded(relative)) return
      if (entry?.isDirectory()) {
        walk(path)
        return
      }
      // Content locations mostly name what the walk already listed; one stat per file.
      if (
        !entry &&
        ((directories.has(path) && path !== root) ||
          (files.has(relative) && inventoryHomePath(input.root, relative) === path))
      )
        return
      let info: Stats
      try {
        info = fileSystem.stat(path)
      } catch {
        return
      }
      if (info.isDirectory()) walk(path)
      else if (info.isFile()) {
        files.set(relative, { path: relative, size: info.size, mtimeMs: Math.trunc(info.mtimeMs) })
        input.progress?.({
          phase: 'content-capture',
          detail: 'inventory',
          completed: files.size,
          unit: 'files',
        })
      }
    } catch (error) {
      if (!live || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  for (const name of ['skills', 'runs', 'logs', 'evidence', 'config.json'])
    visit(inventoryHomePath(input.root, name))
  for (const location of index.locations.values())
    if (location.kind === 'file' || location.kind === 'directory-tree') visit(location.path)
  const objects: FreezeContentManifest['objects'][number][] = []
  if (input.root.objects !== 'none') {
    if (!input.objects && index.objects.size) throw new Error('content-object-reader-required')
    for (const id of [...index.objects].sort()) {
      const object = await statInventoryObject(input.objects!, id)
      objects.push({
        id,
        present: object !== null,
        size: object?.size ?? null,
        sha256: object?.sha256 ?? null,
      })
    }
  }
  // RFC-626 §4.7: one entry array for the rest of the capture; the map only deduplicated paths.
  const listed = [...files.values()].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  )
  files.clear()
  const payload = {
    version: 1 as const,
    roots: [
      root,
      ...[...directories]
        .filter((path) => path !== root)
        .map((path) => join(root, inventoryManifestPath(input.root, path)))
        .sort(),
    ],
    files: listed,
    objects,
    databaseTrees: [...index.trees.values()]
      .map((tree) => ({ skillId: tree.skillId, tree: tree.tree, ...contentByteFacts(tree.bytes) }))
      .sort((a, b) =>
        Buffer.compare(
          Buffer.from(canonicalSchemaJson([a.skillId, a.tree])),
          Buffer.from(canonicalSchemaJson([b.skillId, b.tree])),
        ),
      ),
  }
  // RFC-626 §4.4: one canonical text per entry, shared by the digest and the written file.
  const texts = listed.map(fileEntryText)
  const manifest = { ...payload, digest: manifestDigest(payload, texts) }
  // The digest was just computed from these texts, and paths, object ids and trees come from
  // keyed collections, so only the shape is checked; nothing is serialized again.
  checkContentManifest(manifest)
  await input.source.reader.assertUnchanged(input.source.preflight)
  mkdirSync(dirname(input.destination), { recursive: true })
  writeManifestText(input.destination, manifest, texts)
  input.progress?.({
    phase: 'content-capture',
    detail: 'complete',
    completed: listed.length,
    unit: 'files',
    boundary: true,
  })
  return manifest
}
