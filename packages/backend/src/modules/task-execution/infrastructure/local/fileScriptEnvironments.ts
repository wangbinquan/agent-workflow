import { existsSync, readdirSync, renameSync, statSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { SCRIPT_LANGUAGES, type ScriptLanguage } from '@agent-workflow/shared'
import type {
  ScriptEnvironmentDirectory,
  ScriptEnvironmentFiles,
} from '../../application/ports/scriptEnvironments'
import {
  readScriptDepsManifest,
  scriptDepsManifestPath,
  scriptEnvsRoot,
} from './scriptDepsManifest'

/** The environments that `ensureScriptDepsEnv` keeps below this application home. */
export function createFileScriptEnvironments(appHome: string): ScriptEnvironmentFiles {
  function directory(language: ScriptLanguage, name: string): ScriptEnvironmentDirectory {
    const path = join(scriptEnvsRoot(appHome), language, name)
    // Everything but the deletion is synchronous: between a rename and the rename back a starting script does not find
    // its environment, and nothing else may run in that moment.
    return {
      language,
      name,
      path,
      async record() {
        return readScriptDepsManifest(path)
      },
      async lastChangedAt() {
        const found = statSync(path, { throwIfNoEntry: false })
        if (found === undefined) return null
        const manifest = statSync(scriptDepsManifestPath(path), { throwIfNoEntry: false })
        return Math.max(found.mtimeMs, manifest?.mtimeMs ?? 0)
      },
      async rename(to) {
        const target = join(scriptEnvsRoot(appHome), language, to)
        try {
          renameSync(path, target)
        } catch (error) {
          if (!existsSync(path) || existsSync(target)) return null
          throw error
        }
        return directory(language, to)
      },
      async remove() {
        await rm(path, { recursive: true, force: true })
      },
    }
  }

  return {
    async list() {
      return SCRIPT_LANGUAGES.flatMap((language) => {
        const root = join(scriptEnvsRoot(appHome), language)
        if (!existsSync(root)) return []
        return readdirSync(root, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => directory(language, entry.name))
      })
    },
  }
}
