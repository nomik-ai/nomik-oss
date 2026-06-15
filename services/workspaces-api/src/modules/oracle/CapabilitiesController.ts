// 🔴 PRESENTATION LAYER - WS7 §3 — GET /v1/capabilities endpoint.
//
// HTTP projection of the @nomik/platform/capabilities registry. THREE
// surfaces consume this:
//   • apps/console-web + apps/workspace-web — UI gates rendered from
//     `surfaces.ui` (which buttons exist, which require admin/owner role).
//   • The Oracle's MCP server (agent-runtime) — calls this on boot to know
//     which member_context.* / agent.* tools to expose.
//   • Scoped agent MCP servers — read `surfaces.agent` to filter the per-
//     agent toolset.
//
// Member-gated (any workspace member can read; the registry content isn't
// sensitive — it's "what the system can do", not "what the caller can do").
// The per-call permission decision is `can(principal, primitive, ctx)` from
// authz/ — still enforced server-side on every action; the UI uses this
// projection only for affordance hints (greyed buttons, etc.).

import type { Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import {
  ApiResponse,
  type AuthzRequest,
  PRIMITIVES,
  listPrimitivesForSurface,
  listPrimitivesForActor,
  getPrimitiveMeta,
  type PrimitiveId
} from '@nomik/platform';

export class CapabilitiesController {
  /** GET /v1/capabilities — returns the full registry + 3-surface projection
   *  + 3-actor projection. Stable shape; UI / Nomik MCP / agent MCP all
   *  read the same payload. */
  async getCapabilities(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    // Flatten PRIMITIVES into a list each entry carries its full meta — the
    // registry's structure-of-arrays is convenient for compile-time typing
    // but JSON consumers want an array-of-structures.
    const primitives = (Object.keys(PRIMITIVES) as PrimitiveId[]).map((id) => ({
      id,
      ...getPrimitiveMeta(id)
    }));
    res.status(200).json(ApiResponse.success({
      primitives,
      surfaces: {
        ui: listPrimitivesForSurface('ui'),
        oracle: listPrimitivesForSurface('oracle'),
        specialist: listPrimitivesForSurface('specialist')
      },
      actors: {
        human: listPrimitivesForActor('human'),
        oracle: listPrimitivesForActor('oracle'),
        specialist: listPrimitivesForActor('specialist')
      }
    }, requestId));
  }
}
