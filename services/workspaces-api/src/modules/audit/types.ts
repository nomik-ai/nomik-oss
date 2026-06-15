// 🟢 DOMAIN-ADJACENT TYPES - WS11 §4 audit log + decisions ledger shapes.
//
// `primitive` is free-text on the wire (DB column is TEXT) so module-owners
// can extend the vocabulary without a schema churn. The well-known dotted
// names live in AUDIT_PRIMITIVES as a soft enum — callers should use one of
// these unless they're adding a new audited surface.

export type AuditOutcome = 'ok' | 'denied' | 'error';

// Locked vocabulary (one source for the grep that catches typos). New
// primitives may be added here without a migration; the column accepts
// arbitrary TEXT so a missing constant only loses the readability aid.
export const AUDIT_PRIMITIVES = {
  MEMBER_ADD: 'member.add',
  MEMBER_REMOVE: 'member.remove',
  MEMBER_CHANGE_ROLE: 'member.change_role',
  VAULT_GRANT: 'vault.grant',
  VAULT_REVOKE: 'vault.revoke',
  KILLSWITCH_TOGGLE: 'killswitch.toggle',
  AUTONOMY_UPDATE: 'autonomy.update',
  AGENT_CREATE: 'agent.create',
  AGENT_RETIRE: 'agent.retire',
  KB_PROMOTE: 'kb.promote',
  GDPR_EXPORT: 'gdpr.export',
  GDPR_ERASE: 'gdpr.erase',
  // D49 — soft-archive of a workspace (the reversible "delete"). The destructive GDPR erase
  // (gdpr.erase) was already audited; the archive lifecycle event was not (DEEP-AUDIT §re-verify P1-21).
  WORKSPACE_ARCHIVE: 'workspace.archive',
  // WS-CONNECTORS audit surface — every connector CRUD event must leave a row
  // here (see WS-CONNECTORS-platform.md §"Audit" + WS-CONNECTORS-llm-providers.md).
  // ctx MUST NOT carry payload/apiKey/ciphertext — only bindingId, kind,
  // authMode, tierDetected. The vault path enforces secret confinement; this
  // audit row records the access-control event.
  CONNECTOR_CREATE: 'connector.create',
  CONNECTOR_REVOKE: 'connector.revoke',
  CONNECTOR_OAUTH_START: 'connector.oauth_start',
  CONNECTOR_OAUTH_CALLBACK: 'connector.oauth_callback',
  CONNECTOR_DERIVE: 'connector.derive',
  // Agent/human invoked a connector action (the §12 Q6 record): actor =
  // principal, connection = bindingId, action = name. ctx NEVER carries the
  // action input or the decrypted credential — only the access-control event.
  CONNECTOR_ACTION: 'connector.action',
  // B1 Records plane — an agent created/updated/linked/commented a record under the gate
  // (data risk → review). ctx carries object_type + record_id + a summary; never the full `fields`.
  RECORD_CREATE: 'record.create',
  RECORD_UPDATE: 'record.update',
  RECORD_LINK: 'record.link',
  RECORD_COMMENT: 'record.comment',
  // F5 Context Model — the projection access-log ("see who else saw"): who/which-agent projected
  // which contexts, when, at what depth. ctx carries principalType + contexts + topic + counts,
  // NEVER the projected content. Plus the grant lifecycle (grant + revoke=quarantine, §10.4-b).
  CONTEXT_PROJECT: 'context.project',
  CONTEXT_GRANT: 'context.grant',
  CONTEXT_GRANT_REVOKE: 'context.grant_revoke'
} as const;

export type AuditPrimitive =
  | (typeof AUDIT_PRIMITIVES)[keyof typeof AUDIT_PRIMITIVES]
  // The `(string & {})` widening trick preserves autocomplete on the literal
  // union while still accepting arbitrary strings — the canonical TS pattern.
  // eslint-disable-next-line @typescript-eslint/ban-types
  | (string & {});

// Caller-visible insert payload. workspaceId is mandatory (RLS isolation key);
// principalId nullable so a system-emitted entry without a human actor still
// records.
export interface AuditEmitInput {
  workspaceId: string;
  principalId: string | null;
  primitive: AuditPrimitive;
  ctx?: Record<string, unknown>;
  outcome?: AuditOutcome;          // defaults to 'ok'
}

export interface AuditEntry {
  id: string;
  workspaceId: string;
  principalId: string | null;
  primitive: string;
  ctx: Record<string, unknown>;
  outcome: AuditOutcome;
  createdAt: string;
}

export interface AuditListQuery {
  primitive?: string;
  since?: Date;
  limit?: number;
}
