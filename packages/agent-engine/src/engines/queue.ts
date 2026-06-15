// Shared one-at-a-time turn pump for engines that pull a single queued turn per loop iteration (gemini, codex).
// Claude streams prompts into its SDK via its own generator and does NOT use this. Bundles the queue, the
// wake/pump, the disposed-aware next(), drain, and dispose that gemini and codex had duplicated verbatim.
export function createTurnQueue() {
  const queue = [];
  let wake = null;
  let disposed = false;
  const pump = () => { if (wake) { const w = wake; wake = null; w(); } };
  return {
    enqueue(turn) { queue.push(turn); pump(); },
    // Resolve the next queued turn, or null once disposed — so the engine's events() loop exits cleanly.
    async next() { while (!queue.length && !disposed) await new Promise((r) => { wake = r; }); return disposed ? null : queue.shift(); },
    drain() { return queue.splice(0); },
    dispose() { if (disposed) return; disposed = true; pump(); },
    get disposed() { return disposed; },
  };
}
