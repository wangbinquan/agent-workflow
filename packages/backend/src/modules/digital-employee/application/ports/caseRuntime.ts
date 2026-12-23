// RFC-375 — case runtime contracts stay inside the Digital Employee context.

export interface EmployeeCaseRef {
  readonly id: string
  readonly revision: number
}

export interface EmployeeCaseProjectionDocument {
  readonly caseRef: EmployeeCaseRef
  readonly state: 'active' | 'waiting' | 'blocked' | 'terminal'
  readonly currentWorkItemRef: string | null
  readonly projectionJson: string
  readonly projectionRevision: number
}
