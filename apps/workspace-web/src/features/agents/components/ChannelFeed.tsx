import { useChannelTimeline } from '../hooks/useChannelTimeline'
import { ChannelView, type ChannelViewProps } from './ChannelView'

// The live chat feed, isolated so the high-frequency streaming tick stays in THIS subtree.
//
// `useChannelTimeline` emits a RAF-coalesced `tick` (every activity event, incl. ~60Hz assistant
// deltas) plus a `structVersion`. When that hook lived at the top of the 641-line AgentMessagingLayout,
// every tick re-ran the WHOLE layout body — its ~15 useMemos, plus the board / channel-header / voice /
// sidebar siblings — for the full duration of every streamed reply (HIGH-1, docs/specs/
// WORKSPACE-WEB-PERFORMANCE.md). Owning the hook in this thin wrapper means a streamed reply
// re-renders only ChannelFeed → ChannelView → the one streaming MessageRow (via its `streamingTick`
// prop). React state updates re-render the owning fiber + descendants, never ancestors, so the layout
// is spared. ChannelFeed stays mounted across channel switches within the chat surface (so the hook's
// per-channel cursor map persists, same as before); it unmounts only when you leave chat for a virtual
// view (board/events/files), which is exactly when the old code passed `null` to tear the socket down.
type ChannelFeedProps = Omit<
  ChannelViewProps,
  'live' | 'bound' | 'pending' | 'limits' | 'liveTick' | 'structVersion'
> & {
  // The channel whose activity WS to subscribe. `null` keeps the hook inert (no socket).
  channelId: string | null
}

export function ChannelFeed({ channelId, ...viewProps }: ChannelFeedProps) {
  // `messages` (a ChannelView prop) doubles as the timeline's bind source — it reconciles streaming
  // traces onto the committed messages. `[]` for the agentIds arg: member set is no longer used for
  // socket lifecycle (the channel WS multiplexes all members server-side).
  const { live, bound, pending, limits, tick: liveTick, structVersion } = useChannelTimeline(
    channelId,
    [],
    viewProps.messages,
  )
  return (
    <ChannelView
      {...viewProps}
      live={live}
      bound={bound}
      pending={pending}
      limits={limits}
      liveTick={liveTick}
      structVersion={structVersion}
    />
  )
}
