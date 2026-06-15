// 📁 CONFIGURATION — committed per-env config (non-secret) + .env secrets.
//
// This service runs Docker session orchestration. The INFRA TOPOLOGY is modelled
// here (port, CORS, DB target, peer URLs, NATS endpoints) — the per-sandbox
// container tuning (AGENT_*/BROWSER_*/SANDBOX_*) and the Oracle engine block stay
// in env because they're injected per-spawn / live in the agent-creation hot path.
// Secrets stay in `.env`, referenced via ${VAR}. See docs/specs/CONFIG-SYSTEM.md.
import 'dotenv/config';
import { z } from 'zod';
import { loadServiceConfig, findConfigDir, zPort, zNonEmpty, zStringArray } from '@nomik/platform';

const schema = z.object({
  port: zPort.default(3104),

  cors: z.object({
    origins: zStringArray.default(['http://localhost:3104', 'http://localhost:3105']),
  }),

  database: z.object({
    host: z.string().default('localhost'),
    port: zPort.default(15432),
    database: z.string().default('sandbox_service'),
    user: z.string().default('postgres'),
    password: z.string().default('postgres'),
    searchPath: z.string().optional(),
    url: z.string().optional(),
  }),

  // HOST-side peer URLs — this service's own process calling sibling services.
  // The services run ON THE HOST in dev (pnpm dev) → localhost.
  peers: z.object({
    agentsApiUrl: z.string().default('http://localhost:3102'),
    workspacesApiUrl: z.string().default('http://localhost:3103'),
  }),

  // URLs FORWARDED INTO sandbox containers (CreateSessionUseCase env build).
  // A container's localhost is the container itself, so in dev these use
  // Docker's reach-the-host name (Linux-portable via the ExtraHosts
  // host-gateway mapping DockerContainerService sets at create). In deployed
  // tiers sandboxes share the service network → same URL as the host peers.
  sandbox: z.object({
    workspacesApiUrl: z.string().default('http://host.docker.internal:3103'),
    runtimeApiUrl: z.string().default('http://host.docker.internal:3104'),
  }),

  // Three DISTINCT NATS endpoints — historically conflated through one NATS_URL,
  // which silently injected the host's unreachable `localhost` into sandboxes:
  //   url        — the runtime-api HOST process → broker (localhost in dev).
  //   sandboxUrl — the in-CONTAINER agent → broker. ALWAYS the service-DNS name
  //                `nats://nats:4222`: the per-tenant network aliases NATS as
  //                `nats`, and dev compose names the container `nats`, so it
  //                resolves identically in dev + deployed (see DockerContainerService
  //                §ensureTenantNetwork "Aliases:[nats] is load-bearing"). NOT the
  //                host url — the sandbox reaches the broker via the alias, not
  //                whatever address the host happens to use.
  //   monitoringUrl — the HTTP monitoring endpoint (:8222). '' → derived from url.
  nats: z.object({
    url: zNonEmpty.default('nats://localhost:4222'),
    sandboxUrl: zNonEmpty.default('nats://nats:4222'),
    monitoringUrl: z.string().optional(),
  }),
});

/** nats://host:4222 → http://host:8222 (the universal NATS monitoring port).
 *  Handles IPv6 literals (nats://[::1]:4222 → http://[::1]:8222). */
function deriveNatsMonitoringUrl(natsUrl: string): string {
  const m = natsUrl.match(/^nats(?:\+tls)?:\/\/([^/]+)/);
  const hostport = m?.[1] ?? 'localhost:4222';
  const ipv6 = hostport.match(/^\[([^\]]+)\]/);
  const host = ipv6 ? `[${ipv6[1]}]` : (hostport.split(':')[0] ?? 'localhost');
  return `http://${host}:8222`;
}

const raw = loadServiceConfig({
  service: 'runtime-api',
  configDir: findConfigDir(__dirname),
  schema,
});

// Resolve the NATS derivations once, so every consumer reads a final value.
const config = {
  ...raw,
  nats: {
    url: raw.nats.url,
    sandboxUrl: raw.nats.sandboxUrl,
    monitoringUrl: (raw.nats.monitoringUrl || deriveNatsMonitoringUrl(raw.nats.url)).replace(/\/+$/, ''),
  },
};

export type AppConfig = typeof config;
export default config;
