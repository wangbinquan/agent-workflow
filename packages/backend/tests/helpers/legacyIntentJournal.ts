// RFC-735 — the envelope Intent's apply journal was written in before RFC-359. No writer is left: rows of that shape
// come from old installations, and `intentApplyLegacyCodec.ts` reads them once, for the converter.
import type { IntentJournalArtifactV1 } from '@/modules/intent/domain/journalArtifacts'

export function legacyIntentJournal(artifacts: readonly IntentJournalArtifactV1[]): string {
  return JSON.stringify({ version: 1, artifacts })
}
