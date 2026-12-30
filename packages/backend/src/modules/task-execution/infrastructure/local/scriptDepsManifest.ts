// The record beside a prepared dependency environment: what was installed, and when a run last used it. The installer
// writes it, every run that uses the environment renews it, and the cleanup decides by it.
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ScriptLanguage } from '@agent-workflow/shared'
import { ulid } from 'ulid'

export interface ScriptDepsManifest {
  readonly language: ScriptLanguage
  readonly interpreterPath: string
  readonly interpreterVersion: string
  readonly specs: readonly string[]
  readonly createdAt: number
  readonly lastUsedAt: number
  /** Resolved artifacts, for audit (design-gate P1). */
  readonly resolved?: readonly string[]
}

export function scriptEnvsRoot(appHome: string): string {
  return join(appHome, 'script-envs')
}

export function scriptDepsManifestPath(rootDir: string): string {
  return join(rootDir, 'manifest.json')
}

/** Null without the file, and for one that does not say what is installed and when it was used. */
export function readScriptDepsManifest(rootDir: string): ScriptDepsManifest | null {
  try {
    const text = readFileSync(scriptDepsManifestPath(rootDir), 'utf8')
    const manifest = JSON.parse(text) as ScriptDepsManifest
    return Array.isArray(manifest.specs) && Number.isFinite(manifest.lastUsedAt) ? manifest : null
  } catch {
    return null
  }
}

/** Replaced as a whole: a crash in the middle leaves the previous record, not half of the new one. */
export function writeScriptDepsManifest(rootDir: string, manifest: ScriptDepsManifest): void {
  const path = scriptDepsManifestPath(rootDir)
  const written = `${path}.${ulid()}.tmp`
  try {
    writeFileSync(written, JSON.stringify(manifest, null, 2), 'utf8')
    renameSync(written, path)
  } catch (error) {
    rmSync(written, { force: true })
    throw error
  }
}
