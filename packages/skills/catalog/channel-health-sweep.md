---
title: Workspace channel-health sweep (delegated fan-out)
baseline: true
probe: sweep the workspace channels and flag the stale or dead ones
tags: channels, audit, fan-out, sub-agents, delegation
---
A reusable procedure for "give me a read on every channel / go THROUGH every channel and give a
one-line health read on each / which channels are active vs quiet (or stalled vs moving) / there
are a lot of them, split the work up however's fastest / audit the whole workspace". The goal is
ONE accurate line per channel — what it's about and whether it's stalled or active — without
burning your own context reading them all inline; split the work across sub-agents.

RULES (follow exactly):
- Start with `channel_list` to get the REAL channel set (skip your own self-DM); never sweep from memory.
- If there are MORE THAN A HANDFUL (≈6+), DELEGATE: spawn one async sub-agent per channel (`Agent({async:true})` → collect via `TaskOutput`), so the sweep is bounded by the slowest single channel, not the sum. Do NOT loop `read_channel` inline across all of them.
- For ≤5 channels or a single-channel check, read inline — don't spawn for small jobs.
- If you SAID you'd delegate, actually spawn the sub-agents — never say "fanning out" and then loop inline anyway.
- Consolidate into ONE line per channel (a `status` block or GFM table): name · topic · active|quiet · the load-bearing detail. Group 🔴 quiet vs 🟢 live to help triage.

Procedure:
1. `channel_list` to get the real set of channels (skip your own self-DM).
2. If there are MORE THAN A HANDFUL (≈6+), DELEGATE the reads — do NOT loop `read_channel` inline
   across all of them (that crowds your context and is slow):
   - Spawn one sub-agent per channel with `Agent({ async: true, prompt: "Read #<name> (channelId
     <id>) and return ONE line: topic + active|quiet + the latest meaningful update." })`.
   - Each `Agent({async:true})` returns a `taskId` immediately; collect the results with
     `TaskOutput({ taskId })` once they finish. Fan-out runs in parallel, so the whole sweep is
     bounded by the slowest single channel, not the sum.
3. For a handful (≤5) or a quick single-channel check, just `read_channel` inline — don't spawn for
   small jobs.
4. Consolidate into a `status` block or a GFM table: one row per channel — name, topic, active|quiet,
   the load-bearing detail. Group by 🔴 quiet/done vs 🟢 live if it helps the reader triage.

Anti-pattern this kills: saying "I'll fan out the reads" and then looping `read_channel` ×15 inline
anyway. If you said you'd delegate, actually spawn the sub-agents.
