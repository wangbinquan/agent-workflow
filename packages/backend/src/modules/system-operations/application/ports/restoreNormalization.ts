// RFC-370 v3 V5, generalised by RFC-715 — owner restore normalization. A restore (the hosted restore Job and every
// standalone restore, SQLite and PostgreSQL) lets each owner normalize only its own rows: no non-terminal task resumes
// automatically and no intent recorded by the backed-up instance is replayed as if this instance had issued it.
// System Operations never writes another context's tables; bootstrap wires the participants.
// RFC-562: a required port of System Operations — owners take it through `composition/required-ports` in their
// designated adapter (it used to be handed out from `public/participants`).
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'

export interface RestoreNormalizationParticipant {
  /** Owner context name: diagnostics, and (RFC-718) the hosted restore receipt records it as run; the hosted verify
   * Job requires every name its assembly binds. */
  readonly name: string
  /** Idempotent: a resumed restore runs every participant again, each in its own transaction. */
  normalize(
    tx: PersistenceDb,
    input: { readonly restoreOperationId: string; readonly now: number },
  ): Promise<Readonly<Record<string, number>>>
}
