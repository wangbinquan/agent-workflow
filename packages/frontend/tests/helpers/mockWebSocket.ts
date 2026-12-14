import { vi } from 'vitest'

type WsListener = (event: unknown) => void

export class TestMockWebSocket {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSING = 2
  static readonly CLOSED = 3

  readonly url: string
  readyState: number = TestMockWebSocket.CONNECTING
  private readonly listeners = new Map<string, Set<WsListener>>()

  constructor(url: string | URL) {
    this.url = typeof url === 'string' ? url : url.toString()
  }

  addEventListener(type: string, listener: WsListener): void {
    let set = this.listeners.get(type)
    if (set === undefined) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add(listener)
  }

  removeEventListener(type: string, listener: WsListener): void {
    this.listeners.get(type)?.delete(listener)
  }

  send(_data: unknown): void {}

  close(code = 1000, reason = ''): void {
    if (this.readyState === TestMockWebSocket.CLOSED) return
    this.readyState = TestMockWebSocket.CLOSED
    this.dispatch('close', { code, reason })
  }

  emitOpen(): void {
    this.readyState = TestMockWebSocket.OPEN
    this.dispatch('open', {})
  }

  emitMessage(payload: unknown): void {
    const data = typeof payload === 'string' ? payload : JSON.stringify(payload)
    this.dispatch('message', { data })
  }

  emitClose(code = 1000, reason = ''): void {
    this.readyState = TestMockWebSocket.CLOSED
    this.dispatch('close', { code, reason })
  }

  emitError(error: unknown = new Event('error')): void {
    this.dispatch('error', error)
  }

  private dispatch(type: string, event: unknown): void {
    const set = this.listeners.get(type)
    if (set === undefined) return
    for (const listener of [...set]) {
      listener(event)
    }
  }
}

export interface InstalledMockWebSocket {
  readonly instances: TestMockWebSocket[]
  latest(): TestMockWebSocket | undefined
  emitOpen(socket?: TestMockWebSocket): void
  emitMessage(payload: unknown, socket?: TestMockWebSocket): void
  emitClose(code?: number, reason?: string, socket?: TestMockWebSocket): void
}

export function installMockWebSocket(options: { autoOpen?: boolean } = {}): InstalledMockWebSocket {
  const instances: TestMockWebSocket[] = []
  class ScopedMockWebSocket extends TestMockWebSocket {
    constructor(url: string | URL) {
      super(url)
      instances.push(this)
      if (options.autoOpen) {
        queueMicrotask(() => {
          if (this.readyState === TestMockWebSocket.CONNECTING) {
            this.emitOpen()
          }
        })
      }
    }
  }
  vi.stubGlobal('WebSocket', ScopedMockWebSocket)
  const target = (socket?: TestMockWebSocket) => socket ?? instances.at(-1)
  return {
    instances,
    latest: () => instances.at(-1),
    emitOpen: (socket) => target(socket)?.emitOpen(),
    emitMessage: (payload, socket) => target(socket)?.emitMessage(payload),
    emitClose: (code, reason, socket) => target(socket)?.emitClose(code, reason),
  }
}
