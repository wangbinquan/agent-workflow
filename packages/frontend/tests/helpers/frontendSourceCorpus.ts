// RFC-700 T3c: pure-Node, worker-scoped read-only source corpus for frontend AST/source guards.
// Zero React, DOM, i18n, Vitest, or cross-package imports so every `source-guards` worker
// (`environment: 'node'`, `isolate: false`) shares one frozen view of `packages/frontend/src/**`.

import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const here = path.dirname(fileURLToPath(import.meta.url))
export const FRONTEND_SRC_DIR = path.resolve(here, '../../src')

export interface FrontendParsedSource {
  /** Portable POSIX path relative to `packages/frontend/src` (e.g. `components/Dialog.tsx`). */
  readonly file: string
  /** Absolute filesystem path. */
  readonly absolutePath: string
  /** UTF-8 file contents. */
  readonly text: string
  /** Parsed TypeScript AST (`setParentNodes = true`). */
  readonly ast: ts.SourceFile
}

let cachedSrcFiles: readonly string[] | undefined
let cachedTsxFiles: readonly string[] | undefined
let cachedStylesCss: string | undefined
let cachedParsedTsFiles: readonly FrontendParsedSource[] | undefined
let cachedParsedTsxFiles: readonly FrontendParsedSource[] | undefined

const textByRel = new Map<string, string>()
const parsedByRel = new Map<string, FrontendParsedSource>()

function toPortableRel(rel: string): string {
  return rel.replaceAll('\\', '/')
}

function resolveInsideSrc(rel: string): { normalized: string; absolutePath: string } {
  const normalized = toPortableRel(rel).replace(/^\/+/, '')
  const absolutePath = path.resolve(FRONTEND_SRC_DIR, normalized)
  const backRel = path.relative(FRONTEND_SRC_DIR, absolutePath)
  if (backRel.startsWith('..') || path.isAbsolute(backRel)) {
    throw new Error(`Path escapes packages/frontend/src: ${rel}`)
  }
  return { normalized: toPortableRel(backRel), absolutePath }
}

function walkSrcFiles(directory: string, out: string[]): void {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const absolute = path.join(directory, entry.name)
    if (entry.isDirectory()) {
      walkSrcFiles(absolute, out)
    } else if (/\.(?:ts|tsx)$/.test(entry.name)) {
      out.push(toPortableRel(path.relative(FRONTEND_SRC_DIR, absolute)))
    }
  }
}

export function frontendSrcFiles(): readonly string[] {
  if (cachedSrcFiles !== undefined) return cachedSrcFiles
  const files: string[] = []
  walkSrcFiles(FRONTEND_SRC_DIR, files)
  files.sort((a, b) => a.localeCompare(b))
  cachedSrcFiles = Object.freeze(files)
  return cachedSrcFiles
}

export function frontendTsxFiles(): readonly string[] {
  if (cachedTsxFiles !== undefined) return cachedTsxFiles
  cachedTsxFiles = Object.freeze(frontendSrcFiles().filter((file) => file.endsWith('.tsx')))
  return cachedTsxFiles
}

export function readFrontendSrcFile(rel: string): string {
  const { normalized, absolutePath } = resolveInsideSrc(rel)
  const cached = textByRel.get(normalized)
  if (cached !== undefined) return cached
  const text = readFileSync(absolutePath, 'utf8')
  textByRel.set(normalized, text)
  return text
}

export function readFrontendStylesCss(): string {
  if (cachedStylesCss !== undefined) return cachedStylesCss
  cachedStylesCss = readFileSync(path.resolve(FRONTEND_SRC_DIR, 'styles.css'), 'utf8')
  return cachedStylesCss
}

export function readFrontendParsedSrcFile(rel: string): FrontendParsedSource {
  const { normalized, absolutePath } = resolveInsideSrc(rel)
  const cached = parsedByRel.get(normalized)
  if (cached !== undefined) return cached
  const text = readFrontendSrcFile(normalized)
  const ast = ts.createSourceFile(
    normalized,
    text,
    ts.ScriptTarget.Latest,
    true,
    normalized.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  )
  const entry: FrontendParsedSource = Object.freeze({
    file: normalized,
    absolutePath,
    text,
    ast,
  })
  parsedByRel.set(normalized, entry)
  return entry
}

export function frontendParsedTsFiles(): readonly FrontendParsedSource[] {
  if (cachedParsedTsFiles !== undefined) return cachedParsedTsFiles
  cachedParsedTsFiles = Object.freeze(
    frontendSrcFiles().map((rel) => readFrontendParsedSrcFile(rel)),
  )
  return cachedParsedTsFiles
}

export function frontendParsedTsxFiles(): readonly FrontendParsedSource[] {
  if (cachedParsedTsxFiles !== undefined) return cachedParsedTsxFiles
  cachedParsedTsxFiles = Object.freeze(
    frontendTsxFiles().map((rel) => readFrontendParsedSrcFile(rel)),
  )
  return cachedParsedTsxFiles
}
