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
  ConfigSchema,
  resolveMemoryInjectionBudget,
  type Config,
} from '@agent-workflow/shared'
import { ValidationError } from '@/platform/errors/domainErrors'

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
  // A setting that exists and that nobody has set reads as null; only a key that does not exist is an error.
  if (value === undefined && !Object.hasOwn(ConfigPatchSchema.shape, key)) {
    throw new Error(`unknown config key: ${key}`)
  }
  return { output: formatValue(value) + '\n' }
}

/**
 * What a key stands at. The memory budget has five numbers in use, also where the configuration holds none of them or only
 * the four that it had before there were repository groups: those five are what a reader gets.
 */
function valueInUse(key: string, cfg: Config): unknown {
  if (key === 'memoryInjectionBudget')
    return resolveMemoryInjectionBudget(cfg.memoryInjectionBudget)
  return Object.hasOwn(cfg, key) ? (cfg as Record<string, unknown>)[key] : undefined
}

export async function configSetCommand(
  args: string[],
  storage: ConfigCommandWriter,
): Promise<{ output: string }> {
  const { key, parsedValue } = parseConfigurationWrite(args)
  try {
    return formatConfigurationWrite(key, await storage.applyPatch({ [key]: parsedValue }))
  } catch (error) {
    throw withWhatIsWrong(error)
  }
}

/** The page shows which field is wrong beside the field; on the command line it has to be in the sentence. */
function withWhatIsWrong(error: unknown): unknown {
  if (!(error instanceof ValidationError)) return error
  const { issues } = (error.details ?? {}) as {
    readonly issues?: readonly { readonly path: readonly PropertyKey[]; readonly message: string }[]
  }
  if (issues === undefined || issues.length === 0) return error
  const wrong = issues.map(({ path, message }) => `${path.map(String).join('.')}: ${message}`)
  return new Error(`${error.message}: ${wrong.join('; ')}`, { cause: error })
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
  if (!Object.hasOwn(ConfigPatchSchema.shape, key))
    throw new Error(
      Object.hasOwn(ConfigSchema.shape, key)
        ? `config key ${key} is kept by the program and cannot be set`
        : `unknown config key: ${key}`,
    )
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
  return JSON.stringify(v ?? null)
}
