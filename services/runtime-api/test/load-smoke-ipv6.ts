// Smoke test: Verify NATS config with IPv6
process.env.NATS_URL = 'nats://[::1]:4222';

import config from '../src/config/environment.ts';

console.log('IPv6 ENVIRONMENT (NATS_URL=nats://[::1]:4222)');
console.log('nats.url:', config.nats.url);
console.log('nats.monitoringUrl:', config.nats.monitoringUrl);

if (config.nats.monitoringUrl !== 'http://[::1]:8222') {
  throw new Error(`Expected monitoringUrl 'http://[::1]:8222', got ${config.nats.monitoringUrl}`);
}

console.log('✓ IPv6 config passed - monitoringUrl correctly handles IPv6 brackets');
