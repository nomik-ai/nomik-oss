// T5 "Full Tape Brand" pattern primitives — composite components that encode
// the 2026 multi-agent UX conventions (per reference-multi-agent-ux-2026
// memory) and the T5 brand doctrine (DESIGN_SYSTEM.md). Subpath-exported as
// `@nomik/ui/patterns` so apps opt into the pattern surface explicitly:
//
//   import { ActionReceiptCard, RoleCard, ApprovalCard } from "@nomik/ui/patterns"
//
// Primitives:
//   Avatar           — single Slack-style rounded-square monogram (all sizes,
//                      both humans and agents — distinction reads via colour +
//                      display name, not shape). `AgentAvatar` re-exported as
//                      a back-compat alias during the migration.
//   RoleCard         — agent identity beyond avatar+name (Hatchworks 2026)
//   ActionReceiptCard— Activity Stream timeline item (Datadog-trace shape)
//   ApprovalCard     — inline HITL approval (signature lime stripe)
//   ActionControlCard— irreversible action wrapper (kill-switch, revoke)

export { Avatar, AgentAvatar, type AvatarProps, type AgentAvatarProps, type AgentStatus } from "./AgentAvatar"
export { AvatarUploader, type AvatarUploaderProps } from "./AvatarUploader"
export { RoleCard, type RoleCardProps, type RoleCardAgent } from "./RoleCard"
export { ActionReceiptCard, type ActionReceiptCardProps, type ActionReceiptActor, type ActionReceiptActorType } from "./ActionReceiptCard"
export { ApprovalCard, type ApprovalCardProps } from "./ApprovalCard"
export { ActionControlCard, type ActionControlCardProps } from "./ActionControlCard"
export { RolePill, type RolePillProps } from "./RolePill"
