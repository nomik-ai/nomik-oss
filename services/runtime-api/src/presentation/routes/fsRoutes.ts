// 🔴 PRESENTATION LAYER - Workspace IDE file routes (mounted under /api/sandbox).
//
// The /fs API the Workspace IDE (tree, viewer, panel, inline-in-chat) reads/writes through.

import express, { Router } from 'express';
import { Database, requireRole, workspaceContext, requireWorkspaceActive } from '@nomik/platform';
import { FileSystemController } from '../controllers/FileSystemController';

export function createFileRoutes(controller: FileSystemController, db: Database): Router {
  const router = Router();
  router.use(requireRole(db, 'member'));
  router.use(workspaceContext(db));
  router.use(requireWorkspaceActive(db));
  router.get('/fs/agents', (req, res) => controller.agents(req, res));
  router.get('/fs/list', (req, res) => controller.list(req, res));
  router.get('/fs/read', (req, res) => controller.read(req, res));
  router.get('/fs/raw', (req, res) => controller.raw(req, res));
  router.get('/fs/search', (req, res) => controller.search(req, res));
  router.put('/fs/write', (req, res) => controller.write(req, res));
  // Operator file-share into chat: raw binary upload (no multipart dep — the global express.json ignores
  // non-JSON bodies, so this route-level express.raw collects the bytes) + copy-private-into-shared.
  router.post('/fs/upload', express.raw({ type: () => true, limit: '25mb' }), (req, res) => controller.upload(req, res));
  router.post('/fs/copy', (req, res) => controller.copy(req, res));
  router.get('/fs/container/list', (req, res) => controller.containerList(req, res));
  router.get('/fs/container/read', (req, res) => controller.containerRead(req, res));
  return router;
}
