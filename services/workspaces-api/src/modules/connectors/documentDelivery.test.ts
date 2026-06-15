/// <reference types="jest" />
import {
  encodeDocumentRef,
  decodeDocumentRef,
  connectorDocumentUrl,
  buildDeliverPayload,
  bytesFromSdkResult,
  type DocumentRef,
} from './documentDelivery';

const REF: DocumentRef = {
  kind: 'google_workspace',
  bindingId: 'bind_1',
  fetch: { action: 'drive_api', method: 'files.get', params: { fileId: 'F1', alt: 'media' } },
};

describe('connector document deliver-contract', () => {
  it('ref encode → decode roundtrips', () => {
    const enc = encodeDocumentRef(REF);
    expect(typeof enc).toBe('string');
    expect(decodeDocumentRef(enc)).toEqual(REF);
  });

  it('decode rejects garbage + malformed (no fetch / wrong types)', () => {
    expect(decodeDocumentRef('!!!not-json')).toBeNull();
    expect(decodeDocumentRef(Buffer.from('{}').toString('base64url'))).toBeNull();
    expect(decodeDocumentRef(Buffer.from('{"kind":"x","bindingId":"b"}').toString('base64url'))).toBeNull();
    expect(decodeDocumentRef(Buffer.from('{"kind":"x","bindingId":"b","fetch":{"action":"a"}}').toString('base64url'))).toBeNull();
  });

  it('buildDeliverPayload returns the contract shape (NO content) + a byte-route url', () => {
    const p = buildDeliverPayload({
      workspaceId: 'ws', kind: 'google_workspace', bindingId: 'bind_1',
      filename: 'q2.pdf', mimeType: 'application/pdf', sizeBytes: 1234,
      fetch: REF.fetch,
    });
    expect(p.filename).toBe('q2.pdf');
    expect(p.mimeType).toBe('application/pdf');
    expect(p.sizeBytes).toBe(1234);
    expect(p.url).toBe('/v1/workspaces/ws/connectors/google_workspace/document/' + p.documentId);
    // the server NEVER returns content — only metadata + url
    expect((p as unknown as Record<string, unknown>).text).toBeUndefined();
    expect((p as unknown as Record<string, unknown>).contentBase64).toBeUndefined();
    // documentId is the ref → decodes back to the byte-fetch
    expect(decodeDocumentRef(p.documentId)?.fetch.method).toBe('files.get');
  });

  it('connectorDocumentUrl shape', () => {
    expect(connectorDocumentUrl('ws', 'google_workspace', 'REF')).toBe(
      '/v1/workspaces/ws/connectors/google_workspace/document/REF',
    );
  });

  it('bytesFromSdkResult normalizes Buffer / Uint8Array / base64(url) string / {data}', () => {
    expect(bytesFromSdkResult(Buffer.from('hello'))?.toString()).toBe('hello');
    expect(bytesFromSdkResult(new Uint8Array([104, 105]))?.toString()).toBe('hi');
    expect(bytesFromSdkResult(Buffer.from('hi').toString('base64'))?.toString()).toBe('hi');
    expect(bytesFromSdkResult(Buffer.from('yo').toString('base64url'))?.toString()).toBe('yo');
    expect(bytesFromSdkResult({ data: Buffer.from('zz').toString('base64url') })?.toString()).toBe('zz');
    expect(bytesFromSdkResult(null)).toBeNull();
    expect(bytesFromSdkResult({ nope: 1 })).toBeNull();
  });
});
