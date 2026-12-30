/**
 * UTF-8 byte length without `TextEncoder`/`Buffer`: this package runs in the browser and in the daemon, and its
 * tsconfig carries neither the DOM nor the Node lib. A surrogate pair counts once (4 bytes), as the operating system
 * counts it in arguments, environment variables and file names.
 */
export function utf8ByteLength(value: string): number {
  let bytes = 0
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code < 0x80) bytes += 1
    else if (code < 0x800) bytes += 2
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4
        i++
        continue
      }
      bytes += 3
    } else bytes += 3
  }
  return bytes
}
