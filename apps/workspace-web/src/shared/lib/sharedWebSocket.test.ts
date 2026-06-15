import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { subscribeSharedWebSocket, __poolSize, __poolEntry, __resetPool } from './sharedWebSocket'

// Mock WebSocket — counts constructor calls so we can prove dedup.
class MockWS {
  static instances: MockWS[] = []
  readyState: number = WebSocket.CONNECTING
  url: string
  onopen: ((ev: Event) => void) | null = null
  onmessage: ((ev: MessageEvent) => void) | null = null
  onclose: ((ev: CloseEvent) => void) | null = null
  onerror: ((ev: Event) => void) | null = null
  constructor(url: string) {
    this.url = url
    MockWS.instances.push(this)
  }
  close(): void {
    this.readyState = WebSocket.CLOSED
    queueMicrotask(() => this.onclose?.({ code: 1000 } as CloseEvent))
  }
}

describe('sharedWebSocket pool', () => {
  let origWS: typeof WebSocket
  beforeEach(() => {
    __resetPool()
    MockWS.instances = []
    origWS = global.WebSocket
    // @ts-expect-error — mock
    global.WebSocket = MockWS
  })
  afterEach(() => {
    global.WebSocket = origWS
    MockWS.instances = []
  })

  it('N subscribers to the same URL open ONE socket', () => {
    const url = 'ws://localhost:3104/api/sandbox/events'
    const f1 = vi.fn()
    const f2 = vi.fn()
    const f3 = vi.fn()
    subscribeSharedWebSocket(url, f1)
    subscribeSharedWebSocket(url, f2)
    subscribeSharedWebSocket(url, f3)
    expect(MockWS.instances.length).toBe(1)
    expect(__poolEntry(url)?.listeners).toBe(3)
  })

  it('different URLs open different sockets', () => {
    subscribeSharedWebSocket('ws://a/events', vi.fn())
    subscribeSharedWebSocket('ws://b/events', vi.fn())
    expect(MockWS.instances.length).toBe(2)
    expect(__poolSize()).toBe(2)
  })

  it('fans frames to every subscriber', () => {
    const url = 'ws://x/events'
    const f1 = vi.fn()
    const f2 = vi.fn()
    subscribeSharedWebSocket(url, f1)
    subscribeSharedWebSocket(url, f2)
    const ws = MockWS.instances[0]
    ws.readyState = WebSocket.OPEN
    ws.onopen?.({} as Event)
    ws.onmessage?.({ data: JSON.stringify({ type: 'event', event: { id: 'a' } }) } as MessageEvent)
    expect(f1).toHaveBeenCalledWith({ type: 'event', event: { id: 'a' } })
    expect(f2).toHaveBeenCalledWith({ type: 'event', event: { id: 'a' } })
  })

  it('unsubscribe only closes the underlying socket when the LAST listener leaves', async () => {
    const url = 'ws://y/events'
    const unsub1 = subscribeSharedWebSocket(url, vi.fn())
    const unsub2 = subscribeSharedWebSocket(url, vi.fn())
    expect(MockWS.instances.length).toBe(1)
    expect(MockWS.instances[0].readyState).toBe(WebSocket.CONNECTING)
    unsub1()
    // Still 1 listener — socket stays open.
    expect(MockWS.instances[0].readyState).toBe(WebSocket.CONNECTING)
    expect(__poolEntry(url)?.listeners).toBe(1)
    unsub2()
    // No listeners — pool entry gone, socket closed.
    expect(__poolEntry(url)).toBeUndefined()
    expect(MockWS.instances[0].readyState).toBe(WebSocket.CLOSED)
  })

  it('connected listener fires the current state immediately on subscribe', () => {
    const url = 'ws://z/events'
    const c1: ((c: boolean) => void) & { mock?: unknown } = vi.fn()
    subscribeSharedWebSocket(url, vi.fn(), c1)
    // Just-subscribed; not yet open. Initial sync fires false.
    expect(c1).toHaveBeenCalledWith(false)
    // Now open the socket — should fan true.
    const ws = MockWS.instances[0]
    ws.readyState = WebSocket.OPEN
    ws.onopen?.({} as Event)
    expect(c1).toHaveBeenLastCalledWith(true)
    // A late subscriber should see true immediately.
    const c2 = vi.fn()
    subscribeSharedWebSocket(url, vi.fn(), c2)
    expect(c2).toHaveBeenCalledWith(true)
  })
})
