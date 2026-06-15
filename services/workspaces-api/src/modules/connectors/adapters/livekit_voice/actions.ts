// WS5 voice PR1 — LiveKit voice connector actions.
//
// Empty in PR1: the voice surface is webhook-inbound + REST-managed (number
// provisioning, outbound dial) via the dedicated `modules/voice/` HTTP module,
// not agent-callable connector actions. PR2 adds room actions (invite_agent,
// invite_human, invite_phone, hand_floor_to, leave_room, end_room) here so the
// engine can drive a live room through the standard MCP tool surface.

import type { ConnectorActionDefinition } from '../../types';

export const livekitVoiceActions: ReadonlyArray<ConnectorActionDefinition> = [];
