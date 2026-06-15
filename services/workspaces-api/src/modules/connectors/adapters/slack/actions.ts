// WS-CONNECTORS-SDK — Slack connector action (full Web API passthrough).
//
// One passthrough tool dispatches any @slack/web-api WebClient method, so the
// whole Slack Web API (api.slack.com/methods) is available, not a curated slice.

import type { ConnectorActionDefinition } from '../../types';
import { makeSdkPassthroughAction, type SdkPassthroughInput } from '../../sdkPassthrough';
import { getSlackClient } from './client';

// Slack methods that need `channel`: chat.postMessage / chat.update / chat.delete /
// chat.scheduleMessage / chat.deleteScheduledMessage / chat.getPermalink / reactions.add /
// reactions.remove / reactions.get / pins.add / pins.remove / pins.list / conversations.history /
// conversations.members / conversations.info / conversations.invite / conversations.leave /
// conversations.archive / conversations.unarchive / conversations.kick / conversations.setTopic /
// conversations.setPurpose / files.upload (when posting to a channel). conversations.list /
// conversations.open / conversations.create / users.* are EXEMPT.
const CHANNEL_REQUIRED_PREFIXES = ['chat.', 'reactions.', 'pins.'];
const CHANNEL_REQUIRED_CONV_METHODS = new Set([
  'conversations.history', 'conversations.members', 'conversations.info',
  'conversations.invite', 'conversations.leave', 'conversations.archive',
  'conversations.unarchive', 'conversations.kick', 'conversations.setTopic',
  'conversations.setPurpose', 'conversations.replies', 'conversations.mark',
]);
function requireChannelForChannelMethods(input: SdkPassthroughInput): string | null {
  const needsChannel =
    CHANNEL_REQUIRED_PREFIXES.some((p) => input.method.startsWith(p)) ||
    CHANNEL_REQUIRED_CONV_METHODS.has(input.method);
  if (!needsChannel) return null;
  const params = input.params as { channel?: unknown } | undefined;
  if (params && typeof params.channel === 'string' && params.channel.length > 0) return null;
  return `slack.api: method "${input.method}" requires params.channel (channel id or name, e.g. params: {channel: "C0123456789", ...}).`;
}

// WebClient rejects on transport errors, but a successful HTTP call can still
// carry { ok: false } — surface that as a failure so the dispatch route 502s.
function unwrapSlack(raw: unknown): unknown {
  if (raw && typeof raw === 'object' && (raw as { ok?: boolean }).ok === false) {
    throw new Error(`slack api error: ${(raw as { error?: string }).error ?? 'unknown'}`);
  }
  return raw;
}

export const slackApiAction = makeSdkPassthroughAction({
  name: 'api',
  kind: 'slack',
  description:
    'Call ANY Slack Web API method. `method` is the WebClient path — e.g. "chat.postMessage", "chat.update", ' +
    '"chat.delete", "chat.scheduleMessage", "conversations.list", "conversations.history", "conversations.open", ' +
    '"conversations.create", "users.info", "users.lookupByEmail", "reactions.add", "pins.add", "search.messages", ' +
    '"files.uploadV2", "views.open". `params` is the method\'s arguments object. Examples — post: ' +
    '{method:"chat.postMessage", params:{channel:"#general", text:"hi"}}; thread reply: ' +
    '{method:"chat.postMessage", params:{channel:"C123", text:"…", thread_ts:"1690000000.000100"}}; ' +
    'open DM: {method:"conversations.open", params:{users:"U123,U456"}}; react: ' +
    '{method:"reactions.add", params:{channel:"C123", timestamp:"169…", name:"thumbsup"}}. ' +
    'Reference: api.slack.com/methods.',
  getClient: (ctx) => getSlackClient(ctx),
  unwrap: unwrapSlack,
  refineInput: requireChannelForChannelMethods,
});

export const slackActions: ReadonlyArray<ConnectorActionDefinition> = Object.freeze([
  slackApiAction as ConnectorActionDefinition,
]);
