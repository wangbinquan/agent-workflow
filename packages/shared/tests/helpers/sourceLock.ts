// A source lock says what one source text must contain and must not contain. Test files keep their locks in a table at the
// top: one test reads the real file and expects no broken clause, another expects no blind clause — so a lock cannot stay
// green because its pattern stopped matching anything. Used by the tests of all three packages.

export interface SourceLock {
  /** Has to be there. */
  readonly says?: readonly (string | RegExp)[]
  /** Must not be there. A pattern comes with a text it has to catch; a plain string is its own example. */
  readonly never?: readonly (string | readonly [pattern: RegExp, caught: string])[]
  /** Has to be there exactly this many times. */
  readonly times?: Readonly<Record<string, number>>
  /** Have to be there one after the other: each is found first after the one before it is. */
  readonly order?: readonly string[]
}

const finds = (text: string, clause: string | RegExp): boolean =>
  typeof clause === 'string' ? text.includes(clause) : text.search(clause) !== -1

/** The clauses of `order` that are missing, or found before the one they have to follow. */
const outOfOrder = (text: string, order: readonly string[]): string[] =>
  order.filter((clause, i) => {
    const at = text.indexOf(clause)
    return at === -1 || (i > 0 && at <= text.indexOf(order[i - 1]!))
  })

/** The clauses of `lock` that `text` breaks; empty when the lock holds. */
export function brokenClauses(text: string, lock: SourceLock): string[] {
  const forbidden = (lock.never ?? []).map((clause) =>
    typeof clause === 'string' ? clause : clause[0],
  )
  return [
    ...(lock.says ?? []).filter((clause) => !finds(text, clause)).map((c) => `missing: ${c}`),
    ...forbidden.filter((clause) => finds(text, clause)).map((c) => `forbidden: ${c}`),
    ...Object.entries(lock.times ?? {}).flatMap(([clause, times]) => {
      const found = text.split(clause).length - 1
      return found === times ? [] : [`${found} of ${times}: ${clause}`]
    }),
    ...outOfOrder(text, lock.order ?? []).map((clause) => `out of order: ${clause}`),
  ]
}

/** The clauses that stay silent on a text that breaks them, and the locks without a clause. */
export function blindClauses(locks: Readonly<Record<string, SourceLock>>): string[] {
  return Object.entries(locks).flatMap(
    ([name, { says = [], never = [], times = {}, order = [] }]) => {
      const probes: (readonly [clause: string, text: string, lock: SourceLock])[] = [
        ...says.map((clause) => [String(clause), '', { says: [clause] }] as const),
        ...never.map((clause) => {
          const [pattern, caught] = typeof clause === 'string' ? [clause, clause] : clause
          return [String(pattern), caught, { never: [clause] }] as const
        }),
        ...Object.entries(times).map(
          ([clause, n]) => [clause, '', { times: { [clause]: n } }] as const,
        ),
        // Each clause with its neighbour, the other way round. A clause on its own has nothing to follow, so it is blind.
        ...order.map((clause, i) => {
          const pair = i === 0 ? order.slice(0, 2) : order.slice(i - 1, i + 1)
          return [`order: ${clause}`, [...pair].reverse().join('\n'), { order: pair }] as const
        }),
      ]
      if (probes.length === 0) return [`${name}: no clause`]
      return probes
        .filter(([, text, lock]) => brokenClauses(text, lock).length === 0)
        .map(([clause]) => `${name}: ${clause}`)
    },
  )
}

/** From the first `from` to the next `to` after it (or that many characters); empty when either is missing. */
export function regionOf(text: string, from: string, to: string | number): string {
  const start = text.indexOf(from)
  if (start === -1) return ''
  if (typeof to === 'number') return text.slice(start, start + to)
  const end = text.indexOf(to, start + from.length)
  return end === -1 ? '' : text.slice(start, end)
}

/** A lock together with the place it is read from. */
export interface PlacedLock extends SourceLock {
  /** The file, as the test's own reader takes it. */
  readonly at: string
  /** Only this region of the file (see `regionOf`); without it the whole file. */
  readonly within?: readonly [from: string, to: string | number]
  /** Compare without white space, so that the formatter may fold the line. */
  readonly compact?: true
}

/** What a table of placed locks finds broken, each clause under the name of its place. A place that is gone locks nothing. */
export function brokenPlaces(
  read: (path: string) => string,
  locks: Readonly<Record<string, PlacedLock>>,
): string[] {
  return Object.entries(locks).flatMap(([name, lock]) => {
    const file = read(lock.at)
    const region = lock.within === undefined ? file : regionOf(file, ...lock.within)
    if (region === '') return [`${name}: nothing to read`]
    return brokenClauses(lock.compact ? region.replace(/\s+/g, '') : region, lock).map(
      (clause) => `${name}: ${clause}`,
    )
  })
}
