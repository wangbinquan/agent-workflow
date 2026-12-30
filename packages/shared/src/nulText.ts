// RFC-746 D — characters that a database text or a program argument cannot hold.
//
// U+0000 (NUL): PostgreSQL refuses it in every text value, and a program argument ends at it. In JSON it is
// written as the six characters `\u0000`; a text column holds those, but PostgreSQL refuses the document as
// soon as it reads it as JSON. Half of a surrogate pair (a text cut in the middle of an emoji) is refused in
// the same place. A person never types either: what a person sends is refused with its place named, what a
// program wrote is replaced, so a reader still sees that something was there.

export const NUL = '\u0000'
/** Takes the place of a character that cannot be stored. */
export const REPLACEMENT_CHARACTER = '\uFFFD'
/** Shows the place of a NUL in a message. */
const NUL_MARK = '\u2400'
/** Characters shown on each side of the place. */
const NEAR_CHARS = 20
/** A refusal lists no more places than this. */
const REPORTED_PLACES = 20

type FieldPath = readonly (string | number)[]

export interface NulText {
  /** Member names and indexes from the root to the text; a name shows `␀` where it holds the character. */
  readonly path: FieldPath
  /** The text around the first NUL, with `␀` in its place. */
  readonly near: string
}

/** The text for a person to read: the character itself shows nothing on a page or a terminal. */
export function showNul(text: string): string {
  return text.replaceAll(NUL, NUL_MARK)
}

function nearFirstNul(text: string): string {
  const at = text.indexOf(NUL)
  // A cut can leave half of a surrogate pair at either end.
  const before = text.slice(Math.max(0, at - NEAR_CHARS), at).replace(/^[\udc00-\udfff]/, '')
  const after = text.slice(at + 1, at + 1 + NEAR_CHARS).replace(/[\ud800-\udbff]$/, '')
  return showNul(`${before}${NUL}${after}`)
}

/**
 * Every text in a JSON value that holds a NUL, member names included, in document order.
 * `limit` ends the search early; `accepts` leaves out the places a caller takes as they are.
 */
export function findNulTexts(
  value: unknown,
  options: {
    readonly limit?: number
    readonly accepts?: (path: FieldPath) => boolean
  } = {},
): NulText[] {
  const limit = options.limit ?? Number.POSITIVE_INFINITY
  const path: (string | number)[] = []
  const found: NulText[] = []
  const keep = (text: string): void => {
    found.push({ path: [...path], near: nearFirstNul(text) })
  }
  const visit = (current: unknown): void => {
    if (found.length >= limit) return
    if (typeof current === 'string') {
      if (current.includes(NUL) && options.accepts?.(path) !== true) keep(current)
      return
    }
    if (current === null || typeof current !== 'object') return
    if (Array.isArray(current)) {
      for (const [index, item] of current.entries()) {
        path.push(index)
        visit(item)
        path.pop()
      }
      return
    }
    for (const [name, member] of Object.entries(current)) {
      path.push(showNul(name))
      if (name.includes(NUL) && found.length < limit) keep(name)
      visit(member)
      path.pop()
    }
  }
  visit(value)
  return found
}

export interface NulTextRefusal {
  /** Names the first field and shows the place: some callers see nothing but this sentence. */
  readonly message: string
  readonly details: {
    readonly field: string
    readonly near: string
    readonly issues: readonly { readonly path: FieldPath; readonly message: string }[]
  }
}

/** What to answer a person whose input holds a NUL; `null` when it holds none. */
export function nulTextRefusal(
  value: unknown,
  accepts?: (path: FieldPath) => boolean,
): NulTextRefusal | null {
  const found = findNulTexts(value, {
    limit: REPORTED_PLACES,
    ...(accepts === undefined ? {} : { accepts }),
  })
  const first = found[0]
  if (first === undefined) return null
  const field = first.path.join('.')
  return {
    message: `field '${field}' contains the NUL character (U+0000), which text cannot hold: ${JSON.stringify(first.near)}`,
    details: {
      field,
      near: first.near,
      issues: found.map(({ path, near }) => ({
        path,
        message: `contains the NUL character (U+0000): ${JSON.stringify(near)}`,
      })),
    },
  }
}

export function replaceNul(text: string): string {
  return text.includes(NUL) ? text.replaceAll(NUL, REPLACEMENT_CHARACTER) : text
}

/** Without NUL and without half surrogate pairs. */
export function cleanText(text: string): string {
  // Every text of every statement comes through here, and a pattern takes a hundred times as long on a large one. The
  // method is ES2024, one step past the library the packages are compiled with.
  return (replaceNul(text) as string & { toWellFormed(): string }).toWellFormed()
}

/**
 * The same JSON value with every text, member names included, cleaned. A value that needs nothing comes back as the
 * same reference.
 */
export function cleanTextValues<T>(value: T): T {
  return cleanValue(value) as T
}

function cleanValue(value: unknown): unknown {
  if (typeof value === 'string') return cleanText(value)
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) {
    const items = value.map(cleanValue)
    return items.every((item, index) => Object.is(item, value[index])) ? value : items
  }
  const entries = Object.entries(value)
  const cleaned = entries.map(([name, member]) => [cleanText(name), cleanValue(member)] as const)
  return cleaned.every(
    ([name, member], index) => name === entries[index]![0] && Object.is(member, entries[index]![1]),
  )
    ? value
    : Object.fromEntries(cleaned)
}

// One escape at a time, so that `\\u0000` (an escaped backslash, then plain text) is never taken for the character.
// A whole surrogate pair is one character and is matched first.
const JSON_ESCAPES =
  /\\(?:u[dD][89abAB][0-9a-fA-F]{2}\\u[dD][c-fC-F][0-9a-fA-F]{2}|u([0-9a-fA-F]{4})|[^u])/g

/**
 * A JSON text with the escapes PostgreSQL refuses replaced; every other byte stays. For a text that `JSON.stringify`
 * wrote, the result is what it writes for the cleaned value, so a digest of the text and one of the value agree.
 */
export function cleanJsonText(json: string): string {
  if (!json.includes('\\u')) return json
  return json.replace(JSON_ESCAPES, (escape: string, unit: string | undefined) =>
    unit !== undefined && /^(?:0000|[dD][89a-fA-F])/.test(unit) ? REPLACEMENT_CHARACTER : escape,
  )
}
