// 🔵 DOMAIN LAYER — connector_binding repository contract.
//
// The TS interface for the WS4 connector binding persistence. Consumers
// (ConnectorsController, ConnectorsModule) type their dependency as this
// interface; PostgresConnectorRepository is the concrete implementation. Pure —
// no pg / express imports. Per SERVICE-ARCHITECTURE-CANONICAL §7.

import type {
  ConnectorBindingInsert,
  ConnectorBindingRow,
  ConnectorKind,
} from '../types';

/** A viewer's personal binding as seen ACROSS workspaces (the `/me/connections` surface). Carries
 *  the workspace name so the card can render "Gmail · Acme Studio" without a second lookup. */
export interface PersonalConnectionRow {
  id: string;
  workspaceId: string;
  workspaceName: string;
  kind: ConnectorKind;
  lastUsedAt: Date | null;
  label: string | null;
}

export interface ConnectorRepository {
  insert(input: ConnectorBindingInsert): Promise<ConnectorBindingRow>;
  listForWorkspace(): Promise<ConnectorBindingRow[]>;
  listPersonalForPrincipal(principalId: string): Promise<PersonalConnectionRow[]>;
  revokePersonalBindingOwnedBy(
    bindingId: string,
    principalId: string,
  ): Promise<{ id: string; workspaceId: string; kind: ConnectorKind } | null>;
  erasePersonalBindingsForPrincipal(
    principalId: string,
  ): Promise<{ bindingsDeleted: number; vaultRowsDeleted: number }>;
  findById(id: string): Promise<ConnectorBindingRow | null>;
  activate(
    id: string,
    credentialsVaultRef: string,
    opts?: {
      tierDetected?: string | null;
      label?: string | null;
      isDefaultForPrincipal?: boolean;
      installedFor?: Record<string, unknown> | null;
    },
  ): Promise<ConnectorBindingRow | null>;
  hasDefaultPersonalBindingOfKind(kind: string, boundPrincipalId: string): Promise<boolean>;
  revokePriorActive(
    kind: string,
    authMode: string,
    boundPrincipalId?: string | null,
    label?: string | null,
  ): Promise<number>;
  revoke(id: string): Promise<ConnectorBindingRow | null>;
  markValidated(
    id: string,
    opts?: { tierDetected?: string | null },
  ): Promise<ConnectorBindingRow | null>;
  upsertWhatsappRouting(input: {
    phoneNumberId: string;
    workspaceId: string;
    bindingId: string;
    displayPhoneNumber?: string | null;
    wabaId?: string | null;
  }): Promise<void>;
  deleteWhatsappRoutingForBinding(bindingId: string): Promise<void>;
  markUsed(id: string): Promise<ConnectorBindingRow | null>;
}
