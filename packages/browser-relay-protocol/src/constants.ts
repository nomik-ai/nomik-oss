// BROWSER-EXTENSION-RELAY — protocol constants shared by both ends of the tunnel.
//
// Kept to what is actually consumed. The WS paths (/ws/browser-relay/{device,unit}), pairing TTL,
// and heartbeat cadence are the canonical contract too, but their consumers (runtime-api, the
// standalone browser-unit) cannot import this workspace package, so they define those values
// locally; the canonical strings/values live in docs/specs/BROWSER-EXTENSION-RELAY.md. Re-export
// them here only once a consumer can actually link them (avoids dead exports — D-BXR lean).

export const RELAY_PROTOCOL_VERSION = 1 as const;

/** The OAuth client id the Nomik Bridge extension authenticates as (accounts-api public PKCE client). */
export const EXTENSION_OAUTH_CLIENT_ID = 'browser_extension';
