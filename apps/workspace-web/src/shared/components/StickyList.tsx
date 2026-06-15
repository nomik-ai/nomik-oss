import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ReactElement, type ReactNode, type Ref } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { ArrowDown } from 'lucide-react'
import { cn, Spinner, Icon } from '@nomik/ui'
import { readScrollPosition, writeScrollPosition } from '@/shared/lib/scrollPositionCache'

export interface StickyListHandle {
  scrollToBottom: () => void
}

export interface StickyListProps<T> {
  data: T[]
  itemContent: (index: number, item: T) => ReactNode
  computeItemKey?: (index: number, item: T) => string | number
  // Per-item height estimate (px) for rows not yet measured. Without it every new row enters at
  // the flat 96px default; small rows (dividers, system lines, "thinking…" placeholders) then
  // measure ~70px shorter one frame later, shrinking the total height — which the browser answers
  // by clamping scrollTop while pinned (a visible upward yank per appended row). Estimating near
  // the real height per row TYPE keeps the post-measure correction within a few px.
  estimateItemSize?: (item: T, index: number) => number
  // Bump when existing rows grow in place (e.g. a live trace gaining lines) so the list re-sticks
  // even though no new item was appended.
  growthSignature?: number
  // Master enable for auto-stick (e.g. an event console's follow/pause). Default true.
  follow?: boolean
  // When >= 0, scroll this item into view (centered) and pause auto-stick (deep link).
  focusIndex?: number
  pillLabel?: string
  className?: string
  // Reverse-infinite-scroll: fired when the user scrolls near the top (load older). The consumer
  // PREPENDS older items to `data`; we preserve the viewport so it doesn't jump.
  onReachStart?: () => void
  // Show a spinner at the top while older items are being fetched (and suppress re-firing).
  loadingOlder?: boolean
  // Opt-in scroll-position memory. When provided, mount restores the last-
  // known scrollTop for this key (overriding auto-stick), and scroll events
  // persist the position so a refresh / channel re-visit lands where the
  // user left off. Empty/unset = old behavior (always start at bottom).
  storageKey?: string
  // When this value changes, the list resets its scroll-state bookkeeping
  // (didInit/stick/last-top/last-height/prev-first-key) so the next data
  // render lands at the saved position (or the bottom) like a fresh mount
  // would — WITHOUT the cost of re-creating the virtualizer + measurement
  // cache. Pass the channel/thread id here when the parent removes its
  // `key=channel.id` remount.
  resetKey?: string
  // Bottom padding (px) reserved inside the scroller so a composer floating over
  // the transcript doesn't cover the latest message. 0 = no reserve.
  bottomInset?: number
  // Fired when the "pinned to the bottom" state flips — drives the unread marker's "advance while at
  // the bottom, freeze when scrolled up" behaviour in the consumer.
  onAtBottomChange?: (atBottom: boolean) => void
  // Count shown on the "jump to latest" pill (e.g. unread-below). 0/undefined → the plain pillLabel.
  pillCount?: number
  // One-shot landing target for the FIRST data render: the computeItemKey of the row to land on (e.g.
  // the "New messages" divider's 'unread'). Resolved against THIS list's own `data` so the index can
  // never mismatch what's rendered, and if the row isn't present yet (deferred-items lag) the landing
  // WAITS rather than falling through to the bottom. Undefined → land at the bottom as before.
  landingKey?: string
  // Gate the initial landing on the consumer's data being settled (e.g. the channel's own fresh page
  // is in, not a keepPreviousData/stale placeholder). `false` defers landing; `undefined` = always
  // ready (other consumers keep landing on first data). Prevents landing on the wrong page.
  landingReady?: boolean
}

