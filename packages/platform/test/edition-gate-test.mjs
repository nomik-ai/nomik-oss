#!/usr/bin/env node
// Open-core edition gate — assertCloudOnly() must refuse cloud-only (ee/)
// endpoints under EDITION=oss and pass through under the (default) cloud edition.
// Spec: docs/specs/CONSOLE-WORKSPACE-UNIFICATION.md §5.
import assert from 'node:assert'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { assertCloudOnly, isOssEdition, isCloudEdition } = require('../dist/index.js')

function fakeRes() {
  return {
    _status: null,
    _json: null,
    status(c) { this._status = c; return this },
    json(b) { this._json = b; return this },
  }
}

function run(edition) {
  const prev = process.env.EDITION
  if (edition === undefined) delete process.env.EDITION
  else process.env.EDITION = edition
  const mw = assertCloudOnly('Billing')
  const res = fakeRes()
  let nexted = false
  mw({ path: '/v1/billing/plans' }, res, () => { nexted = true })
  if (prev === undefined) delete process.env.EDITION
  else process.env.EDITION = prev
  return { nexted, status: res._status, body: res._json }
}

// EDITION=oss → refuse with a coded 403, do NOT call next().
const oss = run('oss')
assert.equal(oss.nexted, false, 'OSS billing must NOT pass through')
assert.equal(oss.status, 403, 'OSS billing must respond 403')
assert.ok(
  JSON.stringify(oss.body).includes('edition_cloud_only'),
  'OSS 403 must carry the edition_cloud_only code',
)

// EDITION=cloud → pass through, emit no response.
const cloud = run('cloud')
assert.equal(cloud.nexted, true, 'cloud edition must pass through')
assert.equal(cloud.status, null, 'cloud edition must not respond')

// Unset → defaults to cloud (fail-open to paid edition) → pass through.
const unset = run(undefined)
assert.equal(unset.nexted, true, 'unset EDITION defaults to cloud → pass through')

// Helper sanity.
process.env.EDITION = 'oss'
assert.equal(isOssEdition(), true)
assert.equal(isCloudEdition(), false)
delete process.env.EDITION
assert.equal(isCloudEdition(), true)

console.log('✓ edition-gate: OSS→403(edition_cloud_only) · cloud→passthrough · unset→cloud · helpers ok')
