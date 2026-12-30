// `agent-workflow config get [key]` / `agent-workflow config set <key> <value>`
//
// Value parsing: tries JSON.parse first; on failure treats as string.
//   set maxConcurrentNodes 8                 -> 8 (number)
//   set theme dark                            -> "dark" (string)
//   set worktreeAutoGc '{"enabled":true}'    -> object
//
// Top-level keys only; for nested fields, set the whole nested object as JSON.
//
// RFC-474: the storage is injected — `main.ts` hands over the installation's configuration file composed by bootstrap
// (`composeConfigCommandPersistence()`); a selected deployment's storage goes through the same path. Reads and writes are
// awaited either way, and run with the storage itself as `this`.

import {
  ConfigPatchSchema,
  resolveMemoryInjectionBudget,
  type Config,
} from '@agent-workflow/shared'

/** The read half of the configuration storage (system-operations' `ApplicationConfigurationPersistencePort` satisfies it). */
export interface ConfigCommandReader {
  load(): Config | Promise<Config>
}

/** The write half: storage validates the patch and preserves unrelated settings. */
export interface ConfigCommandWriter {
  applyPatch(patch: unknown): Config | Promise<Config>
}

export async function configGetCommand(
  args: string[],
  storage: ConfigCommandReader,
): Promise<{ output: string }> {
  return formatConfigurationRead(args, await storage.load())
}

function formatConfigurationRead(args: string[], cfg: Config): { output: string } {
  if (args.length === 0) {
    return { output: JSON.stringify(cfg, null, 2) + '\n' }
  }
  const key = args[0]
  if (key === undefined) {
    return { output: JSON.stringify(cfg, null, 2) + '\n' }
  }
  const value = valueInUse(key, cfg)
  if (value === undefined) {
    throw new Error(`unknown config key: ${key}`)
  }
  return { output: formatValue(value) + '\n' }
}

/**
 * What a key stands at. The memory budget has numbers in use although a configuration that never set it does not hold
 * them, so those are what a reader gets.
 */
function valueInUse(key: string, cfg: Config): unknown {
  if (Object.hasOwn(cfg, key)) return (cfg as Record<string, unknown>)[key]
  return key === 'memoryInjectionBudget' ? resolveMemoryInjectionBudget() : undefined
}

export async function configSetCommand(
  args: string[],
  storage: ConfigCommandWriter,
): Promise<{ output: string }> {
  const { key, parsedValue } = parseConfigurationWrite(args)
  const updated = await storage.applyPatch({ [key]: parsedValue })
  return formatConfigurationWrite(key, updated)
}

function parseConfigurationWrite(args: string[]): { key: string; parsedValue: unknown } {
  if (args.length < 2) {
    throw new Error('usage: agent-workflow config set <key> <value>')
  }
  const key = args[0]
  const rawValue = args[1]
  if (key === undefined || rawValue === undefined) {
    throw new Error('usage: agent-workflow config set <key> <value>')
  }
  // The storage leaves out what it does not know, so without this a mistyped key would look saved.
  if (!Object.hasOwn(ConfigPatchSchema.shape, key)) throw new Error(`unknown config key: ${key}`)
  const parsedValue = parseValue(rawValue)
  return { key, parsedValue }
}

function formatConfigurationWrite(key: string, updated: Config): { output: string } {
  return { output: `${key} = ${formatValue(valueInUse(key, updated))}\n` }
}

/** Try JSON.parse(raw); on failure return raw unchanged as string. */
function parseValue(raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch {
    return raw
  }
}

function formatValue(v: unknown): string {
  if (typeof v === 'string') return v
  return JSON.stringify(v)
}
