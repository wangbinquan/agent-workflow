// RFC-170 — the digest of a skill's file tree on disk (the digest itself is `domain/skills/skillTreeDigest.ts`), and what
// such a tree may consist of.

import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { ValidationError } from '@/platform/errors/domainErrors'
import { digestSortedTree } from '../../domain/skills/skillTreeDigest'

/**
 * Deterministic sha256 of a files/ tree: sorted relpath + bytes. Binary-safe
 * (hashes raw Buffer). Missing dir hashes to the empty digest. Symlinks are
 * skipped (not isFile()), so a tree with a file replaced by an escaping symlink
 * hashes DIFFERENTLY (the file's bytes vanish) — an integrity re-hash catches it.
 */
export function hashDir(dir: string): string {
  if (!existsSync(dir)) return digestSortedTree([], () => new Uint8Array())
  const rels: string[] = []
  collectFiles(dir, '', rels)
  rels.sort()
  return digestSortedTree(rels, (rel) => readFileSync(join(dir, rel)))
}

/**
 * Authority-grade hash: reject every entry that a historical `hashDir` would
 * skip but a recursive runtime copy could preserve. Keep `hashDir` unchanged so
 * old recorded hashes remain compatible; callers minting or accepting authority
 * use this stricter wrapper.
 */
export function hashRegularFileTree(dir: string): string {
  assertRegularFileTree(dir)
  return hashDir(dir)
}

export function assertRegularFileTree(root: string): void {
  const walk = (path: string): void => {
    const stat = lstatSync(path)
    if (stat.isSymbolicLink()) {
      throw new ValidationError(
        'skill-identity-tree-invalid',
        `skill tree contains a symbolic link: ${path}`,
      )
    }
    if (stat.isDirectory()) {
      for (const name of readdirSync(path)) walk(join(path, name))
      return
    }
    if (!stat.isFile()) {
      throw new ValidationError(
        'skill-identity-tree-invalid',
        `skill tree contains a non-regular entry: ${path}`,
      )
    }
  }
  walk(root)
}

export function collectFiles(absRoot: string, relRoot: string, out: string[]): void {
  const entries = readdirSync(join(absRoot, relRoot), { withFileTypes: true })
  for (const entry of entries) {
    const childRel = relRoot ? `${relRoot}/${entry.name}` : entry.name
    if (entry.isDirectory()) collectFiles(absRoot, childRel, out)
    else if (entry.isFile()) out.push(childRel)
    // symlinks intentionally skipped (parity with the file listing, `fileSkillTree.ts`)
  }
}
