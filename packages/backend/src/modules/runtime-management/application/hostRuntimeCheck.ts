// RFC-111 D10 — is the configured default runtime there? RFC-739: asked here; the standalone profile lists it among the checks of
// its host.
import type { Config } from '@agent-workflow/shared'
import type { Logger } from '@/platform/logging/logger'
import type { RuntimeKind } from '../domain/runtimeProfile'

/** The default binary of a runtime as configured, asked for its version. */
export interface DefaultRuntimeProbe {
  probe(
    protocol: RuntimeKind,
    config: Config,
  ): Promise<{
    readonly binary: string
    readonly version: string | null
    readonly compatible: boolean
    readonly incompatibleReason?: string
  }>
  minVersion(protocol: RuntimeKind): string | null
}

/**
 * claude-code is optional — it is probed SOFT (warn only, NEVER refuse to start) when it is the configured default. RFC-226 makes
 * OpenCode optional too, but deliberately does not probe it here at all: its version/build admission belongs to explicit runtime
 * validation and use. So this check has no refusal to answer.
 */
export function createDefaultRuntimeHostCheck(runtime: DefaultRuntimeProbe) {
  return async (input: { readonly log: Logger; readonly config: Config }): Promise<null> => {
    if (input.config.defaultRuntime !== 'claude-code') return null
    const probe = await runtime.probe('claude-code', input.config)
    if (probe.compatible)
      input.log.info('claude-code probe ok', { version: probe.version, binary: probe.binary })
    else
      input.log.warn('claude-code default runtime unavailable (nodes selecting it will fail)', {
        binary: probe.binary,
        found: probe.version,
        requiredMinimum: runtime.minVersion('claude-code'),
        reason: probe.incompatibleReason ?? 'not found',
      })
    return null
  }
}
