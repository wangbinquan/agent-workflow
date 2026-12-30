// RFC-746 D — a NUL character in what a caller sends is refused, with its place named, before anything is read or
// written. `registerRoute` puts both checks into the chain of every route, so a new route is checked without doing
// anything for it; the invoker of bound operations runs the same chain.

import type { Context, MiddlewareHandler } from 'hono'
import { nulTextRefusal } from '@agent-workflow/shared'
import { ValidationError } from '@/platform/errors/domainErrors'

/**
 * Where a route takes the character as it is. What it then stores holds the replacement character. All of them are
 * listed, with their reasons, in `tests/architecture/rfc746-nul-text-routes.test.ts`.
 */
export interface NulTextException {
  /** `everything`: neither the address nor the body is checked. Otherwise members of the body; `*` is any one name. */
  readonly fields: 'everything' | readonly string[]
  readonly reason: string
}

type FieldPath = readonly (string | number)[]

function refuse(value: unknown, accepts?: (path: FieldPath) => boolean): void {
  const refusal = nulTextRefusal(value, accepts)
  if (refusal !== null)
    throw new ValidationError('text-nul-character', refusal.message, refusal.details)
}

/** One value under its own name, repeated ones as a list. */
function fields(entries: Iterable<readonly [string, readonly unknown[]]>): Record<string, unknown> {
  return Object.fromEntries(
    [...entries].map(([name, values]) => [name, values.length === 1 ? values[0] : values]),
  )
}

/** Path and query parameters. */
export function refuseNulInAddress(c: Context): void {
  // A URL spells the character in one way only.
  if (!c.req.url.includes('%00')) return
  refuse(c.req.param())
  refuse(fields(Object.entries(c.req.queries())))
  // What a wildcard matched is no parameter.
  refuse({ path: c.req.path })
}

const JSON_NUL = '\\u0000'

/** A JSON text with the escape in it, parsed. Everything else is left for the handler to judge. */
function parsedWhereEscaped(text: string): unknown {
  if (!text.includes(JSON_NUL)) return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

async function jsonBody(c: Context): Promise<unknown> {
  const { raw } = c.req
  const bytes = await raw.arrayBuffer()
  // A body can be read once; the handler gets the same bytes again. A request that came without one keeps being without:
  // a handler may take the absence for an answer of its own.
  if (raw.bodyUsed)
    c.req.raw = new Request(raw.url, {
      method: raw.method,
      headers: raw.headers,
      body: bytes,
      signal: raw.signal,
    })
  return Buffer.from(bytes).includes(JSON_NUL)
    ? parsedWhereEscaped(new TextDecoder().decode(bytes))
    : undefined
}

/**
 * The texts of a form; the content of an uploaded file is no text of the caller's. The request keeps the parsed form,
 * and a handler takes it from there (`c.req.formData()`): a second parse would hold every file twice.
 */
async function formTexts(c: Context, jsonParts: readonly string[]): Promise<unknown> {
  let entries: Iterable<[string, string | File]>
  try {
    entries = (await c.req.formData()).entries() as unknown as Iterable<[string, string | File]>
  } catch {
    // The handler meets the same error and answers it in its own words.
    return undefined
  }
  const texts = new Map<string, unknown[]>()
  for (const [name, value] of entries) {
    if (typeof value !== 'string' && !jsonParts.includes(name)) continue
    const text = typeof value === 'string' ? value : await value.text()
    texts.set(name, [...(texts.get(name) ?? []), parsedWhereEscaped(text) ?? text])
  }
  return fields(texts)
}

function matcher(patterns: readonly string[]): (path: FieldPath) => boolean {
  const accepted = patterns.map((pattern) => pattern.split('.'))
  return (path) =>
    accepted.some(
      (names) =>
        names.length === path.length &&
        names.every((name, index) => name === '*' || name === String(path[index])),
    )
}

/**
 * The body, after the route's own size limit and right before its handler. `jsonParts` are form parts that hold JSON
 * even when they arrive as a file.
 */
export function refuseNulInBody(input: {
  readonly accepts: readonly string[]
  readonly jsonParts: readonly string[]
}): MiddlewareHandler {
  const accepts = matcher(input.accepts)
  return async (c, next) => {
    // A form names what separates its parts. A body that only calls itself one is read the way the handler reads it.
    const form = /^multipart\/form-data\b.*;\s*boundary=/i.test(c.req.header('content-type') ?? '')
    refuse(form ? await formTexts(c, input.jsonParts) : await jsonBody(c), accepts)
    await next()
  }
}
