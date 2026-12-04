/** Where the "ask about this passage" control sits. It is placed in the reader's
 *  scrolling content, just under the selected words, so it stays beside them. */
export interface SelectionBox {
  left: number
  top: number
  bottom: number
}
export interface SelectionReader {
  left: number
  top: number
  scrollLeft: number
  scrollTop: number
  clientWidth: number
}
export const SELECTION_CONTROL = { width: 200, gap: 8, margin: 12 }

export function placeSelectionControl(
  selection: SelectionBox,
  reader: SelectionReader,
): { top: number; left: number } {
  const { width, gap, margin } = SELECTION_CONTROL
  const rightmost = Math.max(margin, reader.clientWidth - width - margin)
  return {
    top: Math.max(0, selection.bottom - reader.top + reader.scrollTop + gap),
    left: Math.min(rightmost, Math.max(margin, selection.left - reader.left + reader.scrollLeft)),
  }
}

/** RFC-636: in the mindmap reader an option's wording can be selected and quoted, and the
 *  whole card is still one click target, exactly like its title row. The one click that
 *  does not choose is the click that ends a text selection inside that option: dragging
 *  across the words selects them. (A double click selects a word with its second click;
 *  its first is an ordinary click.) The radio / checkbox itself always chooses. */
export function optionClickIsReading(target: EventTarget | null): boolean {
  if (!(target instanceof Element) || target instanceof HTMLInputElement) return false
  const option = target.closest('.clarify-option')
  if (!option) return false
  const selection = document.getSelection()
  if (!selection || selection.isCollapsed || !selection.toString().trim()) return false
  return option.contains(selection.anchorNode) || option.contains(selection.focusNode)
}
