// 🔵 DOMAIN LAYER — Linked external (OAuth/OIDC) identity entity.
// NO external dependencies (no DB, HTTP, crypto).

import type { UserId } from './User';

export type ProviderKind = 'google' | 'github';

export type ExternalIdentityId = string & { readonly __brand: 'ExternalIdentityId' };

export interface ExternalIdentityProps {
  readonly id: ExternalIdentityId;
  readonly userId: UserId;
  readonly provider: ProviderKind;
  readonly providerSubject: string;
  readonly emailAtLink: string | null;
  readonly displayName: string | null;
  readonly avatarUrl: string | null;
  readonly rawClaims: Record<string, unknown>;
  readonly linkedAt: Date;
  readonly lastLoginAt: Date | null;
}

export class ExternalIdentity {
  public readonly id: ExternalIdentityId;
  public readonly userId: UserId;
  public readonly provider: ProviderKind;
  public readonly providerSubject: string;
  public readonly emailAtLink: string | null;
  public readonly displayName: string | null;
  public readonly avatarUrl: string | null;
  public readonly rawClaims: Record<string, unknown>;
  public readonly linkedAt: Date;
  public readonly lastLoginAt: Date | null;

  constructor(props: ExternalIdentityProps) {
    if (!props.id) throw new Error('ExternalIdentity.id required');
    if (!props.userId) throw new Error('ExternalIdentity.userId required');
    if (!props.provider) throw new Error('ExternalIdentity.provider required');
    if (!props.providerSubject) throw new Error('ExternalIdentity.providerSubject required');
    this.id = props.id;
    this.userId = props.userId;
    this.provider = props.provider;
    this.providerSubject = props.providerSubject;
    this.emailAtLink = props.emailAtLink;
    this.displayName = props.displayName;
    this.avatarUrl = props.avatarUrl;
    this.rawClaims = props.rawClaims;
    this.linkedAt = props.linkedAt;
    this.lastLoginAt = props.lastLoginAt;
  }

  /** Safe public projection for /v1/auth/sso/identities — strips raw_claims
   *  and never echoes anything resembling an IdP token. */
  public toPublic(): {
    id: ExternalIdentityId;
    provider: ProviderKind;
    emailAtLink: string | null;
    displayName: string | null;
    avatarUrl: string | null;
    linkedAt: string;
    lastLoginAt: string | null;
  } {
    return {
      id: this.id,
      provider: this.provider,
      emailAtLink: this.emailAtLink,
      displayName: this.displayName,
      avatarUrl: this.avatarUrl,
      linkedAt: this.linkedAt.toISOString(),
      lastLoginAt: this.lastLoginAt ? this.lastLoginAt.toISOString() : null,
    };
  }
}
