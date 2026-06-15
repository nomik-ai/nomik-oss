// 🔴 PRESENTATION LAYER — runtime image identity + drift cache.
//
// AGENT-RUNTIME-IMAGE-VERSIONING.md §7.2 + §8. Exposes:
//   GET  /api/sandbox/runtime/build           → { latestImage, lastRefreshAt }
//   POST /api/sandbox/runtime/build/refresh   → re-inspect $AGENT_RUNTIME_IMAGE,
//                                                fan out `latest_image_updated`
//                                                on digest change (fleet-wide
//                                                drift surface refresh).

import { Request, Response } from 'express';
import { ApiResponse } from '@nomik/platform';
import type { RuntimeBuildService } from '../../infrastructure/messaging/RuntimeBuildService';

export class RuntimeBuildController {
  constructor(private readonly buildService: RuntimeBuildService) {}

  async getCurrent(_req: Request, res: Response): Promise<void> {
    const latestImage = this.buildService.getLatestImage();
    const lastRefreshAt = this.buildService.getLastRefreshAt()?.toISOString();
    res.json(ApiResponse.success({ latestImage, lastRefreshAt }));
  }

  async refresh(req: Request, res: Response): Promise<void> {
    try {
      const latestImage = await this.buildService.refresh();
      const lastRefreshAt = this.buildService.getLastRefreshAt()?.toISOString();
      res.json(ApiResponse.success({ latestImage, lastRefreshAt }));
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      res.status(500).json(ApiResponse.internalServerProblem(`runtime build refresh failed: ${message}`, req.path));
    }
  }
}
