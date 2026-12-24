// The content manifest of an upgrade as a document: its shape and checks, its digest and its canonical text (RFC-626 §4.7
// produces the text piece by piece). Walking the content and writing the file is `manifest.ts`.
import { z } from 'zod'
import { createSha256DigestBuilder } from '@/platform/contracts/hash'
import { canonicalSchemaJson, digestSchemaContract } from '@/platform/persistence/schema/canonical'
import type { FreezeContentManifest } from '@/platform/persistence/migration/run/types'
import { inventoryRelativePath } from './resolvers'

export type ListedFile = FreezeContentManifest['files'][number]

const byteFacts = {
  size: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
}
const listedFileSchema = z.strictObject({
  path: z.string(),
  size: byteFacts.size,
  mtimeMs: z.number(),
})
const headShape = {
  version: z.literal(1),
  roots: z.array(z.string()),
  objects: z.array(
    z.strictObject({
      id: z.string(),
      present: z.boolean(),
      size: byteFacts.size.nullable(),
      sha256: byteFacts.sha256.nullable(),
    }),
  ),
  databaseTrees: z.array(z.strictObject({ skillId: z.string(), tree: z.string(), ...byteFacts })),
  digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
}
const manifestSchema = z.strictObject({
  version: headShape.version,
  roots: headShape.roots,
  files: z.array(listedFileSchema),
  objects: headShape.objects,
  databaseTrees: headShape.databaseTrees,
  digest: headShape.digest,
})
/** Everything but the file listing, which `listedFiles` checks in place. */
const manifestHeadSchema = z.strictObject(headShape)

export function verifyContentManifest(input: FreezeContentManifest): void {
  const { digest, ...payload } = checkContentManifest(input)
  if (contentManifestDigest(payload) !== digest) throw new Error('content-manifest-digest-mismatch')
  const paths = new Set<string>()
  for (const entry of payload.files) paths.add(entry.path)
  if (
    paths.size !== payload.files.length ||
    new Set(payload.objects.map((entry) => entry.id)).size !== payload.objects.length ||
    new Set(payload.databaseTrees.map((entry) => canonicalSchemaJson([entry.skillId, entry.tree])))
      .size !== payload.databaseTrees.length
  )
    throw new Error('content-manifest-duplicate-entry')
}

/**
 * The manifest schema's verdict without its copy of the listing. Parsing rebuilds every file
 * entry, a second copy of the largest structure an upgrade holds (RFC-626 §4.7), so entries are
 * checked in place. An entry the plain check does not accept goes through the schema, so what
 * fails, and with which error, stays the schema's.
 */
export function checkContentManifest(input: FreezeContentManifest): FreezeContentManifest {
  const { files, ...head } = input
  if (!listedFiles(files)) return manifestSchema.parse(input)
  return { ...manifestHeadSchema.parse(head), files }
}

/**
 * At least as strict as `listedFileSchema`; also the shape `fileEntryText` renders exactly. Not a
 * type guard: callers hold typed listings whose runtime shape is what is in question.
 */
export function listedFiles(files: unknown): boolean {
  if (!Array.isArray(files)) return false
  // Indexed, not `every`: a hole is not an entry and must fail like the schema fails it.
  for (let index = 0; index < files.length; index += 1) {
    const entry: unknown = files[index]
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return false
    if (
      Object.keys(entry).length !== 3 ||
      !Object.hasOwn(entry, 'path') ||
      !Object.hasOwn(entry, 'size') ||
      !Object.hasOwn(entry, 'mtimeMs')
    )
      return false
    const { path, size, mtimeMs } = entry as Record<string, unknown>
    if (
      typeof path !== 'string' ||
      !Number.isSafeInteger(size) ||
      (size as number) < 0 ||
      !Number.isFinite(mtimeMs)
    )
      return false
  }
  return true
}

const volatilePath = (path: string) => path === 'logs' || path.startsWith('logs/')

/** Daemon logs are listed for content checks, but their churn does not invalidate a
 * database/skills backup. External receipts still rehash any referenced log bytes. */
