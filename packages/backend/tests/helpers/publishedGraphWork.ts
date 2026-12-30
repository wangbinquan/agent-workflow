import type { GraphEmployeeContext } from '@/modules/development-automation/application/graph-development/employeeCodec'

/** The state of the context that every graph Case begins with, once its implementation is in the merge request. */
export const publishedGraphWork = (): GraphEmployeeContext => ({
  caseId: 'graph-case',
  designId: 'graph-design',
  repositoryId: 'repo',
  request: {
    body: 'Avoid duplicate bookings',
    kind: 'body',
    targetBranch: 'main',
    deliveryMode: 'merge-request',
    uploads: [],
  },
  consumedRevision: 1,
  basisId: 'basis-1',
  basisDigest: 'b'.repeat(64),
  reviewReceiptId: 'review-1',
  reviewDecision: 'approved',
  candidateRef: 'candidate-1',
  candidateTreeOid: 'f'.repeat(40),
  evidenceIds: [],
  result: 'monitoring',
})
