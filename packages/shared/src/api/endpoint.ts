// RFC-743 — the contract of one HTTP endpoint the page calls: method, path, input and answer, written once and read by both
// ends. Contracts live next to this file, one file per backend module, named like it in camel case (`workspace-insight` →
// `workspaceInsight.ts`); an export is one endpoint and its name ends in `Endpoint`. They are imported by sub-path
// (`@agent-workflow/shared/api/workspaceInsight`), not through the index.
//
// Nothing else belongs in a contract: permissions, token access, execution group, summary, error codes, success status and
// idempotency stay with the route.

import type { z } from 'zod'

export type EndpointMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

/** Query values travel as text: a schema that reads anything else does not fit. */
type QuerySchema = z.ZodType<unknown, Readonly<Record<string, string | undefined>>>

/** What one writes of an endpoint. `null` says there is none; leaving a member out does not compile. */
interface EndpointParts {
  readonly method: EndpointMethod
  readonly path: `/api/${string}`
  readonly query: QuerySchema | null
  readonly body: z.ZodType | null
  readonly response: z.ZodType | null
}

/**
 * The mark `defineEndpoint` puts on what it returns: what it was given. It is there for the compiler only, which prints this
 * name when a contract was written in any other way.
 */
declare const writtenWithDefineEndpointInSharedApi: unique symbol
interface Defined<P extends EndpointParts> {
  readonly [writtenWithDefineEndpointInSharedApi]: P
}

/** One endpoint the page calls, written once, with `defineEndpoint`. */
export interface EndpointContract extends EndpointParts, Defined<EndpointParts> {}

/** What `defineEndpoint` was given for this contract. */
type Given<C extends EndpointContract> = C[typeof writtenWithDefineEndpointInSharedApi]

/** The names behind `:` in a path template. */
export type PathParamName<P extends string> = P extends `${string}/:${infer Rest}`
  ? Rest extends `${infer Name}/${infer Tail}`
    ? Name | PathParamName<`/${Tail}`>
    : Rest
  : never

/** Every `:` opens a segment and is followed by a name. */
type WholeParams<P extends string> = P extends `${infer Head}:${infer Tail}`
  ? Head extends `${string}/`
    ? Tail extends '' | `/${string}`
      ? false
      : WholeParams<Tail>
    : false
  : true

/**
 * A path written as a literal, with whole-segment parameters only. (A computed one, `string` or `/api/${string}`, makes
 * `Record<P, 1>` an index signature, which asks for no property.)
 */
type PlainPath<P extends string> =
  Record<never, never> extends Record<P, 1>
    ? never
    : P extends `${string}${'*' | '?' | '#' | '{' | '}' | ' ' | '//'}${string}` | `${string}/`
      ? never
      : WholeParams<P> extends true
        ? P
        : never

type Sent<S> = S extends z.ZodType ? z.input<S> : null
type Read<S> = S extends z.ZodType ? z.output<S> : null
/** Says nothing (`unknown`, `any`), or may be left out (`undefined` is not JSON). */
type Loose<T> = undefined extends T ? true : false

/** What `EndpointParts` cannot say by itself; a violation makes the member's type `never`. */
type Checked<P extends EndpointParts> = {
  readonly path: PlainPath<P['path']>
  readonly body: P['method'] extends 'GET'
    ? null
    : Loose<Sent<P['body']>> extends true
      ? never
      : P['body']
  readonly response: Loose<Read<P['response']>> extends true ? never : P['response']
} & { readonly [K in Exclude<keyof P, keyof EndpointParts>]: never }

/**
 * Parts that are no `EndpointParts` (a member left out, a method that does not exist) are read as the wide type. They get no
 * second opinion then, so that the message names that mistake and nothing else.
 */
export function defineEndpoint<const P extends EndpointParts>(
  parts: P & (EndpointParts extends P ? unknown : Checked<P>),
): P & Defined<P> {
  return parts as P as P & Defined<P>
}

/** Asked for where a contract is not to be used: a member nobody can give. The compiler prints its name and the type's. */
interface WideContract {
  readonly 'one contract, not the type EndpointContract (a function takes <C extends EndpointContract>)': never
}
interface ChangedCopy {
  readonly 'the contract as defineEndpoint returned it': never
}

/**
 * Asked for by a call and by a route: the contract of one endpoint, still what `defineEndpoint` was given. Compared both ways,
 * since an answer with one more field in it fits the one without. A function may hand any contract on; then this is decided
 * where it is called.
 */
export type AsDefined<C extends EndpointContract> = EndpointContract extends C
  ? WideContract
  : [C, Given<C>] extends [Given<C>, Pick<C, keyof EndpointParts>]
    ? unknown
    : ChangedCopy

export type EndpointParams<C extends EndpointContract> = {
  readonly [K in PathParamName<C['path']>]: string
}
export type EndpointQuery<C extends EndpointContract> = Sent<C['query']>
export type EndpointBody<C extends EndpointContract> = Sent<C['body']>
/** Both ends use the read form: the handler returns it, the page receives it. */
export type EndpointResponse<C extends EndpointContract> = Read<C['response']>
export type EndpointInput<C extends EndpointContract> = {
  readonly query: Read<C['query']>
  readonly body: Read<C['body']>
}

/** The address of one call, each parameter encoded. */
export function endpointPath<C extends EndpointContract>(
  contract: C,
  params: EndpointParams<C>,
): string {
  const values = params as Readonly<Record<string, string>>
  return contract.path.replace(/:([^/]+)/g, (_, name: string) => encodeURIComponent(values[name]!))
}
