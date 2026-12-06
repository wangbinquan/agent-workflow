// RFC-638（RFC-294 S14 第一步）—— 旧版托管 URL 值（`aw-legacy-url-hex-v1:`）的解码规则，原样取自
// `services/repoCredentials.ts`（RFC-204 / RFC-626）。只有启动时的封存闸门可以解码它；普通读者见到它一律当作不可用。

import { DomainError } from '@/platform/errors/domainErrors'
import { TextDecoder } from 'node:util'

export const LEGACY_URL_ESCROW_PREFIX = 'aw-legacy-url-hex-v1:'
const utf8Fatal = new TextDecoder('utf-8', { fatal: true })

export function isLegacyUrlEscrow(value: string): boolean {
  return value.startsWith(LEGACY_URL_ESCROW_PREFIX)
}

export function decodeLegacyUrlEscrow(value: string): string {
  const hex = value.slice(LEGACY_URL_ESCROW_PREFIX.length)
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) {
    throw new DomainError(
      'cached-repo-legacy-url-escrow-invalid',
      'cached repo legacy URL escrow is malformed; refusing to continue',
      'internal',
    )
  }
  try {
    const plain = utf8Fatal.decode(Buffer.from(hex, 'hex'))
    if (plain.length === 0) throw new Error('empty escrow')
    return plain
  } catch {
    throw new DomainError(
      'cached-repo-legacy-url-escrow-invalid',
      'cached repo legacy URL escrow is malformed; refusing to continue',
      'internal',
    )
  }
}
