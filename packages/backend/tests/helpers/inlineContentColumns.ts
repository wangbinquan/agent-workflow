// The two columns of a document that is stored in its own row, spelled the way the content store spells an inline
// document (`contentRowColumns` over an inline reference with digest and length recorded).
import { contentRowColumns } from '@/platform/content/infrastructure/contentStore'
import { sha256Hex } from '@/platform/contracts/hash'

export function inlineContentColumns(bytes: Uint8Array, mediaType: string | null = null) {
  return contentRowColumns({
    version: 1,
    kind: 'inline',
    location: { codec: 'inline', value: null },
    bytes,
    contentId: null,
    contentVersion: 1,
    sha256: sha256Hex(bytes),
    size: bytes.byteLength,
    mediaType,
  })
}