export function contentManifestDigest(payload: Omit<FreezeContentManifest, 'digest'>): string {
  return manifestDigest(payload)
}

/**
 * `contentManifestDigest`, hashed as the canonical text is produced instead of over one string
 * holding it. `texts` are the entries' `fileEntryText`, when the caller already holds them.
 */
export function manifestDigest(
  payload: Omit<FreezeContentManifest, 'digest'>,
  texts?: readonly string[],
): string {
  const home = payload.roots[0] ?? ''
  const roots = payload.roots
    .map((path) => inventoryRelativePath(home, path))
    .filter((path) => !volatilePath(path))
  if (!listedFiles(payload.files))
    return digestSchemaContract({
      ...payload,
      roots,
      files: payload.files.filter((file) => !volatilePath(file.path)),
    })
  const hash = createSha256DigestBuilder()
  const out = chunkedText((chunk) => hash.update(chunk))
  writeCanonicalManifest(
    out.emit,
    { ...payload, roots },
    { files: payload.files, texts, include: (file) => !volatilePath(file.path) },
  )
  out.flush()
  return `sha256:${hash.digestHex()}`
}

/**
 * `canonicalSchemaJson` of one listed file as it sits in a manifest: an item of the top-level
 * `files` array, two levels in. Keys in canonical order: mtimeMs, path, size.
 */
export function fileEntryText(file: ListedFile): string {
  return `{\n      "mtimeMs": ${JSON.stringify(file.mtimeMs)},\n      "path": ${JSON.stringify(file.path)},\n      "size": ${JSON.stringify(file.size)}\n    }`
}

/** Member order of `canonicalSchemaJson`: localeCompare, with array-index keys enumerated first. */
function canonicalMemberOrder(keys: readonly string[]): readonly string[] {
  const sorted = [...keys].sort((a, b) => a.localeCompare(b))
  return Object.keys(Object.fromEntries(sorted.map((key) => [key, true])))
}

interface FileListing {
  readonly files: readonly ListedFile[]
  readonly texts?: readonly string[]
  readonly include?: (file: ListedFile) => boolean
}

/**
 * Emits `canonicalSchemaJson(record)` piece by piece. Its `files` member is rendered from
 * `listing`; every other member through `canonicalSchemaJson`, indented to its depth (JSON text
 * holds no raw line breaks, so re-indenting a member is a plain replacement).
 */
export function writeCanonicalManifest(
  emit: (text: string) => void,
  record: object,
  listing: FileListing,
): void {
  const members = record as Readonly<Record<string, unknown>>
  let first = true
  emit('{')
  for (const key of canonicalMemberOrder(Object.keys(members))) {
    const value = members[key]
    if (value === undefined || typeof value === 'function' || typeof value === 'symbol') continue
    emit(`${first ? '\n  ' : ',\n  '}${JSON.stringify(key)}: `)
    first = false
    if (key !== 'files') {
      emit(canonicalSchemaJson(value).slice(0, -1).replaceAll('\n', '\n  '))
      continue
    }
    let empty = true
    for (let index = 0; index < listing.files.length; index += 1) {
      const file = listing.files[index]!
      if (listing.include && !listing.include(file)) continue
      emit(empty ? '[\n    ' : ',\n    ')
      emit(listing.texts ? listing.texts[index]! : fileEntryText(file))
      empty = false
    }
    emit(empty ? '[]' : '\n  ]')
  }
  emit(first ? '}\n' : '\n}\n')
}

const TEXT_CHUNK = 1 << 20

/** Groups small pieces into ~1 MiB chunks; pieces are never split, so no surrogate pair is. */
export function chunkedText(sink: (chunk: string) => void): {
  readonly emit: (text: string) => void
  readonly flush: () => void
} {
  let parts: string[] = []
  let length = 0
  const flush = () => {
    if (!parts.length) return
    const chunk = parts.join('')
    parts = []
    length = 0
    sink(chunk)
  }
  return {
    emit(text) {
      parts.push(text)
      length += text.length
      if (length >= TEXT_CHUNK) flush()
    },
    flush,
  }
}
