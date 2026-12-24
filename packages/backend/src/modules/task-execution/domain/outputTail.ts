const ANSI_ESCAPES = new RegExp(String.fromCharCode(27) + '\\[[0-9;]*[A-Za-z]', 'g')

/**
 * A captured stream as one line for a report: ANSI escapes stripped, whitespace runs collapsed, and only the last
 * `cap` characters kept, because errors come last.
 */
export function outputTail(text: string, cap = 300): string {
  const collapsed = text.replace(ANSI_ESCAPES, '').replace(/\s+/g, ' ').trim()
  if (collapsed.length <= cap) return collapsed
  return `…${collapsed.slice(-cap)}`
}
