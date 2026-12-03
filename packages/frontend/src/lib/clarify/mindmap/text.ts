/** How the canvas breaks card text into lines. The canvas has no line breaker of its
 *  own, so the rules a browser applies to running text are spelled out here. */
export type MeasureText = (text: string) => number

/** Closing marks: a line never starts with one. */
const NO_LINE_START = new Set(Array.from('）」』】》〉］｝〕’”、。，．：；？！…—·％‰)]}>,.;:?!%'))
/** Opening marks: a line never ends with one. */
const NO_LINE_END = new Set(Array.from('（「『【《〈［｛〔‘“([{<'))
const isWordCharacter = (value: string | undefined) =>
  value !== undefined && /^[A-Za-z0-9]$/.test(value)

export function shortenMindmapText(measure: MeasureText, text: string, width: number): string {
  if (measure(text) <= width) return text
  const chars = Array.from(text)
  let low = 0,
    high = chars.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (measure(chars.slice(0, mid).join('') + '…') <= width) low = mid
    else high = mid - 1
  }
  return chars.slice(0, low).join('').trimEnd() + '…'
}

/** Where the next line starts, given that everything up to `end` fits. A word or a
 *  number is not split unless it is longer than the line, a closing mark stays with
 *  what it closes, and an opening mark goes down with what it opens. */
function lineBreak(chars: readonly string[], start: number, end: number): number {
  let at = end
  for (let pass = 0; pass < 8; pass++) {
    const before = at
    if (isWordCharacter(chars[at]) && isWordCharacter(chars[at - 1])) {
      let head = at
      while (head > start && isWordCharacter(chars[head - 1])) head--
      if (head > start) at = head
    }
    if (at - 1 > start && (NO_LINE_START.has(chars[at]!) || NO_LINE_END.has(chars[at - 1]!))) at--
    if (at === before) break
  }
  return at
}

/** At most `count` lines no wider than `width`; only the last one is abbreviated.
 *  Wrapping works on code points, so an emoji or a rare character is never cut in half. */
export function wrapMindmapText(
  measure: MeasureText,
  text: string,
  width: number,
  count: number,
): string[] {
  const chars = Array.from(text.replace(/\s+/g, ' ').trim())
  const lines: string[] = []
  let offset = 0
  while (offset < chars.length && lines.length < count) {
    if (lines.length === count - 1) {
      lines.push(shortenMindmapText(measure, chars.slice(offset).join(''), width))
      break
    }
    let end = offset + 1
    while (end < chars.length && measure(chars.slice(offset, end + 1).join('')) <= width) end++
    if (end < chars.length) end = lineBreak(chars, offset, end)
    lines.push(chars.slice(offset, end).join('').trimEnd())
    offset = end
    // The space a line was broken at belongs to neither line.
    while (chars[offset] === ' ') offset++
  }
  return lines
}
