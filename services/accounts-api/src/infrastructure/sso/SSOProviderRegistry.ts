// 🟡 INFRASTRUCTURE LAYER — Provider registry.
//
// One seam where v2/v3 providers (Microsoft, Apple, SAML, OIDC) plug in
// without touching the controller or use cases. v1 ships Google only;
// GitHub is opt-in via SSO_GITHUB_ENABLED + client/secret env (provider
// implementation lands in PR follow-up).

import type { SSOProvider, ProviderKind } from '@domain/sso/SSOProvider';
import { SSOError } from '@domain/sso/SSOProvider';
import { GoogleSSOProvider } from './providers/google';

export interface ProviderEnabledFlag {
  enabled: boolean;
  clientId: string;
  clientSecret: string;
}

export interface SSORegistryConfig {
  google?: ProviderEnabledFlag;
}

export class SSOProviderRegistry {
  private readonly providers = new Map<ProviderKind, SSOProvider>();

  constructor(config: SSORegistryConfig) {
    if (config.google?.enabled) {
      this.providers.set(
        'google',
        new GoogleSSOProvider(config.google.clientId, config.google.clientSecret),
      );
    }
  }

  get(kind: ProviderKind): SSOProvider {
    const p = this.providers.get(kind);
    if (!p) {
      throw new SSOError(
        'PROVIDER_NOT_ENABLED',
        `SSO provider '${kind}' is not enabled in this deployment`,
      );
    }
    return p;
  }

  list(): SSOProvider[] {
    return [...this.providers.values()];
  }

  has(kind: ProviderKind): boolean {
    return this.providers.has(kind);
  }
}
