import { ulid } from 'ulid'
import {
  cleanupInstallGeneration,
  installPlugin,
  plannedGenerationDir,
  readGenerationManifestForCachedPath,
  type InstallResult,
} from './filePluginInstallation'
import type { PluginInstallerPort } from '../../application/plugins/ports'

/** Local npm/git/file mechanics; AW's catalog owns publication and compensation. */
export function createLocalPluginInstaller(
  options: Omit<NonNullable<Parameters<typeof installPlugin>[2]>, 'generationId'> = {},
): PluginInstallerPort {
  return Object.freeze({
    async installedIdentity(pluginId: string, spec: string, cachedPath: string) {
      const manifest = await readGenerationManifestForCachedPath(cachedPath)
      return manifest?.pluginId === pluginId && manifest.requestedSpec === spec
        ? manifest.sourceIdentity
        : null
    },
    async install(pluginId: string, spec: string, { unless }: { readonly unless?: string } = {}) {
      const generationId = ulid()
      let installed: InstallResult
      try {
        installed = await installPlugin(pluginId, spec, { ...options, generationId })
      } catch (error) {
        // The periodic collection skips its round while any run is unfinished: without this, every attempt against an
        // unreachable source would leave another half-filled directory behind.
        await cleanupInstallGeneration({
          generationDir: plannedGenerationDir(pluginId, spec, generationId, options.pluginsDir),
        })
        throw error
      }
      if (unless !== undefined && installed.sourceIdentity === unless) {
        await cleanupInstallGeneration(installed)
        return Object.freeze({
          kind: 'unchanged' as const,
          resolvedVersion: installed.resolvedVersion,
        })
      }
      return Object.freeze({
        sourceKind: installed.sourceKind,
        cachedPath: installed.cachedPath,
        resolvedVersion: installed.resolvedVersion,
        sourceIdentity: installed.sourceIdentity,
        cleanup: () => cleanupInstallGeneration(installed),
      })
    },
  })
}
