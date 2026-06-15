// WS-CONNECTORS-SDK — WhatsApp post-OAuth augmentation.
//
// Meta's Embedded Signup OAuth returns only an access_token. To call the
// Cloud API the runtime also needs phone_number_id; we discover it by
// walking the businesses → WABAs → phone_numbers graph. Side-effect-free
// (only GETs against Meta's Graph API).
//
// Multi-WABA / multi-number accounts: v1 picks the first phone number it
// finds and surfaces waba_id + display_phone_number so the operator can
// confirm in the Triggers tab. A future iteration can present a chooser
// before flipping the binding to active; today the auto-pick is the
// 99%-case (a fresh Embedded Signup link rarely owns more than one number).

const GRAPH_BASE = 'https://graph.facebook.com/v18.0';
const TIMEOUT_MS = 5000;

export interface WhatsappPhoneNumberAugmentation {
  phoneNumberId: string | null;
  wabaId: string | null;
  displayPhoneNumber: string | null;
  verifiedName: string | null;
}

interface MetaListResponse<T> { data?: T[]; error?: { message?: string; code?: number } }

async function metaGet<T>(path: string, accessToken: string): Promise<T> {
  const r = await fetch(`${GRAPH_BASE}${path}`, {
    headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const body = (await r.json().catch(() => null)) as (T & MetaListResponse<unknown>) | null;
  if (!r.ok || body?.error) {
    const msg = body?.error?.message ?? `Meta Graph API HTTP ${r.status}`;
    throw new Error(msg);
  }
  return body as T;
}

/** Walk businesses → owned WABAs → phone numbers and return the first
 *  phone number found. Throws on transport / Meta-error; returns
 *  `{ phoneNumberId: null, ... }` only when the walk succeeds but the
 *  account has zero phone numbers (operator hasn't added one yet). */
export async function fetchWhatsappPhoneNumber(accessToken: string): Promise<WhatsappPhoneNumberAugmentation> {
  const empty: WhatsappPhoneNumberAugmentation = {
    phoneNumberId: null, wabaId: null, displayPhoneNumber: null, verifiedName: null,
  };

  const biz = await metaGet<MetaListResponse<{ id: string }>>(
    '/me/businesses?fields=id,name&limit=25',
    accessToken,
  );
  const businesses = biz.data ?? [];
  for (const b of businesses) {
    const wabas = await metaGet<MetaListResponse<{ id: string }>>(
      `/${encodeURIComponent(b.id)}/owned_whatsapp_business_accounts?fields=id,name&limit=25`,
      accessToken,
    );
    for (const w of wabas.data ?? []) {
      const phones = await metaGet<MetaListResponse<{
        id: string;
        display_phone_number?: string;
        verified_name?: string;
      }>>(
        `/${encodeURIComponent(w.id)}/phone_numbers?fields=id,display_phone_number,verified_name&limit=25`,
        accessToken,
      );
      const first = phones.data?.[0];
      if (first?.id) {
        return {
          phoneNumberId: first.id,
          wabaId: w.id,
          displayPhoneNumber: first.display_phone_number ?? null,
          verifiedName: first.verified_name ?? null,
        };
      }
    }
  }
  return empty;
}
