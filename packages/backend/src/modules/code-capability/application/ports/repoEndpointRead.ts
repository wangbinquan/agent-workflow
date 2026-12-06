// RFC-349 — provider-neutral facts used to resolve a repository's code host.

export type CodeHostProvider = 'gitlab' | 'github'

export interface EnabledCodeHostEndpoint {
  readonly id: string
  readonly provider: CodeHostProvider
}

export interface CodeHostConnectionFact {
  readonly provider: CodeHostProvider
  readonly baseUrl: string
  readonly repositoryUrlPrefixesJson: string
}

export interface RepoEndpointReadPort {
  listEnabledEndpoints(): Promise<readonly EnabledCodeHostEndpoint[]>
  readRepoUrl(repoId: string): Promise<string | null>
  listConnections(): Promise<readonly CodeHostConnectionFact[]>
}

/** RFC-655: one `code-round` webhook trigger registered on an endpoint (integration owns the trigger table). */
export interface CodeRoundTriggerFact {
  readonly id: string
  readonly launchRefId: string
  readonly repoScope: string
  readonly eventTypes: string
}

/** RFC-655: the `code-round` triggers of one webhook endpoint, enabled or not. */
export interface CodeRoundTriggerReadPort {
  listCodeRoundTriggers(endpointId: string): Promise<readonly CodeRoundTriggerFact[]>
}

/**
 * RFC-655: the code-host facts the capability matrix reads from other contexts — integration's endpoints, connections
 * and triggers and source-control's repository URL. Bootstrap composes the record; code-capability imports neither owner.
 */
export interface CodeCapabilityCodeHostPorts {
  readonly endpoints: RepoEndpointReadPort
  readonly triggers: CodeRoundTriggerReadPort
}
