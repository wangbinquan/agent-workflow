// RFC-639 — the stored form of a session / PAT token: its SHA-256 digest. Split out of the auth runtime so the
// credential admission adapters and the login route take it from the domain, not from an application file.
import { sha256Hex } from '@/platform/contracts/hash'

export function hashAuthToken(raw: string): string {
  return sha256Hex(raw)
}
