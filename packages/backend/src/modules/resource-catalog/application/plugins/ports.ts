import type { PluginInstallation, PluginPatch } from '../ports/pluginMutation'
import type { Plugin, PluginSourceKind } from '@agent-workflow/shared'
import type { PluginOperationContext } from '../../public/participants'
import type { PluginCatalogResource } from '../../public/types'

export interface PluginAgentReference {
  readonly id: string
  readonly name: string
  readonly ownerUserId: string | null
  readonly visibility: 'public' | 'private'
}

export interface PluginCreateRecord {
  readonly id: string
  readonly name: string
  readonly spec: string
  readonly options: Readonly<Record<string, unknown>>
  readonly description: string
  readonly enabled: boolean
  readonly sourceKind: PluginSourceKind
  readonly cachedPath: string
  readonly resolvedVersion: string | null
  readonly ownerUserId: string
  readonly visibility: 'private'
  readonly aclRevision: 0
  readonly now: number
}

export interface PluginRepository {
  list(): Promise<Plugin[]>
  get(id: string): Promise<Plugin | null>
  assertNameAvailable(input: {
    readonly purpose: 'create' | 'rename'
    readonly ownerUserId: string | null
    readonly name: string
    readonly excludeId?: string
  }): Promise<void>
  create(record: PluginCreateRecord): Promise<Plugin>
  /**
   * RFC-401 A2：stale、选项校验、no-op 与整行 CAS 发布都在唯一的 plugin 写入参与者里（同一事务）。`installation` 是事务前
   * 完成的新安装（规格改变、升级或重新安装），`null` 沿用当前安装。
   */
  publish(input: {
    readonly id: string
    readonly expectedConfigHash: string
    readonly patch: PluginPatch
    readonly installation: PluginInstallation | null
    readonly nextUpdatedAt: (current: Plugin) => number
    readonly nextInstalledAt: (current: Plugin) => number
  }): Promise<Plugin>
  rename(input: {
    readonly id: string
    readonly newName: string
    readonly expectedConfigHash: string
    readonly updatedAt: number
  }): Promise<Plugin>
  findAgentReferences(id: string): Promise<readonly PluginAgentReference[]>
  delete(input: {
    readonly id: string
    readonly expectedConfigHash: string
  }): Promise<readonly PluginAgentReference[]>
}

export interface PluginProjection {
  configHashOf(plugin: Plugin): string
  resourceOf(plugin: Plugin): PluginCatalogResource
}

export interface PluginAccessPort {
  filterVisible(
    authority: PluginOperationContext,
    rows: readonly Plugin[],
  ): Promise<readonly Plugin[]>
  canView(authority: PluginOperationContext, row: Plugin): Promise<boolean>
  requireResourceEdit(authority: PluginOperationContext, row: Plugin): Promise<void>
  requireResourceGovern(authority: PluginOperationContext, row: Plugin): Promise<void>
  discloseAgentReferences(
    authority: PluginOperationContext,
    references: readonly PluginAgentReference[],
  ): Promise<{
    readonly visible: ReadonlyArray<{ readonly id: string; readonly name: string }>
    readonly hiddenCount: number
  }>
}

export interface PluginOperationCoordinatorPort {
  runExclusive<T>(resourceId: string, task: () => Promise<T>): Promise<T>
  runDeduplicatedOperation<T>(
    resourceId: string,
    operationConfigHash: string,
    operation: () => Promise<T>,
  ): Promise<T>
}

export interface PluginInstallArtifact {
  readonly sourceKind: PluginSourceKind
  readonly cachedPath: string
  readonly resolvedVersion: string | null
  /** Which copy the source gave, whatever its version says; null only for an external file source. */
  readonly sourceIdentity: string | null
  cleanup(): Promise<void>
}

/** The source gave what is installed already, so the new copy was not kept. */
export interface PluginInstallUnchanged {
  readonly kind: 'unchanged'
  readonly resolvedVersion: string | null
}

export interface PluginInstallerPort {
  /** The identity of what is installed at this place; null when it cannot be told. */
  installedIdentity(pluginId: string, spec: string, cachedPath: string): Promise<string | null>
  /**
   * Installs what the source gives now. With `unless`, an installation of that identity is not kept: the answer is
   * `unchanged` and nothing stays behind. A failed installation leaves nothing behind either.
   */
  install(
    pluginId: string,
    spec: string,
    options?: { readonly unless?: string },
  ): Promise<PluginInstallArtifact | PluginInstallUnchanged>
}

export interface PluginMutationClock {
  nextUpdatedAt(plugin: Plugin): number
  nextInstalledAt(plugin: Plugin): number
}
