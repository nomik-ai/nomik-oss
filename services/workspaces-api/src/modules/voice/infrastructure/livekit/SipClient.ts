// 🟢 INFRASTRUCTURE LAYER — WS5 voice PR1: LiveKit server clients.
//
// Thin factory over livekit-server-sdk. PR1 uses the SDK classes directly —
// SipClient (trunk + participant lifecycle), RoomServiceClient (room create),
// AgentDispatchClient (dispatch the voice-worker into a room), WebhookReceiver
// (verify inbound LiveKit-signed webhooks). All four read the same project
// LIVEKIT_URL / API key / secret. PR3 swaps the raw `.env` reads for the
// per-workspace ProviderResolver + S2S scoped-cred fetch (D-VOICE-28).

import {
  SipClient,
  RoomServiceClient,
  AgentDispatchClient,
  WebhookReceiver,
} from 'livekit-server-sdk';
import appConfig from '@config/environment';

export interface LiveKitConfig {
  url: string;
  apiKey: string;
  apiSecret: string;
}

export function liveKitConfigFromEnv(): LiveKitConfig {
  const url = appConfig.livekit.url; // endpoint is config; the key/secret stay .env secrets
  const apiKey = process.env.LIVEKIT_API_KEY;
  const apiSecret = process.env.LIVEKIT_API_SECRET;
  if (!url || !apiKey || !apiSecret) {
    throw new Error('LIVEKIT_URL / LIVEKIT_API_KEY / LIVEKIT_API_SECRET must be set');
  }
  return { url, apiKey, apiSecret };
}

export interface LiveKitClients {
  sip: SipClient;
  rooms: RoomServiceClient;
  dispatch: AgentDispatchClient;
  receiver: WebhookReceiver;
}

export function createLiveKitClients(cfg: LiveKitConfig): LiveKitClients {
  return {
    sip: new SipClient(cfg.url, cfg.apiKey, cfg.apiSecret),
    rooms: new RoomServiceClient(cfg.url, cfg.apiKey, cfg.apiSecret),
    dispatch: new AgentDispatchClient(cfg.url, cfg.apiKey, cfg.apiSecret),
    receiver: new WebhookReceiver(cfg.apiKey, cfg.apiSecret),
  };
}

export { SipClient, RoomServiceClient, AgentDispatchClient, WebhookReceiver };
