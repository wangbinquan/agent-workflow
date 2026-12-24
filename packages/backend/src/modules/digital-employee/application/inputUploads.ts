// RFC-737: a file handed in for a case is stored first and registered second. What the row names therefore exists; a file
// whose registration failed is an unreferenced content object, found again by its digest.
import type { EmployeeInputArtifactPort } from '../composition/required-ports'
import type { DigitalEmployeeModule } from './ports/digitalEmployeeModule'
import type { EmployeeInputUploadPersistence } from './ports/inputUploadStore'

export function createInputUploadOperations(input: {
  readonly uploads: Pick<EmployeeInputUploadPersistence, 'create' | 'delete'>
  readonly artifacts: Pick<EmployeeInputArtifactPort, 'putFile'>
  readonly now: () => number
}): DigitalEmployeeModule['inputUploads'] {
  return {
    async create(request) {
      const artifact = await input.artifacts.putFile(request.absolutePath)
      return await input.uploads.create({
        actorUserId: request.actorUserId,
        originalName: request.originalName,
        bytes: artifact.bytes,
        sha256: artifact.sha256,
        blobRef: artifact.blobRef,
        idempotencyKey: request.idempotencyKey,
        now: input.now(),
      })
    },
    delete: async (uploadRef, actorUserId) => await input.uploads.delete(uploadRef, actorUserId),
  }
}
