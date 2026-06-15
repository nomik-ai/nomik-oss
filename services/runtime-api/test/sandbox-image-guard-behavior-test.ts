// Behavior test — sandbox image-identity guard (INCIDENT-2026-06-02, Nomik permanently "offline").
//
// DockerContainerService.createContainer refuses to spawn an agent on an image that is not the
// s6-supervised sandbox runtime. The real sandbox image has `ENTRYPOINT ["/init"]`; the manual
// bootstrap placeholder (a BusyBox `sleep infinity` image) has no entrypoint and would run NO
// agent worker — yielding a "running" container with a dead agent that no liveness check reaps.
// We exercise the pure predicate the guard delegates to.
//
// Pure unit — no docker, no NATS, no PG.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { DockerContainerService } from '../src/infrastructure/docker/DockerContainerService';
import type { ImageInspectInfo } from '../src/domain/services/ContainerService';

const img = (entrypoint: string[] | null): ImageInspectInfo => ({
  digest: 'sha256:deadbeef', imageId: 'sha256:deadbeef', labels: {}, entrypoint,
});

test('the real s6 sandbox image (ENTRYPOINT ["/init"]) is spawnable', () => {
  assert.equal(DockerContainerService._imageIsSpawnable(img(['/init'])), true);
});

test('an absolute s6-overlay init path is spawnable', () => {
  assert.equal(DockerContainerService._imageIsSpawnable(img(['/package/admin/s6/command/init'])), true);
});

test('the BusyBox `sleep infinity` stub (no entrypoint) is REFUSED', () => {
  // The exact shape of the staging placeholder: Config.Entrypoint = null, Cmd = ["sleep","infinity"].
  assert.equal(DockerContainerService._imageIsSpawnable(img(null)), false);
});

test('an empty entrypoint is REFUSED', () => {
  assert.equal(DockerContainerService._imageIsSpawnable(img([])), false);
});

test('a non-/init entrypoint (e.g. a base image) is REFUSED', () => {
  assert.equal(DockerContainerService._imageIsSpawnable(img(['/bin/sh', '-c'])), false);
});
