import type { CodeHostEventType, WebhookDeliveryStatus } from '@agent-workflow/shared'

import type { Actor } from './actor'

export interface WebhookDeliveryRecord {
  readonly id: string
  readonly endpointId: string
  readonly eventUuid: string | null
  readonly attemptCount: number
  readonly gitlabEventHeader: string | null
  readonly objectKind: string | null
  readonly eventType: string | null
  readonly repoPath: string | null
  readonly streamHint: string | null
  readonly mrFactKey: string | null
  readonly mrStreamKey: string | null
  readonly mrStreamRevision: number | null
  readonly mrStateAfter: 'open' | 'closed' | 'merged' | null
  readonly status: WebhookDeliveryStatus
  readonly statusReason: string | null
  readonly replayedFromDeliveryId: string | null
  readonly receivedAt: number
  readonly verificationMethod?: 'direct-signature' | 'cs-delegated'
  readonly bodyRepresentation?: 'http-bytes' | 'reserialized-json'
  /** RFC-370 v3 — the CrewStation event a delegated delivery came from (detail only). */
  readonly platformEvent?: WebhookPlatformEventProvenance | null
  readonly bodyJson: string | null
}

/** The platform identities an operator can trace in CrewStation's event center. */
export interface WebhookPlatformEventProvenance {
  readonly eventId: string
  readonly eventType: string | null
  readonly deliveries: readonly Readonly<{
    deliveryId: string
    attempt: number
    receivedAt: number
  }>[]
}

export type WebhookDeliveryListRecord = Omit<
  WebhookDeliveryRecord,
  'bodyJson' | 'mrFactKey' | 'mrStreamKey' | 'mrStreamRevision' | 'mrStateAfter'
>

export interface WebhookDeliveryPage {
  readonly items: readonly WebhookDeliveryListRecord[]
  readonly total: number
  readonly page: number
  readonly pageCount: number
}

export interface WebhookTerminalControlProjection {
  readonly kind: string
  readonly observedEventType: string
  readonly status: string
  readonly revision: number
  readonly attemptCount: number
  readonly lastError: string | null
  readonly totalTargetCount: number
  readonly hiddenTargetCount: number
  readonly targets: readonly Readonly<{
    taskId: string
    priorStatus: string
    currentStatus: string
    fenceOutcome: string
    cancelOutcome: string | null
    releaseOutcome: string | null
    error: string | null
    workspace: Readonly<{
      spaceKind: string
      state: 'pruned' | 'pruning' | 'retained'
    }>
  }>[]
}

/**
 * RFC-657: which of the tasks the operator has a membership row on (any role), Collaboration's task membership read
 * that bootstrap binds; the delivery detail shows a terminal-control target only to its task's members (or an operator
 * who reads every task).
 */
export interface WebhookDeliveryTaskMembership {
  memberTaskIds(userId: string, taskIds: readonly string[]): Promise<readonly string[]>
}

export interface WebhookDeliveryQueries {
  page(input: {
    readonly page: number
    readonly limit: number
    readonly endpointId?: string
    readonly status?: WebhookDeliveryStatus
    readonly eventType?: CodeHostEventType
    readonly repoPath?: string
  }): Promise<WebhookDeliveryPage>
  listRepoPaths(): Promise<readonly string[]>
  get(id: string): Promise<WebhookDeliveryRecord | null>
  terminalControl(
    deliveryId: string,
    actor: Actor,
  ): Promise<WebhookTerminalControlProjection | null>
  hasTerminalControlEffect(deliveryId: string): Promise<boolean>
}
