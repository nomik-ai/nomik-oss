// 🔵 DOMAIN LAYER - JwtKeyRepository interface + row/publishable DTOs (PR6
// RS256 keyring, JWKS-backing). NO IMPLEMENTATION.

export interface JwtKeyRow {
  id: string;
  kid: string;
  algorithm: string;
  publicPem: string;
  privatePem: string; // already decrypted by the repo
  status: 'active' | 'previous' | 'retired';
  createdAt: Date;
  rotatedInAt: Date | null;
  retiredAt: Date | null;
}

export interface PublishableKey {
  kid: string;
  algorithm: string;
  publicPem: string;
  status: 'active' | 'previous';
}

export interface JwtKeyRepository {
  getActive(): Promise<JwtKeyRow>;
  listPublishable(): Promise<PublishableKey[]>;
  seedActiveFromPem(kid: string, publicPem: string, privatePem: string): Promise<string>;

  /** Scheduled rotation (BACKOFFICE.md §5.10 jwt.key_rotate), one
   *  transaction: current 'previous' → 'retired', current 'active' →
   *  'previous' (old tokens keep verifying via JWKS until they expire),
   *  new key inserted as 'active'. Returns the demoted + new kids. */
  rotate(kid: string, publicPem: string, privatePem: string): Promise<{ previousKid: string | null; newKid: string }>;
}
