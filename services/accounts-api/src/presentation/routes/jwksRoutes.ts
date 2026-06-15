// 🔴 PRESENTATION LAYER - PR6 JWKS endpoint.
//
// Standard OIDC discovery surface for RS256 verifiers. Other services + any
// external integration fetch `GET /.well-known/jwks.json`, cache by Cache-Control,
// and pick the right public key per token by matching the token's `kid` JWS
// header to a JWK's `kid`. Active + previous keys are both published — the
// overlap window during rotation is the gap between "new key starts signing"
// and "old tokens that the previous key signed have all expired".
//
// Unauthenticated by design — keys are non-secret. The endpoint must be served
// at the canonical well-known path so off-the-shelf JWKS clients work.

import { Router, type RequestHandler } from 'express';
import { createPublicKey } from 'node:crypto';
import { PostgresJwtKeyRepository } from '@infrastructure/repositories/PostgresJwtKeyRepository';
import type { PublishableKey } from '@domain/repositories/JwtKeyRepository';

interface Jwk {
  kty: string;        // key type — "RSA" for RS256
  use: 'sig';         // signature key
  alg: string;        // algorithm — "RS256"
  kid: string;        // key id, matched against the JWS header
  n: string;          // RSA modulus (base64url)
  e: string;          // RSA public exponent (base64url)
}

interface JwksDoc {
  keys: Jwk[];
}

/** Convert a PEM-encoded RSA public key into a JWK object. Node's KeyObject
 *  exports directly to JWK; we coerce + filter to the public-key fields the
 *  JWKS standard requires. */
function pemToJwk(key: PublishableKey): Jwk {
  const pub = createPublicKey({ key: key.publicPem, format: 'pem' });
  const jwk = pub.export({ format: 'jwk' }) as Record<string, string>;
  return {
    kty: jwk.kty ?? 'RSA',
    use: 'sig',
    alg: key.algorithm,
    kid: key.kid,
    n: jwk.n!,
    e: jwk.e!,
  };
}

export function createJwksRoutes(repo: PostgresJwtKeyRepository): Router {
  const router = Router();

  const handler: RequestHandler = async (_req, res): Promise<void> => {
    try {
      const publishable = await repo.listPublishable();
      const doc: JwksDoc = { keys: publishable.map(pemToJwk) };
      // 5-minute browser/proxy cache; verifiers that miss-by-kid will refetch
      // immediately (they ignore `max-age` on a miss). On rotation the active
      // key changes, the previous key stays published, so consumers see both
      // — no thundering-herd on rotation.
      res.setHeader('Cache-Control', 'public, max-age=300');
      res.setHeader('Content-Type', 'application/json');
      res.status(200).json(doc);
    } catch {
      // Fail closed — empty keyset rather than serving stale data.
      res.status(500).json({ keys: [] });
    }
  };

  // Mounted at /.well-known/jwks.json (the canonical OIDC discovery path).
  router.get('/jwks.json', handler);
  return router;
}
