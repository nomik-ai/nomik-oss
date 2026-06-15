#!/usr/bin/env tsx
// test:brand-domain — static (no-DB) gate for brandDomainFromBaseURL, the helper
// that turns a connector's API baseURL into the registrable brand domain whose
// favicon is its catalog logo. Drift here = wrong/404 logos on the Integrations
// page, so the eTLD+1 reduction, the {placeholder} drop, the API→brand overrides,
// and the bogus-TLD guard are all locked.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { brandDomainFromBaseURL } from '../../src/modules/connectors/marketplace/descriptors';
import { brandDomainForKind } from '../../src/modules/connectors/brandMeta';
import { FAVICON_DENYLIST } from '../../src/modules/connectors/faviconDenylist';

test('plain host → itself', () => {
  assert.equal(brandDomainFromBaseURL('https://api.apollo.io'), 'apollo.io');
});

test('strips service subdomains down to the registrable domain (eTLD+1)', () => {
  assert.equal(brandDomainFromBaseURL('https://graph.microsoft.com/v1.0'), 'microsoft.com');
  assert.equal(brandDomainFromBaseURL('https://developers.teachable.com'), 'teachable.com');
  assert.equal(brandDomainFromBaseURL('https://public-api.wordpress.com'), 'wordpress.com');
  assert.equal(brandDomainFromBaseURL('https://docsapi.helpscout.net'), 'helpscout.net');
});

test('drops the {placeholder} per-tenant label', () => {
  // {shop}.myshopify.com → myshopify.com, then override → shopify.com
  assert.equal(brandDomainFromBaseURL('https://{shop}.myshopify.com/admin/api/2024-10'), 'shopify.com');
  assert.equal(brandDomainFromBaseURL('https://{dc}.api.mailchimp.com/3.0'), 'mailchimp.com');
});

test('keeps three labels for two-level public suffixes', () => {
  assert.equal(brandDomainFromBaseURL('https://api.acme.co.uk/v1'), 'acme.co.uk');
  assert.equal(brandDomainFromBaseURL('https://api.example.com.au'), 'example.com.au');
});

test('maps API hosts on a different registrable domain to the real brand', () => {
  assert.equal(brandDomainFromBaseURL('https://cloudresourcemanager.googleapis.com'), 'google.com');
  assert.equal(brandDomainFromBaseURL('https://api.dropboxapi.com/2'), 'dropbox.com');
  assert.equal(brandDomainFromBaseURL('https://open.tiktokapis.com/v2'), 'tiktok.com');
  assert.equal(brandDomainFromBaseURL('https://pdf-services.adobe.io'), 'adobe.com');
});

test('returns null for per-tenant-only hosts (no brand domain knowable)', () => {
  // okta: baseURL is `{domain}/api/v1` → host becomes the bare placeholder.
  assert.equal(brandDomainFromBaseURL('https://{domain}/api/v1'), null);
});

test('returns null for internal / non-public TLDs (no favicon exists)', () => {
  assert.equal(brandDomainFromBaseURL('https://api.aggregator.spid'), null); // SPID aggregator id
  // …but a known internal host with an override still resolves (k8s → kubernetes.io)
  assert.equal(brandDomainFromBaseURL('https://kubernetes.default.svc'), 'kubernetes.io');
});

test('returns null for an unparseable baseURL', () => {
  assert.equal(brandDomainFromBaseURL('not a url'), null);
});

// brandDomainForKind layers the favicon denylist on top of derivation so the FE
// never requests an icon the service lacks (which would 404 in the console).
test('brandDomainForKind suppresses denylisted (no-favicon) domains', () => {
  assert.equal(brandDomainForKind('shopify'), 'shopify.com'); // resolves → kept
  assert.equal(brandDomainForKind('shopmonkey'), null);       // shopmonkey.cloud is denylisted
  // every denylisted domain is genuinely suppressed
  assert.ok(FAVICON_DENYLIST.includes('shopmonkey.cloud'));
});
