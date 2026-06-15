import { describe, it, expect } from 'vitest'
import { bumpThreadSummary, mergeChatMessage, mergeSystemMessage, overlayWidget } from './channelMerge'
import type { ChatMessage, ChannelMessage, SystemMessage } from '../types'

function chat(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: overrides.id ?? 'm1',
    channelId: 'general',
    from: 'alice',
    mentions: [],
    content: 'hello',
    timestamp: '2026-01-01T00:00:00Z',
    ...overrides,
  }
}

function system(overrides: Partial<SystemMessage> = {}): SystemMessage {
  return {
    kind: 'system',
    id: overrides.id ?? 's1',
    channelId: 'general',
    timestamp: '2026-01-01T00:00:00Z',
    event: 'channel_created',
    actorId: 'alice',
    ...overrides,
  } as SystemMessage
}

describe('mergeSystemMessage', () => {
  it('appends a new system message', () => {
    const out = mergeSystemMessage([], system({ id: 's1' }))
    expect(out).toHaveLength(1)
    expect(out[0].id).toBe('s1')
  })

  it('dedupes by id', () => {
    const list: ChannelMessage[] = [system({ id: 's1' })]
    const out = mergeSystemMessage(list, system({ id: 's1' }))
    expect(out).toHaveLength(1)
    expect(out).toBe(list) // same reference — no allocation when dup
  })
})

describe('mergeChatMessage', () => {
  it('appends a fresh message', () => {
    const out = mergeChatMessage([], chat({ id: 'm1' }))
    expect(out).toHaveLength(1)
  })

  it('dedupes by id', () => {
    const list: ChannelMessage[] = [chat({ id: 'm1' })]
    const out = mergeChatMessage(list, chat({ id: 'm1', content: 'updated' }))
    expect(out).toHaveLength(1)
    expect(out[0]).toEqual(list[0])
  })

  it('reconciles an optimistic temp by clientId', () => {
    const temp = chat({ id: 'temp-x', clientId: 'cid-1', pending: true, content: 'hi' })
    const list: ChannelMessage[] = [temp]
    const server = chat({ id: 'srv-1', clientId: 'cid-1', content: 'hi' })
    const out = mergeChatMessage(list, server)
    expect(out).toHaveLength(1)
    expect(out[0].id).toBe('srv-1')
    expect((out[0] as ChatMessage).pending).toBeUndefined()
  })

  it('reconciles an optimistic temp by from+content fallback when clientId missing', () => {
    const temp = chat({ id: 'temp-x', pending: true, from: 'alice', content: 'hi' })
    const list: ChannelMessage[] = [temp]
    const server = chat({ id: 'srv-1', from: 'alice', content: 'hi' })
    const out = mergeChatMessage(list, server)
    expect(out).toHaveLength(1)
    expect(out[0].id).toBe('srv-1')
  })

  it('does NOT reconcile against non-pending messages with the same from+content', () => {
    const existing = chat({ id: 'old-1', from: 'alice', content: 'hi' })
    const list: ChannelMessage[] = [existing]
    const fresh = chat({ id: 'new-1', from: 'alice', content: 'hi' })
    const out = mergeChatMessage(list, fresh)
    expect(out).toHaveLength(2)
  })

  it('does NOT clone an already-committed id onto a different pending temp (duplicate-key guard)', () => {
    // Operator sent two identical-content messages: the first is already committed (id 'srv-1'),
    // the second is still a pending temp with the same author+content. A redelivery / broadcast echo
    // of the first must be deduped by id, NOT reconciled against the second's temp — otherwise both
    // slots hold id 'srv-1' and the virtualizer sees two children with the same key.
    const committed = chat({ id: 'srv-1', from: 'alice', content: 'hi' })
    const pendingTwin = chat({ id: 'temp-2', clientId: 'cid-2', pending: true, from: 'alice', content: 'hi' })
    const list: ChannelMessage[] = [committed, pendingTwin]
    const out = mergeChatMessage(list, chat({ id: 'srv-1', from: 'alice', content: 'hi' }))
    expect(out).toBe(list) // pure redelivery → same ref, no clone
    expect(out.filter((m) => m.id === 'srv-1')).toHaveLength(1)
    expect((out[1] as ChatMessage).pending).toBe(true) // the second send's temp is left intact
  })

  it('skips system rows when looking for an optimistic temp', () => {
    const list: ChannelMessage[] = [system({ id: 's1' }), chat({ id: 'temp', clientId: 'c', pending: true })]
    const out = mergeChatMessage(list, chat({ id: 'srv', clientId: 'c' }))
    expect(out).toHaveLength(2)
    expect(out[0].id).toBe('s1')
    expect(out[1].id).toBe('srv')
  })

  // MESSAGE-CORRECTION-SPEC — central safety claim: a correction is a NORMAL appended message
  // carrying `correctsId`. It must merge/reconcile EXACTLY like any message (no special handling,
  // no live-patch of the original). These lock that — if someone adds branchy correction logic to
  // the merge path, these break.
  it('appends a correction message (correctsId) like any normal message, preserving the back-pointer', () => {
    const list: ChannelMessage[] = [chat({ id: 'orig' })]
    const out = mergeChatMessage(list, chat({ id: 'corr', correctsId: 'orig', content: 'fixed' }))
    expect(out).toHaveLength(2)
    expect((out[1] as ChatMessage).correctsId).toBe('orig')
    // the original is untouched — no live-patch
    expect(out[0]).toEqual(list[0])
  })

  it('reconciles an optimistic correction temp by clientId, carrying correctsId through', () => {
    const temp = chat({ id: 'temp-c', clientId: 'cc', pending: true, correctsId: 'orig', content: 'fixed' })
    const out = mergeChatMessage([temp], chat({ id: 'srv-c', clientId: 'cc', correctsId: 'orig', content: 'fixed' }))
    expect(out).toHaveLength(1)
    expect(out[0].id).toBe('srv-c')
    expect((out[0] as ChatMessage).correctsId).toBe('orig')
  })
})

