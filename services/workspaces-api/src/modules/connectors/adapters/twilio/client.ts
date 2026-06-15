// WS-CONNECTORS-SDK — Twilio client helper. Twilio auth is Account SID + Auth Token
// (api_key mode in our taxonomy), NOT OAuth — credential shape is { accountSid, authToken }.

import twilio, { Twilio } from 'twilio';
import type { ConnectorActionContext } from '../../types';

interface ApiKeyCredential { accountSid?: string; authToken?: string }

export type TwilioClientFactory = (accountSid: string, authToken: string) => Twilio;
let factory: TwilioClientFactory = (sid, token) => twilio(sid, token);

export function __setTwilioClientFactory(f: TwilioClientFactory | null): void {
  factory = f ?? ((sid, token) => twilio(sid, token));
}

export function getTwilioClient(ctx: ConnectorActionContext): { client: Twilio; accountSid: string } {
  const cred = ctx.credential as ApiKeyCredential | null;
  if (!cred || typeof cred !== 'object' || typeof cred.accountSid !== 'string' || typeof cred.authToken !== 'string') {
    throw new Error('twilio: missing accountSid/authToken in binding credential');
  }
  return { client: factory(cred.accountSid, cred.authToken), accountSid: cred.accountSid };
}