// A VIRTUALIZED, auto-sticking list with reverse-infinite-scroll + a "jump to latest" pill. Shared by
// the chat transcript and the event trace so the scroll behavior lives in exactly one place.
//
// Rendering uses @tanstack/react-virtual (React-19-stable; react-virtuoso crashed under React 19).
// Dynamic row heights are measured via `measureElement`. Three behaviors are layered on top:
//   • auto-stick: stay pinned to the bottom on growth, unless the user scrolled up;
//   • prepend-preservation: when older items are loaded at the front, keep the viewport on the same
//     content by adding the grown height to scrollTop (so scroll-up paging never jumps);
//   • load-older: fire `onReachStart` when near the top.
function StickyListInner<T>(
  {
    data,
    itemContent,
    computeItemKey,
    growthSignature = 0,
    follow = true,
    focusIndex = -1,
    pillLabel = 'Latest',
    className,
    onReachStart,
    loadingOlder = false,
    storageKey,
    resetKey,
    bottomInset = 0,
    onAtBottomChange,
    pillCount = 0,
    landingKey,
    landingReady,
    estimateItemSize,
  }: StickyListProps<T>,
  ref: Ref<StickyListHandle>
) {
  const scrollerRef = useRef<HTMLDivElement>(null)
  const sizerRef = useRef<HTMLDivElement>(null) // the total-height spacer; its growth = rows finishing measurement
  const stickRef = useRef(true) // auto-stick unless the user scrolled up themselves
  const lastTopRef = useRef(0) // last seen scrollTop, to tell a real upward gesture from content settling
  const lastHeightRef = useRef(0) // last seen scrollHeight, to tell a user scroll from a reflow-driven clamp
  const didInitRef = useRef(false)
  const glideRafRef = useRef<number | null>(null) // active smooth-follow animation frame, if any
  const reduceMotionRef = useRef(false)
  const atBottomRef = useRef(true) // last reported at-bottom state, to fire onAtBottomChange only on flips
  const onAtBottomRef = useRef(onAtBottomChange)
  onAtBottomRef.current = onAtBottomChange
  // Prepend-preservation bookkeeping — hoisted up alongside the other scroll
  // refs so the `resetKey` effect below can clear them in one place when the
  // channel changes (the lower useLayoutEffect that USES these refs is
  // unchanged; only the declarations moved).
  const prevFirstKeyRef = useRef<string | null>(null)
  const prevHeightRef = useRef(0)
  const [atBottom, setAtBottom] = useState(true)
  // Divider-landing visibility gate: while we converge scrollTop onto the "New messages" divider over
  // several post-paint frames (rows measure shorter/taller than the 96px estimate), the content is
  // HIDDEN and revealed only once placed — so the reader sees the divider already in position instead
  // of the list visibly hunting for it (the down→divider→… "dance"). `landToken` invalidates an
  // in-flight landing if the channel (resetKey) changes mid-converge.
  //
  // The hide is IMPERATIVE (opacity on the sizer ref), not React state, on purpose: a state setter is
  // async, so the converge scroll could run a frame BEFORE the opacity:0 paints → the scroll becomes
  // visible. Setting opacity directly is synchronous, guaranteeing the content is hidden before any
  // scroll. A safety timer always reveals so it can never get stuck blank.
  const landTokenRef = useRef(0)
  const revealTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // `landing` drives the secondary gates (overflow-hidden so the scrollbar thumb doesn't hunt, and
  // hiding the jump pill) — a frame of lag there is harmless. The opacity hide is done IMPERATIVELY
  // (race-free) in the same calls.
  const [landing, setLanding] = useState(true)
  const revealContent = useCallback(() => {
    const s = sizerRef.current; if (s) s.style.opacity = '1'
    setLanding(false)
    if (revealTimerRef.current) { clearTimeout(revealTimerRef.current); revealTimerRef.current = null }
  }, [])
  const hideContent = useCallback(() => {
    const s = sizerRef.current; if (s) s.style.opacity = '0'
    setLanding(true)
    if (revealTimerRef.current) clearTimeout(revealTimerRef.current)
    revealTimerRef.current = setTimeout(revealContent, 1200) // never stay hidden
  }, [revealContent])
  // False until the initial landing (divider / saved / bottom) has positioned the view for this
  // channel. The smooth follow-glide is gated on this so it NEVER animates a scroll-down on entry/
  // switch — it only eases in LIVE messages that arrive after you've landed. Without the gate, the
  // glide could fire during the fresh-mount measurement (stickRef still at its default) and drag the
  // viewport to the bottom past the unread divider (the "switch into a DM and it auto-scrolls down,
  // pill flashes" glitch). Reset on resetKey (channel change).
  const enteredRef = useRef(false)

  const keyFor = (i: number) => (computeItemKey ? String(computeItemKey(i, data[i])) : String(i))

  // ── Entrance motion (T5 rise-in) ─────────────────────────────────────────
  // A row APPENDED while the operator is watching eases in (the sanctioned list-reveal motion,
  // --animate-rise-in) instead of popping fully-formed into the transcript. The bookkeeping decides
  // PER KEY, at the data level — not at mount — so the three "new DOM node but not new content"
  // cases stay still: the initial page (decided before `entered`), load-older prepends (keys landing
  // ABOVE the previous first row), and virtualization re-mounts while scrolling (key already
  // decided). The decision is a timestamp so a freshly-entered row that scrolls out and back within
  // the window doesn't replay its animation: the class applies only near the decision time
  // (the animation itself finishes in 220ms; the wider window just absorbs re-renders).
  // `0` = decided, never animate. Cleared render-time on resetKey so a channel switch decides its
  // first page cold (the clearing layout effect below runs AFTER this render pass — too late).
  const enterDecidedRef = useRef<Map<string, number>>(new Map())
  const enterResetRef = useRef<string | undefined>(resetKey)
  useMemo(() => {
    if (enterResetRef.current !== resetKey) {
      enterResetRef.current = resetKey
      enterDecidedRef.current.clear()
      enteredRef.current = false // the resetKey layout effect re-asserts this post-render; render-time here so THIS pass decides cold
    }
    const decided = enterDecidedRef.current
    // Keys at indices before the previous first key are load-older prepends — never animate them.
    const prevFirst = prevFirstKeyRef.current
    let prevFirstIdx = -1
    if (prevFirst) {
      for (let i = 0; i < data.length; i++) {
        if ((computeItemKey ? String(computeItemKey(i, data[i])) : String(i)) === prevFirst) { prevFirstIdx = i; break }
      }
    }
    const now = Date.now()
    for (let i = 0; i < data.length; i++) {
      const k = computeItemKey ? String(computeItemKey(i, data[i])) : String(i)
      if (decided.has(k)) continue
      const entering = enteredRef.current && !(prevFirstIdx !== -1 && i < prevFirstIdx)
      decided.set(k, entering ? now : 0)
    }
  }, [data, resetKey, computeItemKey])
  const enterClassFor = (key: string): string | undefined => {
    const t = enterDecidedRef.current.get(key)
    return t !== undefined && t > 0 && Date.now() - t < 1500 ? 'animate-rise-in motion-reduce:animate-none' : undefined
  }

  // The index of the one-shot landing row (e.g. the "New messages" divider), resolved from THIS list's
  // own `data` by its computeItemKey — so the landing index can never disagree with what's rendered.
  // -1 when no landingKey is set or the row isn't present yet (deferred-items lag); the init effect
  // waits in that case rather than landing at the bottom. Inlined key compute (not keyFor) so the deps
  // are exhaustive.
  const landIdx = useMemo(() => {
    if (!landingKey) return -1
    for (let i = 0; i < data.length; i++) {
      const k = computeItemKey ? String(computeItemKey(i, data[i])) : String(i)
      if (k === landingKey) return i
    }
    return -1
  }, [data, landingKey, computeItemKey])

  const virt = useVirtualizer({
    count: data.length,
    getScrollElement: () => scrollerRef.current,
    // Estimate near a real row so the first scroll-to-bottom lands close to the true bottom; a low
    // estimate undershoots and triggers a long re-snap/measure cascade (each window re-parses markdown).
    // Consumers refine per row type via estimateItemSize (see the prop comment for why it matters).
    estimateSize: (i) => estimateItemSize?.(data[i], i) ?? 96,
    overscan: 6, // enough to cover a fast flick without parsing a large off-screen batch on first paint
    getItemKey: (i) => keyFor(i),
  })

  // Snap to the true bottom; repeat next frame to catch a last row still measuring/growing.
  const scrollToBottom = () => {
    const el = scrollerRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
    requestAnimationFrame(() => { const e = scrollerRef.current; if (e) e.scrollTop = e.scrollHeight })
  }

  const stopGlide = () => { if (glideRafRef.current !== null) { cancelAnimationFrame(glideRafRef.current); glideRafRef.current = null } }

  // Smooth follow used while pinned and content grows (a new reply, or streaming tokens). An
  // exponential glide that RETARGETS the live bottom every frame — so it stays glued through a burst
  // or a stream instead of restarting a fixed tween per insert (the jolt) — with NO overshoot (T5:
  // motion is calm, never bouncy). Reduced motion, or the user scrolling up, collapses it to an
  // instant snap / a clean stop. The measurement ResizeObserver below defers to this while it runs,
  // so the two never fight over scrollTop.
  const glideToBottom = () => {
    const el = scrollerRef.current
    if (!el) return
    if (reduceMotionRef.current) { el.scrollTop = el.scrollHeight; requestAnimationFrame(() => { const e = scrollerRef.current; if (e) e.scrollTop = e.scrollHeight }); return }
    if (glideRafRef.current !== null) return // already gliding — it retargets each frame
    const step = () => {
      const e = scrollerRef.current
      if (!e || !stickRef.current) { glideRafRef.current = null; return } // user broke away → stop
      const target = e.scrollHeight - e.clientHeight
      const dist = target - e.scrollTop
      if (dist <= 1) { e.scrollTop = target; glideRafRef.current = null; return }
      e.scrollTop += Math.max(1, dist * 0.25) // ease toward bottom; ≥1px/frame so we always converge
      glideRafRef.current = requestAnimationFrame(step)
    }
    glideRafRef.current = requestAnimationFrame(step)
  }

  // Honor prefers-reduced-motion (instant scroll instead of the glide) and stop any glide on unmount.
  useEffect(() => {
    if (typeof window !== 'undefined' && window.matchMedia) {
      const mq = window.matchMedia('(prefers-reduced-motion: reduce)')
      const apply = () => { reduceMotionRef.current = mq.matches }
      apply()
      mq.addEventListener?.('change', apply)
      return () => { mq.removeEventListener?.('change', apply); stopGlide() }
    }
    return () => stopGlide()
  }, [])

  useImperativeHandle(ref, () => ({ scrollToBottom: () => { stickRef.current = true; stopGlide(); scrollToBottom() } }))

  // Reset all scroll-state bookkeeping when the channel/thread (resetKey) changes, so the next data
  // render behaves like a fresh mount — without tearing down the virtualizer + measurement cache. This
  // is a LAYOUT effect so `hideContent()` applies opacity:0 BEFORE the browser paints the new channel:
  // when the list doesn't remount (DM→DM, both cached), the scroller keeps the previous channel's
  // scrollTop and a useEffect-timed hide would let one frame of the new content at that wrong position
  // paint, then jump to the divider (the visible "DM→DM glitch"). Pre-paint hide removes that frame.
  useLayoutEffect(() => {
    didInitRef.current = false
    stickRef.current = true
    lastTopRef.current = 0
    lastHeightRef.current = 0
    prevFirstKeyRef.current = null
    prevHeightRef.current = 0
    landTokenRef.current++ // invalidate any in-flight divider landing from the previous channel
    hideContent()          // hide until the landing effect places + reveals
    enteredRef.current = false // re-arm: suppress the follow-glide until this channel has landed
  }, [resetKey, hideContent])

  // Reveal + clear the safety timer on unmount.
  useEffect(() => () => { if (revealTimerRef.current) clearTimeout(revealTimerRef.current) }, [])

  // Land at the bottom once data first loads; re-arm when it empties (e.g. switching channel/trace).
  // If storageKey points at a saved position, restore that instead of jumping to the bottom — pauses
  // auto-stick so a fresh stream of messages doesn't drag the viewport back to the floor.
  useEffect(() => {
    if (data.length === 0) { didInitRef.current = false; revealContent(); return } // nothing to land — reveal
    if (focusIndex >= 0) { revealContent(); return } // deep-link owns the position — show it
    // Already landed: do NOT reveal here. This effect re-runs while the divider converge is still in
    // flight (data/landIdx deps tick), and revealing mid-converge un-hides the scroll hunt — the
    // "DM→DM jump". The converge (and the saved/bottom branches) each reveal themselves when done.
    if (didInitRef.current) return
    if (landingReady === false) return // wait for the consumer's own settled data before landing
    const saved = storageKey ? readScrollPosition(storageKey) : undefined
    const hasSaved = saved !== undefined && saved >= 0
    // `landIdx` is resolved (above) from THIS list's own data, so index and data can never disagree.
    // When a landing IS expected but the row isn't rendered yet (deferred items lag a frame behind the
    // live items), WAIT: don't consume the one-shot to land at the bottom and strand the divider above
    // the fold. This effect re-runs as `landIdx` resolves, so it lands the moment the row appears. A
    // saved scroll position takes precedence (restore where you left off).
    if (!hasSaved && landingKey && landIdx < 0) return
    didInitRef.current = true
    // Report the real at-bottom state once landed (a short list never fires a scroll event, so the
    // consumer's marker would otherwise never learn it's caught up).
    const reportAtBottom = () => {
      const el = scrollerRef.current
      if (!el) return
      const b = el.scrollHeight - el.scrollTop - el.clientHeight < 120
      setAtBottom(b)
      if (b !== atBottomRef.current) { atBottomRef.current = b; onAtBottomRef.current?.(b) }
    }
    if (hasSaved) {
      requestAnimationFrame(() => {
        const el = scrollerRef.current
        if (!el) { revealContent(); return }
        el.scrollTop = saved as number
        stickRef.current = false
        reportAtBottom()
        enteredRef.current = true
        revealContent()
      })
    } else if (landIdx >= 0) {
      // Land with the "New messages" divider ~4/5 down the viewport (not at the bottom) and pause
      // auto-stick: the already-read context fills the top ~4/5 so the reader re-orients, and the new
      // run starts in the lower fifth (Slack model). We position by the divider row's REAL measured
      // rect each frame, not a blind "scroll to top then offset" — virtualized rows measure after
      // paint and can run SHORTER than the 96px estimate (single-line messages), which shrinks the
      // total height mid-landing and clamps a blind offset to the bottom (the "lost the New-messages
      // position" / DM glitch). Re-asserting against the live rect converges no matter which way the
      // heights move. Runs with content HIDDEN (hideContent — synchronous, set BEFORE the first
      // converge scroll so no scroll frame is ever visible) and reveals once placed, so the reader
      // never sees the list hunt for the divider.
      const TARGET_FROM_TOP = 0.78 // divider's top sits ~4/5 down; read context fills above it
      stickRef.current = false
      const token = ++landTokenRef.current
      hideContent() // SYNC hide before any scroll — the converge below is invisible
      let tries = 0
      let stable = 0
      const land = () => {
        if (token !== landTokenRef.current) return // a newer landing / channel switch took over
        const el = scrollerRef.current
        if (!el) { revealContent(); return }
        const row = el.querySelector(`[data-index="${landIdx}"]`)
        if (!row) {
          // Divider not in the rendered window yet — page toward it, then re-measure next frame.
          virt.scrollToIndex(landIdx, { align: 'center' })
          if (++tries < 30) { requestAnimationFrame(land); return }
          reportAtBottom(); revealContent(); enteredRef.current = true; return
        }
        const rowTop = row.getBoundingClientRect().top - el.getBoundingClientRect().top
        const delta = rowTop - el.clientHeight * TARGET_FROM_TOP // >0 → divider too low, scroll down
        el.scrollTop = Math.max(0, el.scrollTop + delta)
        stable = Math.abs(delta) <= 2 ? stable + 1 : 0 // converged once the divider holds at the target
        if (stable < 2 && ++tries < 30) { requestAnimationFrame(land); return }
        reportAtBottom()
        revealContent() // reveal — divider now correctly placed
        enteredRef.current = true // entry done — the follow-glide may now ease in live messages
      }
      requestAnimationFrame(land)
    } else {
      // Caught up → land at the BOTTOM, but converge-while-hidden just like the divider: rows measure
      // shorter/taller than the 96px estimate after paint, so the total height (and thus the true
      // bottom) keeps moving for a few frames. Revealing after a single scrollToBottom lets that
      // re-snap show as a down→up jiggle (the caught-up DM→DM "dance"). Re-assert to the bottom until
      // the height holds still, hidden, then reveal at the settled bottom.
      hideContent()
      const token = ++landTokenRef.current
      let tries = 0
      let lastH = -1
      let stable = 0
      const land = () => {
        if (token !== landTokenRef.current) return
        const el = scrollerRef.current
        if (!el) { revealContent(); return }
        el.scrollTop = el.scrollHeight
        stable = Math.abs(el.scrollHeight - lastH) <= 1 ? stable + 1 : 0
        lastH = el.scrollHeight
        if (stable < 2 && ++tries < 30) { requestAnimationFrame(land); return }
        reportAtBottom()
        enteredRef.current = true
        revealContent()
      }
      requestAnimationFrame(land)
    }
  }, [data.length, focusIndex, storageKey, landingKey, landIdx, landingReady, virt, hideContent, revealContent])

  // Deep link: scroll a specific item into view and stop auto-sticking. We only
  // re-scroll when the TARGET changes — `virt` ref churn would re-fire this on
  // every keystroke. The virtualizer instance is captured by closure at the
  // event-handler boundary; exhaustive-deps flags it as missing but the
  // behavior is intentional.
  useEffect(() => {
    if (focusIndex < 0) return
    stickRef.current = false
    virt.scrollToIndex(focusIndex, { align: 'center' })
  }, [focusIndex, virt])

  // Keep pinned on any content growth (new item OR a row growing in place) while we're sticking —
  // smoothly (glideToBottom), so a reply burst or a stream eases into view instead of hard-snapping.
  useEffect(() => {
    if (focusIndex >= 0 || !follow || !stickRef.current || !enteredRef.current) return // never glide on entry — only follow live messages after landing
    glideToBottom()
  }, [data.length, growthSignature, follow, focusIndex])

  // Virtualized rows are measured AFTER first paint, so the total height keeps growing as real (taller-
  // than-estimate) heights land — which would strand an initial scroll-to-bottom partway down. Observe
  // the sizer and re-snap on every height change while we mean to be pinned, so we converge to the TRUE
  // bottom. Skipped once the user scrolls up (stickRef false), so it never fights a manual scroll.
  useEffect(() => {
    const sizer = sizerRef.current
    if (!sizer || typeof ResizeObserver === 'undefined') return
    let raf = 0
    const ro = new ResizeObserver(() => {
      if (focusIndex >= 0 || !follow || !stickRef.current || raf || glideRafRef.current !== null) return
      // Coalesce a burst of height changes (many rows measuring in one frame) into a single
      // correction. While a smooth glide is running it already retargets the growing height, so we
      // defer to it (an instant snap here would yank past the glide). Before the initial landing
      // (enteredRef false) the content is hidden, so instant convergence is right — but once the
      // operator is WATCHING (entered), an instant snap on every post-measure height change is the
      // visible "scroll twitches while the agent works" jolt; ease those corrections through the
      // glide instead so a measurement settle reads as one calm motion.
      raf = requestAnimationFrame(() => { raf = 0; if (enteredRef.current) glideToBottom(); else scrollToBottom() })
    })
    ro.observe(sizer)
    return () => { if (raf) cancelAnimationFrame(raf); ro.disconnect() }
  }, [follow, focusIndex])

  // Prepend-preservation: when older items are loaded at the FRONT, the key of
  // item 0 changes and the scroll height grows above the viewport — add that
  // delta to scrollTop so the view stays put. Refs declared up top with the
  // other scroll bookkeeping so `resetKey` can clear them in one place.
  //
  // Deps `[data]` (was: none → ran every render): a prepend only happens when
  // `data` changes. With no deps this layout effect ran per render and
  // synchronously read `scrollHeight` — forcing layout 60×/s during streaming.
  useLayoutEffect(() => {
    const el = scrollerRef.current
    if (!el) return
    const firstKey = data.length ? keyFor(0) : null
    // While auto-sticking to the bottom (the streaming common case) prepend-preservation can't apply —
    // the ResizeObserver re-snap owns the bottom — so skip the scrollHeight reads below entirely.
    // Reading scrollHeight here forces a synchronous layout reflow in the commit phase, and `data`
    // changes a few times per turn while a reply streams, so this was a per-turn jank source on the
    // exact path that "glitches while writing". Only when the user has scrolled UP (paging older) do we
    // measure + preserve the viewport across a front-insert; the baseline (prevHeightRef) is captured on
    // stick-release in onScroll, so the first prepend after scrolling up is still correct. firstKey is
    // tracked unconditionally (it reads `data`, not the DOM — no reflow) so a later prepend is detected.
    if (!stickRef.current) {
      if (prevFirstKeyRef.current !== null && firstKey !== prevFirstKeyRef.current && el.scrollHeight > prevHeightRef.current) {
        el.scrollTop += el.scrollHeight - prevHeightRef.current
      }
      prevHeightRef.current = el.scrollHeight
    }
    prevFirstKeyRef.current = firstKey
  }, [data])

  const onScroll = () => {
    const el = scrollerRef.current
    if (!el) return
    const top = el.scrollTop
    const height = el.scrollHeight
    const bottom = height - top - el.clientHeight < 120
    setAtBottom(bottom)
    // Surface the at-bottom flip to the consumer (drives the unread marker: advance the read position
    // while pinned to the bottom, freeze it when scrolled up).
    if (bottom !== atBottomRef.current) { atBottomRef.current = bottom; onAtBottomRef.current?.(bottom) }
    // Release the stick ONLY on a real upward gesture — scrollTop dropped WHILE the content height was
    // stable. When a message finishes, its row re-measures (streaming trace collapses, the committed
    // reply + trailing system row/timestamp settle) and the total height changes, so the browser clamps
    // scrollTop downward. That looks like a scroll-up but isn't; releasing then kills the auto-stick
    // mid-settle and strands us above the true bottom (the last line lands just below the fold). Leave
    // height-driven drops to the ResizeObserver to re-snap.
    const heightStable = height === lastHeightRef.current
    if (bottom) stickRef.current = true // reached the bottom → resume sticking
    // user scrolled up → release stick AND baseline the height for prepend-preservation (reusing the
    // scrollHeight already read above, so the layout effect below can skip its own reflow while pinned)
    else if (heightStable && top < lastTopRef.current - 2) { stickRef.current = false; stopGlide(); prevHeightRef.current = height }
    lastTopRef.current = top
    lastHeightRef.current = height
    // Near the top → ask the consumer to load older (it prepends; we preserve position above).
    if (onReachStart && !loadingOlder && top < 240) onReachStart()
    // Persist scroll position on browsers without `scrollend` (effect below handles
    // the modern path with one write per settle rather than per scroll event).
    if (storageKey && !('onscrollend' in window)) writeScrollPosition(storageKey, bottom ? -1 : top)
  }

  // Persist the final scrolled-to position on `scrollend` (Baseline since
  // Safari 26.2, Chrome 114+, Firefox 109+) — one write per settle rather
  // than per scroll event. The sentinel value -1 means "at bottom, just
  // auto-stick on next mount" so the cache never anchors a refreshed
  // channel above a live tail.
  useEffect(() => {
    if (!storageKey) return
    const el = scrollerRef.current
    if (!el || !('onscrollend' in window)) return
    const onScrollEnd = () => {
      const top = el.scrollTop
      const bottom = el.scrollHeight - top - el.clientHeight < 120
      writeScrollPosition(storageKey, bottom ? -1 : top)
    }
    el.addEventListener('scrollend', onScrollEnd)
    return () => el.removeEventListener('scrollend', onScrollEnd)
  }, [storageKey])

  const vItems = virt.getVirtualItems()

  return (
    <div className={cn('relative flex-1 min-h-0', className)}>
      <div
        ref={scrollerRef}
        onScroll={onScroll}
        // A user wheel-up releases the stick; programmatic scrolls don't fire wheel events.
        onWheel={(e) => { if (e.deltaY < 0) { stickRef.current = false; stopGlide() } }}
        // overflow-anchor:none stops the browser from nudging scrollTop as rows measure after first
        // paint — that nudging fired spurious scroll events that used to kill the auto-stick.
        // scrollbar-gutter:stable reserves the scrollbar's track so toggling overflow→hidden during a
        // divider landing (to hide the scrollbar's thumb hunt) doesn't reflow the rows on reveal. It's
        // a no-op on overlay scrollbars (macOS default), so it adds no visible gutter there.
        style={{ overflowAnchor: 'none', paddingBottom: bottomInset || undefined, scrollbarGutter: 'stable' }}
        // While landing on the unread divider, overflow:hidden hides the scrollbar so its thumb doesn't
        // visibly hunt as we converge scrollTop (programmatic scrollTop/scrollToIndex still work). The
        // content (sizer opacity) and the jump-to-latest button are hidden in the same window, so the
        // whole landing is invisible until it settles.
        className={cn('absolute inset-0', landing ? 'overflow-y-hidden' : 'overflow-y-auto')}
      >
        {loadingOlder && (
          <div className="flex items-center justify-center gap-1.5 py-2 text-code-xs text-muted-foreground">
            <Spinner size="xs" /> loading earlier…
          </div>
        )}
        <div ref={sizerRef} style={{ height: virt.getTotalSize(), position: 'relative', width: '100%' }}>
          {vItems.map((vi) => (
            <div
              key={vi.key}
              data-index={vi.index}
              ref={virt.measureElement}
              style={{ position: 'absolute', top: 0, left: 0, width: '100%', transform: `translateY(${vi.start}px)` }}
            >
              {/* Entrance motion rides an INNER div: the outer one is positioned via an inline
                  transform, which rise-in's transform keyframe would override mid-animation
                  (the row would lurch to the container top). Class, not conditional wrapping,
                  so the DOM shape — and the measured height — is identical either way. */}
              <div className={enterClassFor(String(vi.key))}>
                {itemContent(vi.index, data[vi.index])}
              </div>
            </div>
          ))}
        </div>
      </div>
      {!atBottom && !landing && (
        <button
          onClick={() => { stickRef.current = true; stopGlide(); scrollToBottom() }}
          className="absolute bottom-3 right-4 inline-flex items-center gap-1 rounded-full bg-primary text-primary-foreground text-xs px-3 py-1.5 shadow-md hover:bg-primary/90"
        >
          <Icon icon={ArrowDown} size="sm" /> {pillCount > 0 ? `${pillCount} new` : pillLabel}
        </button>
      )}
    </div>
  )
}

export const StickyList = forwardRef(StickyListInner) as <T>(
  props: StickyListProps<T> & { ref?: Ref<StickyListHandle> }
) => ReactElement
