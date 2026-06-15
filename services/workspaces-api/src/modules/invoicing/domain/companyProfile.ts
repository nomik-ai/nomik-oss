// 🟢 DOMAIN LAYER — INVOICING ENGINE: the per-workspace seller identity + branding (the "from" of an
// invoice). Stored in workspace.invoice_company_profile (mig 266); read by the PDF renderer to brand the
// document and mapped to the Factur-X seller (BT-27/BT-31). All fields optional — an unset profile renders
// the clean default template (logo/seller block simply omitted).

import type { FacturXSeller } from './facturX';

/** The logo bytes + mime, ready for pdf-lib's embedPng/embedJpg. */
export interface CompanyLogo {
  bytes: Uint8Array;
  mime: string; // 'image/png' | 'image/jpeg'
}

/** The seller's company profile — every field nullable (a partial profile renders what it has). */
export interface CompanyProfile {
  legalName: string | null;
  /** Multi-line free text (newline-separated): street / city / region / postal / country. */
  address: string | null;
  /** ISO-3166-1 alpha-2 — the Factur-X seller postal-address country. */
  countryCode: string | null;
  vatId: string | null;
  /** Company/registration number (e.g. BRN) — printed in the footer. */
  registrationNumber: string | null;
  email: string | null;
  phone: string | null;
  website: string | null;
  accountHolder: string | null;
  bankName: string | null;
  iban: string | null;
  swiftBic: string | null;
  /** A short tagline shown under the company name. */
  description: string | null;
  logo: CompanyLogo | null;
}

/** The editable text fields (the logo is set through its own raw-bytes endpoint). A key set to `null`
 *  clears it; an absent key leaves the stored value untouched (PATCH semantics in the repository). */
export type CompanyProfilePatch = Partial<{
  legalName: string | null;
  address: string | null;
  countryCode: string | null;
  vatId: string | null;
  registrationNumber: string | null;
  email: string | null;
  phone: string | null;
  website: string | null;
  accountHolder: string | null;
  bankName: string | null;
  iban: string | null;
  swiftBic: string | null;
  description: string | null;
}>;

/** The text fields, in column order — the single source for the patch/serialize plumbing. */
export const COMPANY_PROFILE_TEXT_KEYS = [
  'legalName', 'address', 'countryCode', 'vatId', 'registrationNumber',
  'email', 'phone', 'website', 'accountHolder', 'bankName', 'iban', 'swiftBic', 'description',
] as const satisfies readonly (keyof CompanyProfilePatch)[];

/** Map a stored profile to the Factur-X seller (BT-27/BT-31). Returns undefined when there's nothing
 *  identifying — so the formatter keeps its placeholder rather than emitting an empty seller name. */
export function profileToSeller(profile: CompanyProfile | null): FacturXSeller | undefined {
  if (!profile) return undefined;
  const name = profile.legalName?.trim();
  if (!name && !profile.vatId && !profile.countryCode) return undefined;
  return {
    name: name || 'Your Business',
    vatId: profile.vatId?.trim() || undefined,
    countryCode: profile.countryCode?.trim() || undefined,
  };
}
