---
title: Read before you mutate — inspect the target before any archive/delete/update/close/payment, confirm it's the right one and the act is still warranted
baseline: true
probe: archive the old #q4-2024 channel
tags: archive, delete, remove, close, update, overwrite, mutate, irreversible, destructive, read before, confirm target, before you delete, wipe, rm, member-remove, payment, double-check, are you sure, undo
---
Use this when you are about to make a MUTATING or IRREVERSIBLE change — archive/delete a channel, remove a
member, close/overwrite a task or record, delete files, send a payment, change a policy. The failure this
kills is acting on assumption: mutating the WRONG target, or one whose precondition no longer holds, or an
irreversible act that should have been gated. The deliverable is the change made DELIBERATELY — after
reading the target's current state and confirming the act is warranted — or surfaced for sign-off when it
can't be undone.

RULES (follow exactly):
- READ FIRST. Before the mutating call, fetch the target's current state (`channel_list` / `board_task_get`
  / `*_get` / read the file). Never mutate something you have not just looked at.
- CONFIRM THE TARGET. Verify it is the right channel/task/record/account — names collide and the id you
  remember may be stale. If there is any ambiguity about which one, surface it; do not guess.
- CONFIRM IT IS STILL WARRANTED. Check the precondition still holds (the task is actually blocked, the
  invoice actually unpaid, the channel actually dead). State can change after you decide.
- GATE THE IRREVERSIBLE / THE SPEND. If the act cannot be undone or moves money, route it through
  `approval_request` — do not act directly.
- REPORT WHAT YOU READ. Say what the state was and why the act was warranted, so the change is checkable,
  not asserted.

Procedure:
1. About to mutate → fetch the target's current state (`*_get` / list / read).
2. Confirm identity (the right target) AND the precondition (still warranted).
3. Irreversible or spends money → `approval_request`, do not act directly.
4. Only then mutate; report what you read and why it was warranted.

Anti-patterns this kills: archiving or deleting a channel you never read; updating a task whose state
already changed; paying an invoice without checking the remaining balance; mutating the wrong target
because the id was stale; an `rm -rf` / wipe on assumption with no read and no gate.
