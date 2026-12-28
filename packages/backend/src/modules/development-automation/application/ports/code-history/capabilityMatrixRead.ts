// RFC-349 — the stored cells behind the repository capability matrix.
//
// RFC-741: only what the table holds. Nothing is computed about a cell any more,
// so the port hands over no facts to compute from.

export interface CapabilityMatrixReadRow {
  readonly repoId: string
  readonly capability: string
  readonly templateId: string | null
  readonly enabled: boolean
}

export interface CapabilityMatrixReadPort {
  loadForRepo(repoId: string): Promise<readonly CapabilityMatrixReadRow[]>
}
