import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseGenerationPointerV2 } from '@/platform/persistence/generationPointerDocument'
import { parseDatabaseGenerationText } from '@/platform/persistence/generationValidation'
import type { InstallationFacts } from '../../domain/epochSwitch/classification'

/** The file that names the database in use, in this format or the one before; null without it. */
export function readSelectedPointer(appHome: string): InstallationFacts['pointer'] {
  const path = join(appHome, 'database-generation.json')
  if (!existsSync(path)) return null
  const text = readFileSync(path, 'utf8')
  return (JSON.parse(text) as { payload?: { version?: number } }).payload?.version === 2
    ? parseGenerationPointerV2(text)
    : parseDatabaseGenerationText(text, path)
}
