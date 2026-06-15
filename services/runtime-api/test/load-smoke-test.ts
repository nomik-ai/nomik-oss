// Smoke test: Verify NATS config is loaded correctly in different environments

import config from '../src/config/environment.ts';

console.log('DEV ENVIRONMENT');
console.log('nats.url:', config.nats.url);
console.log('nats.sandboxUrl:', config.nats.sandboxUrl);
console.log('nats.monitoringUrl:', config.nats.monitoringUrl);

const expected = {
  url: 'nats://localhost:4222',
  sandboxUrl: 'nats://nats:4222',
  monitoringUrl: 'http://localhost:8222'
};

if (config.nats.url !== expected.url) {
  throw new Error(`Expected url ${expected.url}, got ${config.nats.url}`);
}
if (config.nats.sandboxUrl !== expected.sandboxUrl) {
  throw new Error(`Expected sandboxUrl ${expected.sandboxUrl}, got ${config.nats.sandboxUrl}`);
}
if (config.nats.monitoringUrl !== expected.monitoringUrl) {
  throw new Error(`Expected monitoringUrl ${expected.monitoringUrl}, got ${config.nats.monitoringUrl}`);
}

console.log('✓ Dev config passed');
