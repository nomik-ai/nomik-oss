// 📁 CONFIGURATION — committed per-env config (non-secret) + .env secrets.
//
// Non-secret config lives in `config/*.yaml` (committed, layered by APP_ENV);
// secrets stay in `.env` and are referenced from the YAML via ${VAR}. The merged
// result is validated by the schema below and FAILS FAST at boot. This is the
// single source of truth — the old inline process.env reads scattered across
// server.ts, RuntimeApiClient.ts, and TemplatesApiClient.ts are gone.
// See docs/specs/CONFIG-SYSTEM.md.
import 'dotenv/config';
import { z } from 'zod';
import {
  loadServiceConfig,
  findConfigDir,
  zPort,
  zBool,
  zNonEmpty,
  zStringArray,
} from '@nomik/platform';

const schema = z.object({
  port: zPort.default(3102),
  host: z.string().default('localhost'),

  database: z.object({
    host: z.string().default('localhost'),
    port: zPort.default(15432),
    database: z.string().default('agentworkspace_auth'),
    username: z.string().default('agentworkspace_app'),
    password: z.string().default('postgres'),
    searchPath: z.string().default('agent'),
    ssl: zBool.default(false),
    url: zNonEmpty.optional(),
  }),

  cors: z.object({
    origins: zStringArray.default(['http://localhost:3105']),
  }),

  peers: z.object({
    workspacesApiUrl: zNonEmpty.default('http://localhost:3103'),
    runtimeApiUrl: zNonEmpty.default('http://localhost:3104'),
  }),
});

const config = loadServiceConfig({
  service: 'agents-api',
  configDir: findConfigDir(__dirname),
  schema,
});

export default config;
