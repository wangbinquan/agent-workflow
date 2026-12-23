// RFC-735: a rule that lists places as alternatives of one regular expression keeps the alternative when the place is gone, and
// then nothing says so. `idleAlternatives` takes the alternatives one by one.

type Piece = string | Group
/** One group (or the whole pattern): its alternatives, each a sequence of literal pieces and nested groups. */
interface Group {
  alternatives: Piece[][]
  readonly open: string
}

function parse(pattern: string): Group {
  let at = 0
  const group = (open: string): Group => {
    const alternatives: Piece[][] = [[]]
    let text = ''
    const flush = (): void => {
      if (text !== '') alternatives.at(-1)!.push(text)
      text = ''
    }
    while (at < pattern.length && pattern[at] !== ')') {
      const nested = /^\((?:\?(?:[:=!]|<[=!]))?/.exec(pattern.slice(at))?.[0]
      const literal = /^(?:\\.|\[(?:\\.|[^\]])*\]|[^|(])/.exec(pattern.slice(at))?.[0]
      if (nested !== undefined) {
        flush()
        at += nested.length
        alternatives.at(-1)!.push(group(nested))
        at += 1
      } else if (literal !== undefined) {
        text += literal
        at += literal.length
      } else {
        flush()
        alternatives.push([])
        at += 1
      }
    }
    flush()
    return { alternatives, open }
  }
  return group('')
}

const written = (piece: Piece): string =>
  typeof piece === 'string'
    ? piece
    : `${piece.open}${piece.alternatives.map((one) => one.map(written).join('')).join('|')}${piece.open === '' ? '' : ')'}`

/**
 * The whole pattern when it matches none of `subjects`; otherwise each alternative that, taken alone, matches none of them
 * (a nested one is only asked for inside an alternative that matches something).
 */
export function idleAlternatives(pattern: string, subjects: readonly string[]): string[] {
  const whole = parse(pattern)
  const matches = (): boolean => {
    const expression = new RegExp(written(whole))
    return subjects.some((subject) => expression.test(subject))
  }
  if (!matches()) return [pattern]
  const idle: string[] = []
  const visit = (group: Group): void => {
    const all = group.alternatives
    for (const one of all) {
      group.alternatives = [one]
      if (!matches()) idle.push(one.map(written).join(''))
      else for (const piece of one) if (typeof piece !== 'string') visit(piece)
    }
    group.alternatives = all
  }
  visit(whole)
  return idle
}
