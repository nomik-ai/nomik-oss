// EU-360 gap-fill — buildable Appendix-A rows missed at tier-file chunk boundaries
// (caught by scripts/marketplace/audit-eu.ts). Same descriptor shape.
import type { ConnectorDescriptor } from './factory';

export const EU_EXTRA_DESCRIPTORS: readonly ConnectorDescriptor[] = [
  { kind: 'bpost', displayName: 'bpost', category: 'Carrier', auth: 'basic', baseURL: 'https://shm-rest.bpost.cloud/services/shm', risk: 'data', scope: 'workspace_only' }, // 🔶 BE — Shipping Manager REST; account id + passphrase as Basic // UNVERIFIED base
  { kind: 'chronopost', displayName: 'Chronopost', category: 'Carrier', auth: 'api_key', authScheme: 'header', authParam: 'apiKey', baseURL: 'https://ws.chronopost.fr', risk: 'data', scope: 'workspace_only' }, // 🔶 FR — La Poste express; account+password+subaccount; SOAP+REST // UNVERIFIED
];
