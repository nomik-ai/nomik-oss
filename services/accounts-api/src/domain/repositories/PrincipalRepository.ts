// 🔵 DOMAIN LAYER - PrincipalRepository interface (NO IMPLEMENTATION)
//
// The human principal's personal context_default (D45). ContextPrefs is a
// shared platform value type (type-only import is allowed in the domain layer).

import type { ContextPrefs, LocalePrefs } from '@nomik/platform';

export interface PrincipalRepository {
  getContextDefault(userId: string): Promise<ContextPrefs | null>;
  setContextDefault(userId: string, value: ContextPrefs | null): Promise<ContextPrefs | null>;
  // D-LOC-3 — the human's personal locale preference (locale + timezone + working currency).
  getLocalePrefs(userId: string): Promise<LocalePrefs | null>;
  setLocalePrefs(userId: string, value: LocalePrefs | null): Promise<LocalePrefs | null>;
  exportPersonal(userId: string): Promise<{
    principal: { id: string; type: 'human'; displayName: string | null };
    contextDefault: ContextPrefs | null;
    exportedAt: string;
  }>;
  erasePersonal(userId: string): Promise<{ cleared: boolean }>;
}
