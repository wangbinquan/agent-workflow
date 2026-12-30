// RFC-746 D — no text goes into a database with a NUL in it. PostgreSQL refuses the character in every text value, and
// the refusal used to stop the very statement that records a failure; SQLite keeps it, and the text could never be
// moved. Both engines replace it where a statement takes its parameters, so the two store the same text.
//
// Half of a surrogate pair (a text cut in the middle of an emoji) is replaced with it. No engine refuses one here, but
// each made something else of it: PostgreSQL's driver writes the replacement character, while SQLite joined the half to
// the character behind it, so that a letter was lost and a wrong one stood in its place.

import { cleanText } from '@agent-workflow/shared'

/**
 * What a statement is given, every text without these characters. The same array when no text holds one.
 *
 * bun:sqlite also takes one array, or one object with a name for each value, in the place of the values.
 */
export function storedParameters(parameters: readonly unknown[]): readonly unknown[] {
  const stored = parameters.map(storedParameter)
  return stored.every((value, index) => Object.is(value, parameters[index])) ? parameters : stored
}

function storedParameter(value: unknown): unknown {
  if (typeof value === 'string') return cleanText(value)
  if (Array.isArray(value)) return storedParameters(value)
  if (value === null || typeof value !== 'object') return value
  if (Object.getPrototypeOf(value) !== Object.prototype) return value
  const names = Object.keys(value)
  const members = Object.values(value)
  const stored = storedParameters(members)
  return stored === members
    ? value
    : Object.fromEntries(names.map((name, index) => [name, stored[index]]))
}
