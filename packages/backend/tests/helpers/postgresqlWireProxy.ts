// RFC-294 AC-16 / AC-17 — a TCP proxy between a PostgreSQL client and the test server.
//
// Why this file exists: "the server committed, but the caller never heard of it" and "the process died before this
// statement" are states of the connection, not of the code under test. A client that goes through the proxy — a runtime
// in the test process or a real process with its own environment — meets them at an exact statement, with no hook in
// production code.
import { connect, createServer, type AddressInfo, type Socket } from 'node:net'

/** What one connection does with the bytes that pass: `false` keeps them from the other side. */
export interface WireTap {
  toServer?(chunk: Buffer, cut: () => void): boolean
  toClient?(chunk: Buffer, cut: () => void): boolean
}

/** `tap` is asked once per connection. */
export async function startPostgresqlProxy(
  target: { readonly host: string; readonly port: number },
  tap: () => WireTap,
) {
  const sockets = new Set<Socket>()
  const server = createServer((client) => {
    const upstream = connect(target)
    const hooks = tap()
    sockets.add(client).add(upstream)
    const cut = () => {
      for (const socket of [client, upstream]) {
        socket.destroy()
        sockets.delete(socket)
      }
    }
    client.on('data', (chunk: Buffer) => {
      if (hooks.toServer?.(chunk, cut) ?? true) upstream.write(chunk)
    })
    upstream.on('data', (chunk: Buffer) => {
      if (hooks.toClient?.(chunk, cut) ?? true) client.write(chunk)
    })
    for (const socket of [client, upstream]) socket.on('close', cut).on('error', cut)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    /** `url` with the proxy in place of the server. */
    through(url: URL): string {
      const proxied = new URL(url)
      proxied.hostname = '127.0.0.1'
      proxied.port = String((server.address() as AddressInfo).port)
      return proxied.toString()
    },
    async close() {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

/**
 * Lets a client work until the statement that carries the last of `marks` (texts or parameters, met in this order over
 * all its connections). That statement never reaches the server: `reached` resolves and the client waits for its answer.
 */
export async function holdPostgresqlStatement(
  target: { readonly host: string; readonly port: number },
  marks: readonly string[],
) {
  let met = 0
  const { promise: reached, resolve: hold } = Promise.withResolvers<void>()
  const proxy = await startPostgresqlProxy(target, () => {
    let seen = Buffer.alloc(0)
    return {
      toServer(chunk) {
        seen = Buffer.concat([seen, chunk])
        while (met < marks.length) {
          const mark = Buffer.from(marks[met]!)
          const at = seen.indexOf(mark)
          if (at < 0) {
            // A mark may be split over two chunks.
            seen = seen.subarray(Math.max(0, seen.length - mark.length))
            break
          }
          met += 1
          seen = seen.subarray(at + mark.length)
        }
        if (met < marks.length) return true
        hold()
        return false
      },
    }
  })
  return { ...proxy, reached }
}
