// The generation pointer of an installation that has the current epoch from the beginning: no switch made it.
import type { GenerationPointerV2Payload } from '@/platform/persistence/generationPointerDocument'

export const INSTALLED_POINTER: GenerationPointerV2Payload = {
  version: 2,
  schemaEpoch: 2,
  generationId: 'dbg_of_this_epoch',
  provider: 'sqlite',
  role: 'installed',
  database: { kind: 'sqlite-file', relativePath: 'db.sqlite' },
  contractDigest: `sha256:${'a'.repeat(64)}`,
  planDigest: `sha256:${'b'.repeat(64)}`,
  operationId: null,
  manifestDigest: null,
  activatedAt: 1,
  previous: null,
}
