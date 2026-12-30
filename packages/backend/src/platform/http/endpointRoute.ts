// RFC-743 — the backend side of an endpoint contract (`@agent-workflow/shared/api/*`).
//
// Method and path come from the contract, the request is parsed by it before the handler runs, and the handler returns the
// answer itself, not a `Response`: that is what lets the compiler hold it against the contract. Plain routes and operations
// with a descriptor are both registered here.
//
// Two calls, not one: with the contract and the handler in one argument list, a literal the handler returns is widened
// before the contract's type is fixed, and correct code does not compile.

import type { Context, Handler, Hono } from 'hono'
import type { BlankEnv } from 'hono/types'
import type {
  AsDefined,
  EndpointContract,
  EndpointInput,
  EndpointResponse,
} from '@agent-workflow/shared/api/endpoint'
import { ValidationError } from '@/platform/errors/domainErrors'
import { registerOperationRoute, type OperationHttpBinding } from './operationRoute'
import { safeJsonOrThrowInvalid } from './requestParsing'
import { registerRoute, type RouteMeta } from './routeRegistry'

/** Success status of an answer with a body (200 by default); without a body it is 204 and nothing else can be said. */
interface SuccessStatus<C extends EndpointContract> {
  readonly status?: C['response'] extends null ? never : 200 | 201 | 202
}

type EndpointRouteMeta<C extends EndpointContract> = AsDefined<C> &
  Omit<RouteMeta<C['path']>, 'method' | 'path' | 'contract'> &
  SuccessStatus<C>

/**
 * Ports hand out read-only lists; sending one changes nothing. A list is a branch of its own: mapped like an object, a JSON
 * value type (`z.json()`), which holds lists of itself, never comes to an end. A tuple keeps its places.
 */
type ReadonlyJson<T> = T extends readonly (infer E)[]
  ? E[] extends T
    ? readonly ReadonlyJson<E>[]
    : { readonly [K in keyof T]: ReadonlyJson<T[K]> }
  : T extends object
    ? { readonly [K in keyof T]: ReadonlyJson<T[K]> }
    : T
/** A `Response` is not an answer: what it carries is checked by nothing. */
type Answer<T> = T extends null ? null : ReadonlyJson<T> & { readonly arrayBuffer?: never }
type Answered<C extends EndpointContract> =
  | Promise<Answer<EndpointResponse<C>>>
  | Answer<EndpointResponse<C>>

type EndpointHandler<C extends EndpointContract> = (
  context: Context<BlankEnv, C['path']>,
  input: EndpointInput<C>,
) => Answered<C>

/** An operation with a descriptor whose HTTP endpoint the page calls. */
type EndpointOperationBinding<C extends EndpointContract, I, O, X> = AsDefined<C> &
  Omit<
    OperationHttpBinding<C['path'], I, O, X>,
    'method' | 'path' | 'contract' | 'decode' | 'encode' | 'mapError'
  > &
  SuccessStatus<C> & {
    readonly decode: (
      context: Context<BlankEnv, C['path']>,
      input: EndpointInput<C>,
    ) => Promise<unknown> | unknown
    readonly encode: (context: Context<BlankEnv, C['path']>, output: O) => Answered<C>
    /** Turns one error into another by throwing it; an error body of its own is no answer of the contract. */
    readonly mapError?: (error: unknown, context: Context<BlankEnv, C['path']>) => never
  }

interface EndpointRegistrar<C extends EndpointContract> {
  (meta: EndpointRouteMeta<C>, handler: EndpointHandler<C>): void
  <I, O, X>(operation: EndpointOperationBinding<C, I, O, X>): void
}

/** The request as the contract reads it. A repeated query parameter counts once (its first value). */
async function readInput<C extends EndpointContract>(
  contract: C,
  context: Context,
): Promise<EndpointInput<C>> {
  // The asynchronous parser reads every schema; the other one throws at a check that is itself asynchronous.
  const read = async (schema: NonNullable<EndpointContract['query' | 'body']>, value: unknown) => {
    const parsed = await schema.safeParseAsync(value)
    if (parsed.success) return parsed.data
    throw new ValidationError('validation-failed', 'the request does not fit its contract', {
      issues: parsed.error.issues,
    })
  }
  const query = contract.query === null ? null : await read(contract.query, context.req.query())
  const body =
    contract.body === null
      ? null
      : await read(contract.body, await safeJsonOrThrowInvalid(context.req.raw))
  return { query, body } as EndpointInput<C>
}

export function registerEndpointRoute<C extends EndpointContract>(
  app: Hono,
  contract: C,
): EndpointRegistrar<C> {
  const { method, path }: { method: C['method']; path: C['path'] } = contract
  const send = (context: Context, answer: unknown, status: 200 | 201 | 202 = 200): Response =>
    contract.response === null
      ? context.body(null, 204)
      : context.json(answer as Record<string, unknown>, status)

  return <I, O, X>(
    first: EndpointRouteMeta<C> | EndpointOperationBinding<C, I, O, X>,
    handler?: EndpointHandler<C>,
  ): void => {
    if ('descriptor' in first) {
      const { status, decode, encode, mapError, ...binding } = first
      // The contract's own refusals never reach `mapError`: they are the same 422 on every endpoint with a contract.
      const refusals = new WeakSet<object>()
      registerOperationRoute<C['path'], I, O, X>(app, {
        ...binding,
        method,
        path,
        contract,
        decode: async (context) => {
          const input = await readInput(contract, context).catch((error: unknown) => {
            if (error instanceof Error) refusals.add(error)
            throw error
          })
          return decode(context, input)
        },
        encode: (context, output) => {
          const answer = encode(context, output)
          return answer instanceof Promise
            ? answer.then((value) => send(context, value, status))
            : send(context, answer, status)
        },
        ...(mapError === undefined
          ? {}
          : {
              mapError: (error, context) => {
                if (error instanceof Error && refusals.has(error)) throw error
                return mapError(error, context)
              },
            }),
      })
      return
    }
    const { status, ...meta } = first
    const answer: Handler<BlankEnv, C['path']> = async (context) =>
      send(context, await handler!(context, await readInput(contract, context)), status)
    registerRoute<C['path']>(app, { ...meta, method, path, contract }, answer)
  }
}
