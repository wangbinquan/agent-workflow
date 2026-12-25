// RFC-731 — the text a failed generation is recorded with, as a person reads it on the page. It comes from a process: an
// error output with terminal color codes, or a whole model answer. A process says why it stopped at the end and an answer
// shows its shape at the start, so a long text keeps both.

/** The most characters a failure's text may have, in the row and in the log. */
export const CHANGE_NARRATIVE_FAILURE_TEXT_MAX_CHARS = 2_000

/** Between the two parts of a shortened text, on a line of its own. */
const GAP = '\n…\n'

// OSC (`ESC ] … BEL` or `ESC ] … ESC \`, within one line), CSI (`ESC [ … final byte`), then every other escape (`ESC c`,
// `ESC ( B`). An OSC without its end loses only its first two characters, never the text behind it.
const TERMINAL_ESCAPES =
  // eslint-disable-next-line no-control-regex -- terminal control sequences are what it removes
  /\u001b\][^\u0007\u001b\r\n]*(?:\u0007|\u001b\\)|\u001b\[[0-?]*[ -/]*[@-~]|\u001b[ -/]*[0-~]/g
/** Every control character except tab and line feed. */
// eslint-disable-next-line no-control-regex -- control characters are what it removes
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g

/** Without terminal control codes and surrounding space; over the limit, about its first third and its last two. */
export function changeNarrativeFailureText(raw: string): string {
  const text = raw.replace(TERMINAL_ESCAPES, '').replace(CONTROL_CHARACTERS, '').trim()
  if (text.length <= CHANGE_NARRATIVE_FAILURE_TEXT_MAX_CHARS) return text
  const kept = CHANGE_NARRATIVE_FAILURE_TEXT_MAX_CHARS - GAP.length
  const headChars = Math.floor(kept / 3)
  // Half of a surrogate pair is no character, and PostgreSQL would store another one in its place.
  const head = text.slice(0, headChars).replace(/[\ud800-\udbff]$/, '')
  const tail = text.slice(headChars - kept).replace(/^[\udc00-\udfff]/, '')
  return `${head}${GAP}${tail}`
}
