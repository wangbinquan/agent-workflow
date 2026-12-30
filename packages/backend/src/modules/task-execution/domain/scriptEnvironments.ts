// What lies in `<home>/script-envs/<language>/`, told apart by name, and when each of it may go. The installer gives the
// names with the functions below and the cleanup reads them back; whatever is called anything else is not the platform's.

const DAY_MS = 24 * 60 * 60_000

const ENVIRONMENT = /^[0-9a-f]{64}$/
const INSTALLATION = /^[0-9a-f]{64}\.build-\d+-(\d+)$/
const EXPIRED = /^[0-9a-f]{64}\.expired-./

/** Where an installation is put together, until it is complete. */
export function installationDirectoryName(hash: string, pid: number, startedAt: number): string {
  return `${hash}.build-${pid}-${startedAt}`
}

/** Out of every run's reach: what carries this name only waits to be deleted. */
export function expiredDirectoryName(hash: string, id: string): string {
  return `${hash}.expired-${id}`
}

export type ScriptEnvironmentEntry =
  | { readonly kind: 'environment'; readonly hash: string }
  | { readonly kind: 'installation'; readonly startedAt: number }
  | { readonly kind: 'expired' }

/** Null for a name that neither function above gives. */
export function scriptEnvironmentEntry(name: string): ScriptEnvironmentEntry | null {
  if (ENVIRONMENT.test(name)) return { kind: 'environment', hash: name }
  const installation = INSTALLATION.exec(name)
  if (installation !== null) return { kind: 'installation', startedAt: Number(installation[1]) }
  return EXPIRED.test(name) ? { kind: 'expired' } : null
}

export interface ScriptEnvironmentLimits {
  /** Days without a run that used it. */
  readonly ttlDays: number
  /** How long one installation may take. */
  readonly installTimeoutMs: number
  readonly now: number
}

export function environmentExpired(lastUsedAt: number, limits: ScriptEnvironmentLimits): boolean {
  return limits.now - lastUsedAt > limits.ttlDays * DAY_MS
}

/** For an environment without a readable record: nobody can say when it was used, only when it last changed. */
export function brokenEnvironmentExpired(
  lastChangedAt: number,
  limits: ScriptEnvironmentLimits,
): boolean {
  return limits.now - lastChangedAt > DAY_MS
}

export function installationAbandoned(startedAt: number, limits: ScriptEnvironmentLimits): boolean {
  return limits.now - startedAt > limits.installTimeoutMs + DAY_MS
}
