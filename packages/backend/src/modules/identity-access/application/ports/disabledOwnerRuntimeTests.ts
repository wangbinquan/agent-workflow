// RFC-666 (RFC-294 S17 batch 10) — disabling an account ends its active MCP runtime tests in the same transaction (the
// durable intent the runtime test coordinator acts on after commit). Resource Catalog owns `mcp_runtime_test_sessions`
// and implements this port (`composeDisabledOwnerRuntimeTests`); identity-access owns the port (a consumer-owned SPI) and
// its account write runner calls it on its own transaction, at the transition's place in the replayed order. Bootstrap
// hands the owner over; when an account counts as newly disabled stays here.
import type { PersistenceTx } from '@/platform/persistence/persistenceDb'

export interface DisabledOwnerRuntimeTests {
  /** Ends the user's active MCP runtime tests (status `ending`, reason `access-revoked`) on the given transaction. */
  end(
    transaction: PersistenceTx,
    input: { readonly userId: string; readonly now: number },
  ): Promise<void>
}
