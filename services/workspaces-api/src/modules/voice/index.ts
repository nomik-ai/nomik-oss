// WS5 voice module barrel — PR1 surface.
//
// HTTP module in workspaces-api (no new service): number lifecycle, outbound
// calls, inbound LiveKit webhook → voice-worker dispatch. The brain is the
// agent-worker (any engine); the voice-worker (workers/voice-worker) is
// media-only.

export { VoiceNumberController } from './presentation/controllers/VoiceNumberController';
export { CallController } from './presentation/controllers/CallController';
export { LiveKitWebhookController } from './presentation/controllers/LiveKitWebhookController';
export { RoomController } from './presentation/controllers/RoomController';
export { createVoiceNumberRoutes, createCallRoutes, createVoiceRoomRoutes } from './presentation/routes/voiceRoutes';
export { createVoiceProviderS2sRoutes } from './presentation/routes/voiceProviderS2sRoutes';
export { resolveVoiceProviders, type ResolvedVoiceProviders } from './infrastructure/resolveVoiceProviders';
export {
  createLiveKitClients,
  liveKitConfigFromEnv,
  type LiveKitClients,
  type LiveKitConfig,
} from './infrastructure/livekit/SipClient';
export type { VoiceNumberRepository, VoiceNumberRow } from './domain/VoiceNumberRepository';
export { PostgresVoiceNumberRepository } from './infrastructure/persistence/VoiceNumberRepository';
export { RuntimeVoiceChannelClient, type EnsureVoiceChannelInput } from './infrastructure/RuntimeVoiceChannelClient';
