// 🟢 DOMAIN LAYER — principal display-name resolution contract
// (CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING accountability UX).
//
// Pure interface + the display projection shape. The Postgres implementation
// lives in infrastructure/repositories/PostgresPrincipalDisplayRepository.ts
// and resolves via the SECURITY DEFINER identity.principal_display(uuid[]) fn.

export interface PrincipalDisplay {
  displayName: string | null;
  kind: string; // 'human' | 'agent' | 'operator'
}

export interface PrincipalDisplayRepository {
  /** Resolve `ids` → { id → {displayName, kind} }. Unknown/erased ids are absent
   *  from the map (caller falls back to the raw id). Never throws — returns empty. */
  resolve(ids: string[]): Promise<Map<string, PrincipalDisplay>>;
}
