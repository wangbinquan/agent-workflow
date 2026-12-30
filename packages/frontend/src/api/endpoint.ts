// RFC-743 — the page's side of an endpoint contract (`@agent-workflow/shared/api/*`).
//
// Method and path come from the contract; parameters, query and body are typed by it, and so is the answer. The answer is
// checked at compile time only (both ends read one contract), it is not parsed here.

import {
  endpointPath,
  type AsDefined,
  type EndpointBody,
  type EndpointContract,
  type EndpointParams,
  type EndpointQuery,
  type EndpointResponse,
} from '@agent-workflow/shared/api/endpoint'
import { api, type RequestOptions } from './client'

/**
 * What one call takes: a member the contract has none of is not there, any other is required.
 * An empty text in `query` is not sent (`buildUrl` drops it), so never pass one for a required parameter.
 */
export type Call<C extends EndpointContract> = AsDefined<C> & {
  readonly signal?: AbortSignal
  readonly deadlineMs?: number
} & ([keyof EndpointParams<C>] extends [never] ? unknown : { readonly params: EndpointParams<C> }) &
  (C['query'] extends null ? unknown : { readonly query: EndpointQuery<C> }) &
  (C['body'] extends null ? unknown : { readonly body: EndpointBody<C> })

/** Sent through `api.request`, not `apiRequest`: tests stand in for the members of `api`. */
export function callEndpoint<C extends EndpointContract>(
  contract: C,
  call: Call<C>,
): Promise<EndpointResponse<C>> {
  const { params, query, body, signal, deadlineMs } = call as Pick<
    RequestOptions,
    'query' | 'body' | 'signal' | 'deadlineMs'
  > & { readonly params?: EndpointParams<C> }
  return api.request<EndpointResponse<C>>(
    endpointPath(contract, params ?? ({} as EndpointParams<C>)),
    { method: contract.method, query, body, signal, deadlineMs },
  )
}