describe('overlayWidget (W-5 living-widget liveness)', () => {
  const seed = (id: string, version = 1) => ({ schema: 'nomik.widget.v1', source: { app: 'x' }, id, blocks: [{ kind: 'text', text: `v${version}` }] })

  it('replaces ONLY the widget on the message hosting that widget id', () => {
    const host = chat({ id: 'm1', content: 'keep me', widget: seed('w-1', 1) })
    const out = overlayWidget([host], 'w-1', seed('w-1', 2))
    const updated = out[0] as ChatMessage
    expect((updated.widget as { blocks: { text: string }[] }).blocks[0].text).toBe('v2')
    // durable fields untouched — id / position / content preserved, message never rewritten
    expect(updated.id).toBe('m1')
    expect(updated.content).toBe('keep me')
  })

  it('matches by WIDGET id, not message id', () => {
    const list: ChannelMessage[] = [chat({ id: 'msg-abc', widget: seed('w-1', 1) })]
    const byMsgId = overlayWidget(list, 'msg-abc', seed('x', 9))
    expect(byMsgId).toBe(list) // keyed on widget id, not message id → no match, same ref
    const byWidgetId = overlayWidget(list, 'w-1', seed('w-1', 2))
    expect((byWidgetId[0] as ChatMessage).widget).toEqual(seed('w-1', 2))
  })

  it('is a no-op (same reference) when no message hosts the id', () => {
    const list: ChannelMessage[] = [chat({ id: 'm1', widget: seed('w-1') }), system({ id: 's1' })]
    const out = overlayWidget(list, 'w-unknown', seed('w-unknown'))
    expect(out).toBe(list) // referential equality → no re-render
  })

  it('leaves system rows and non-hosting rows untouched (referential equality)', () => {
    const sys = system({ id: 's1' })
    const other = chat({ id: 'm-other', widget: seed('w-2') })
    const host = chat({ id: 'm-host', widget: seed('w-1', 1) })
    const out = overlayWidget([sys, other, host], 'w-1', seed('w-1', 2))
    expect(out[0]).toBe(sys)
    expect(out[1]).toBe(other)
    expect((out[2] as ChatMessage).widget).toEqual(seed('w-1', 2))
  })

  it('ignores messages with no widget / no widget id', () => {
    const list: ChannelMessage[] = [chat({ id: 'm1', content: 'no widget' })]
    const out = overlayWidget(list, 'w-1', seed('w-1', 2))
    expect(out).toBe(list) // no host → same ref
    expect((out[0] as ChatMessage).widget).toBeUndefined()
  })
})

describe('bumpThreadSummary', () => {
  it('bumps replyCount and appends a unique replyUser', () => {
    const root = chat({ id: 'r1', threadSummary: { rootId: 'r1', replyCount: 1, replyUsers: ['alice'] } })
    const out = bumpThreadSummary([root], 'r1', { from: 'bob', timestamp: '2026-01-02T00:00:00Z' })
    const updated = out[0] as ChatMessage
    expect(updated.threadSummary?.replyCount).toBe(2)
    expect(updated.threadSummary?.replyUsers).toEqual(['alice', 'bob'])
    expect(updated.threadSummary?.lastReplyAt).toBe('2026-01-02T00:00:00Z')
  })

  it('does NOT duplicate an existing replyUser', () => {
    const root = chat({ id: 'r1', threadSummary: { rootId: 'r1', replyCount: 1, replyUsers: ['alice'] } })
    const out = bumpThreadSummary([root], 'r1', { from: 'alice', timestamp: '2026-01-02T00:00:00Z' })
    const updated = out[0] as ChatMessage
    expect(updated.threadSummary?.replyCount).toBe(2) // still bumps
    expect(updated.threadSummary?.replyUsers).toEqual(['alice']) // but doesn't double the user
  })

  it('initializes threadSummary if absent', () => {
    const root = chat({ id: 'r1' })
    const out = bumpThreadSummary([root], 'r1', { from: 'bob', timestamp: '2026-01-02T00:00:00Z' })
    const updated = out[0] as ChatMessage
    expect(updated.threadSummary).toEqual({
      rootId: 'r1',
      replyCount: 1,
      replyUsers: ['bob'],
      lastReplyAt: '2026-01-02T00:00:00Z',
    })
  })

  it('leaves non-matching messages untouched', () => {
    const other = chat({ id: 'r2' })
    const root = chat({ id: 'r1' })
    const out = bumpThreadSummary([other, root], 'r1', { from: 'bob', timestamp: 't' })
    expect(out[0]).toBe(other) // referential equality preserved for unaffected rows
    expect((out[1] as ChatMessage).threadSummary?.replyCount).toBe(1)
  })

  it('does not bump a system row even if its id matches', () => {
    const sys = system({ id: 'r1' })
    const out = bumpThreadSummary([sys], 'r1', { from: 'bob', timestamp: 't' })
    expect(out[0]).toBe(sys)
  })
})
