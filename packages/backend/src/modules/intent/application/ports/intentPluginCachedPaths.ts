// RFC-666 (RFC-294 S17 batch 10) — the plugin cached path intent's apply journal roll-forward checks: a committed plugin
// install whose plugin row still exists must still have its published generation. Resource Catalog owns `plugins` and
// implements this port (`createPluginCachedPathReads`); bootstrap builds it on the lifecycle's handle. What a missing
// generation means for the journal (retry the roll-forward) stays here.
export interface IntentPluginCachedPaths {
  /** The plugin's cached path, or null when the plugin row no longer exists. */
  cachedPath(pluginId: string): Promise<string | null>
}
