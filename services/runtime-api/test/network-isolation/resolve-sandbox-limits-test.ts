#!/usr/bin/env tsx
// Unit coverage for DockerContainerService._resolveSandboxLimits — the env-overridable
// per-tier resource ceiling for agent sandboxes. Operator-confirmed contract: agents run on
// 200 MB + 0.5 CPU; defaults set 1.28× headroom at 256 MiB / 0.5 CPU (paired with V8
// --max-old-space-size knobs in the s6 run scripts); env knobs (AGENT_SANDBOX_CPUS /
// AGENT_SANDBOX_MEMORY / AGENT_SANDBOX_PIDS_LIMIT) let each Coolify host tune without a code change.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DockerContainerService } from '../../src/infrastructure/docker/DockerContainerService';

const KIB = 1024;
const MIB = 1024 * KIB;
const GIB = 1024 * MIB;

function withEnv<T>(env: Record<string, string | undefined>, fn: () => T): T {
  const prev: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  try { return fn(); }
  finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
}

test('defaults: with no env + no opts → 0.5 CPU / 256 MiB / 1000 PIDs', () => {
  withEnv({ AGENT_SANDBOX_CPUS: undefined, AGENT_SANDBOX_MEMORY: undefined, AGENT_SANDBOX_PIDS_LIMIT: undefined }, () => {
    const r = DockerContainerService._resolveSandboxLimits();
    assert.equal(r.cpus, 0.5);
    assert.equal(r.memoryBytes, 256 * MIB);
    assert.equal(r.pidsLimit, 1000);
  });
});

test('opts win over defaults when env is unset', () => {
  withEnv({ AGENT_SANDBOX_CPUS: undefined, AGENT_SANDBOX_MEMORY: undefined, AGENT_SANDBOX_PIDS_LIMIT: undefined }, () => {
    const r = DockerContainerService._resolveSandboxLimits({ cpus: '2.0', memory: '4GB', pids: 500 });
    assert.equal(r.cpus, 2.0);
    assert.equal(r.memoryBytes, 4 * GIB);
    assert.equal(r.pidsLimit, 500);
  });
});

test('env wins over opts (the per-tier escape hatch)', () => {
  withEnv({ AGENT_SANDBOX_CPUS: '1.5', AGENT_SANDBOX_MEMORY: '1GB', AGENT_SANDBOX_PIDS_LIMIT: '300' }, () => {
    const r = DockerContainerService._resolveSandboxLimits({ cpus: '8.0', memory: '32GB', pids: 5000 });
    assert.equal(r.cpus, 1.5);
    assert.equal(r.memoryBytes, 1 * GIB);
    assert.equal(r.pidsLimit, 300);
  });
});

test('mixed env: only AGENT_SANDBOX_MEMORY set — CPU + PIDs still come from opts/defaults', () => {
  withEnv({ AGENT_SANDBOX_CPUS: undefined, AGENT_SANDBOX_MEMORY: '256MB', AGENT_SANDBOX_PIDS_LIMIT: undefined }, () => {
    const r = DockerContainerService._resolveSandboxLimits({ cpus: '1.0' });
    assert.equal(r.cpus, 1.0);          // opts wins for CPU
    assert.equal(r.memoryBytes, 256 * MIB); // env wins for memory
    assert.equal(r.pidsLimit, 1000);    // default
  });
});

test('operator floor: 200 MB / 0.5 CPU configurable via env', () => {
  withEnv({ AGENT_SANDBOX_CPUS: '0.5', AGENT_SANDBOX_MEMORY: '200MB' }, () => {
    const r = DockerContainerService._resolveSandboxLimits();
    assert.equal(r.cpus, 0.5);
    assert.equal(r.memoryBytes, 200 * MIB);
  });
});

test('garbage / empty / zero env values fall through (sentinel behavior)', () => {
  withEnv({ AGENT_SANDBOX_CPUS: '', AGENT_SANDBOX_MEMORY: '', AGENT_SANDBOX_PIDS_LIMIT: '' }, () => {
    const r = DockerContainerService._resolveSandboxLimits();
    assert.equal(r.cpus, 0.5);
    assert.equal(r.memoryBytes, 256 * MIB);
    assert.equal(r.pidsLimit, 1000);
  });
  withEnv({ AGENT_SANDBOX_CPUS: 'banana', AGENT_SANDBOX_PIDS_LIMIT: 'NaN' }, () => {
    const r = DockerContainerService._resolveSandboxLimits();
    assert.equal(r.cpus, 0.5);
    assert.equal(r.pidsLimit, 1000);
  });
  withEnv({ AGENT_SANDBOX_CPUS: '0' }, () => {
    const r = DockerContainerService._resolveSandboxLimits();
    assert.equal(r.cpus, 0.5, 'CPUs=0 is sentinel for "fall through"');
  });
});

test('memory parser: GB / MB / KB / raw bytes', () => {
  assert.equal(DockerContainerService._parseMemoryLimit('1GB'), 1 * GIB);
  assert.equal(DockerContainerService._parseMemoryLimit('512MB'), 512 * MIB);
  assert.equal(DockerContainerService._parseMemoryLimit('200mb'), 200 * MIB);
  assert.equal(DockerContainerService._parseMemoryLimit('1024KB'), 1024 * KIB);
  assert.equal(DockerContainerService._parseMemoryLimit('1048576'), 1048576);
});
