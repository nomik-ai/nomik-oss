// Smoke test: Verify NATS config in staging environment
process.env.APP_ENV = 'staging';
process.env.NATS_URL = 'nats://nats.prod:4222';
// Set required staging vars to avoid validation errors
process.env.JWT_SECRET = 'test-secret';
process.env.AGENT_API_TOKEN = 'test-token';
process.env.DATABASE_URL = 'postgresql://user:pass@localhost:5432/db';
process.env.ORACLE_ENGINE_BLOCK_ID = 'oracle-123';

import config from '../src/config/environment.ts';

console.log('STAGING ENVIRONMENT (with NATS_URL=nats://nats.prod:4222)');
console.log('nats.url:', config.nats.url);
console.log('nats.sandboxUrl:', config.nats.sandboxUrl);
console.log('nats.monitoringUrl:', config.nats.monitoringUrl);

// In staging: url should be the NATS_URL env var
// sandboxUrl should INHERIT from default.yaml (nats://nats:4222) constant
// because staging.yaml does NOT override it
if (config.nats.sandboxUrl !== 'nats://nats:4222') {
  throw new Error(`Expected sandboxUrl 'nats://nats:4222' (constant alias), got ${config.nats.sandboxUrl}`);
}

console.log('✓ Staging config passed - sandboxUrl is constant nats://nats:4222');
