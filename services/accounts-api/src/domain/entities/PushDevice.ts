// 🟢 DOMAIN — a registered push target for a user (one per browser/device).
//
// `endpoint` + `p256dh` + `auth` are the Web Push subscription triple (RFC 8291):
// the provider URL to POST to, and the two keys used to encrypt the payload so
// only that device's service worker can read it. Native (ios/android) rows carry a
// `device_token` in `endpoint` and leave the web keys null — the same registry,
// pluggable sender per `kind`.

export type PushDeviceKind = 'web' | 'ios' | 'android';

export interface PushDevice {
  id: string;
  userId: string;
  kind: PushDeviceKind;
  endpoint: string;
  p256dh: string | null;
  auth: string | null;
  userAgent: string | null;
  label: string | null;
  createdAt: string;
  lastSeenAt: string;
  lastSuccessAt: string | null;
  failureCount: number;
  revokedAt: string | null;
}

export interface RegisterPushDeviceInput {
  userId: string;
  kind?: PushDeviceKind;
  endpoint: string;
  p256dh?: string | null;
  auth?: string | null;
  userAgent?: string | null;
  label?: string | null;
}
