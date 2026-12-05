import type { Permission, Role } from '@agent-workflow/shared'

export type ManagedUserStatus = 'active' | 'disabled' | 'invited'

/** Credential/background adapters consume current account facts through this
 * public DTO; repository rows and full HTTP Actors never cross the module. */
export interface ResolvedAuthoritySubject {
  readonly userId: string
  readonly username: string
  readonly displayName: string
  readonly role: Role
  readonly status: ManagedUserStatus
  readonly additionalPermissions: ReadonlyArray<Permission>
  readonly accessRevision: number
}
