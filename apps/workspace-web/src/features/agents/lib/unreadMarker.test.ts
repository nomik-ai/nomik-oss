import { describe, it, expect } from 'vitest'
import { firstUnreadIdAt, isUnread, latestSeenTime, unreadCount } from './unreadMarker'
import type { ChannelMessage } from '../types'

const ME = 'op-1'
const T = (s: number) => new Date(s * 1000).toISOString() // seconds → ISO, for readable fixtures

const chat = (id: string, sec: number, extra: Partial<ChannelMessage> = {}): ChannelMessage =>
  ({ kind: 'chat', id, channelId: 'c', from: 'agent-1', content: id, timestamp: T(sec), mentions: [], ...extra }) as ChannelMessage

const own = (id: string, sec: number): ChannelMessage => chat(id, sec, { from: ME })
const sys = (id: string, sec: number): ChannelMessage =>
  ({ kind: 'system', id, channelId: 'c', event: 'member_joined', actorId: 'a', timestamp: T(sec) }) as unknown as ChannelMessage
const threadReply = (id: string, sec: number): ChannelMessage => chat(id, sec, { threadRootId: 'root', broadcast: false })

describe('isUnread', () => {
  it('is false without an anchor', () => {
    expect(isUnread(chat('m', 5), undefined, ME)).toBe(false)
  })

  it('is true for an other-author message after the anchor', () => {
    expect(isUnread(chat('m', 5), 4000, ME)).toBe(true) // 5000ms > 4000
    expect(isUnread(chat('m', 5), 6000, ME)).toBe(false)
  })

  it('never flags the viewer’s own message as unread', () => {
    expect(isUnread(own('m', 5), 4000, ME)).toBe(false)
  })

  it('ignores system rows and in-thread replies', () => {
    expect(isUnread(sys('s', 5), 4000, ME)).toBe(false)
    expect(isUnread(threadReply('r', 5), 4000, ME)).toBe(false)
  })

  it('counts a live message (timestamp present, no seq)', () => {
    expect(isUnread(chat('live', 9), 4000, ME)).toBe(true)
  })

  // next-UX P1 (S7) — a scoped message you can't see (server-redacted placeholder) is never unread.
  it('never flags a scoped message addressed to someone else', () => {
    const hidden = chat('h', 5, { audience: { mode: 'scoped', visibleTo: ['p-alice'], reason: 'r' } })
    expect(isUnread(hidden, 4000, ME)).toBe(false)
  })
  it('still flags a scoped message addressed to the viewer', () => {
    const mine = chat('m', 5, { audience: { mode: 'scoped', visibleTo: [ME], reason: 'r' } })
    expect(isUnread(mine, 4000, ME)).toBe(true)
  })
})

describe('latestSeenTime', () => {
  it('is undefined when there are no visible messages', () => {
    expect(latestSeenTime([sys('s', 5), threadReply('r', 6)])).toBeUndefined()
  })

  it('returns the newest channel-visible message time (incl. own)', () => {
    expect(latestSeenTime([chat('a', 3), own('b', 7), threadReply('r', 9)])).toBe(7000)
  })
})

describe('firstUnreadIdAt', () => {
  it('returns the earliest-by-time unread (other-author) message id', () => {
    const msgs = [chat('a', 2), chat('d', 8), chat('b', 5), own('c', 6)]
    expect(firstUnreadIdAt(msgs, 4000, ME)).toBe('b') // b(5s) is the earliest unread; a(2s) is read
  })

  it('is null when caught up or never-visited', () => {
    expect(firstUnreadIdAt([chat('a', 2)], 9000, ME)).toBeNull()
    expect(firstUnreadIdAt([chat('a', 2)], undefined, ME)).toBeNull()
  })

  it('skips own messages and in-thread replies as the boundary', () => {
    expect(firstUnreadIdAt([own('mine', 5), threadReply('r', 6), chat('real', 7)], 4000, ME)).toBe('real')
  })
})

describe('unreadCount', () => {
  it('counts only other-author, channel-visible messages after the anchor', () => {
    const msgs = [chat('a', 2), chat('b', 5), own('c', 6), threadReply('r', 7), chat('d', 8)]
    expect(unreadCount(msgs, 4000, ME)).toBe(2) // b(5s) and d(8s); own + reply excluded
  })

  it('is 0 with no anchor', () => {
    expect(unreadCount([chat('a', 9)], undefined, ME)).toBe(0)
  })
})
