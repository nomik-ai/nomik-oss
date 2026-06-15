// 🟡 INFRASTRUCTURE — request-time runnability overlay.
//
// The catalog rows are global; whether a given workspace can RUN a recipe today
// depends on its active connector bindings. This pure helper decorates each row
// with that overlay (same global-catalog + request-scoped-decoration split the
// connector catalog uses for its `configured` flag).
//
//   runnable          — every hard requirement is met (kinds connected, every
//                       soft capability has an active provider, nothing unsupported)
//   missingConnectors — required ConnectorKinds the workspace hasn't connected
//   unsupportedTools   — tools with no connector at all (can't be satisfied)

import { findKindsByCapability, type Capability } from '../connectors/capabilities';
import type { RecipeRow, RecipeListItem } from './types';

export function decorateRunnable(rows: RecipeRow[], activeKinds: ReadonlySet<string>): RecipeListItem[] {
  return rows.map((row) => {
    const missingConnectors = row.connectorKinds.filter((k) => !activeKinds.has(k));

    // A soft capability is unmet only if NONE of the kinds that could provide it
    // are connected (e.g. recipe needs "SMS" and neither twilio nor whatsapp is on).
    const unmetCapabilities = row.capabilities.filter((cap) => {
      const providers = findKindsByCapability(cap as Capability);
      return providers.length > 0 && !providers.some((k) => activeKinds.has(k));
    });

    const unsupportedTools = row.unresolvedTools;
    const runnable =
      missingConnectors.length === 0 && unmetCapabilities.length === 0 && unsupportedTools.length === 0;

    return { ...row, runnable, missingConnectors, unsupportedTools };
  });
}
