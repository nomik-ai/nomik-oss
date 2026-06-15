// 📦 DATA — NOT logic. The cold-start typing lexicon, isolated from the classification code so the system
// follows its own first principle: the strong signals (TLD · RFC headers · behaviour · money pattern) and
// the DomainTypeStore (model-typed-per-domain + owner-confirmed, per-user) are the authority; THIS table is
// only the lowest-confidence fallback for a domain nothing else has typed yet. It is DATA: editable here,
// regenerable from an external ontology, and superseded the moment the model or the owner types a domain.
//
// Nothing in the typing LOGIC contains a language-bound word any more — the words live here, as data, and
// every consumer treats a hit as a weak `source: 'word'` verdict the resolver ranks below everything else.

export interface TypingLexicon {
  /** Consumer mail providers — a "this is a person" domain signal (domain data, not vocabulary). */
  consumerProviders: string[];
  /** Role / no-reply local-parts — the WEAK cold-start for automation (RFC headers + behaviour are primary). */
  roleLocals: string[];
  /** Finance local-parts → the weak cold-start for the financial tier (the money PATTERN is primary). */
  financeLocals: string[];
  /** Invoice subject words → weak cold-start (an amount + ISO-4217 currency is the primary invoice signal). */
  invoiceTerms: string[];
  /** Bank / payment domain stems → weak cold-start (a registry or the model is the real authority). */
  bankTerms: string[];
  /** Health / legal domain stems → weak cold-start for the `sensitive` tier (the model is the authority). */
  healthLegalTerms: string[];
  /** School / university domain stems → weak cold-start (the academic TLD convention is primary). */
  schoolTerms: string[];
  /** ISO-4217 currency codes the money pattern recognizes (a standard, language-independent). */
  currencyCodes: string[];
}

export const TYPING_LEXICON: TypingLexicon = {
  consumerProviders: [
    'gmail.com', 'googlemail.com', 'yahoo.com', 'yahoo.fr', 'ymail.com', 'hotmail.com', 'hotmail.fr',
    'outlook.com', 'outlook.fr', 'live.com', 'live.fr', 'msn.com', 'icloud.com', 'me.com', 'mac.com',
    'aol.com', 'protonmail.com', 'proton.me', 'gmx.com', 'gmx.fr', 'orange.fr', 'free.fr', 'wanadoo.fr',
    'laposte.net', 'sfr.fr', 'numericable.fr', 'hey.com', 'fastmail.com', 'zoho.com', 'pm.me',
  ],
  roleLocals: [
    'noreply', 'no-reply', 'no_reply', 'donotreply', 'do-not-reply', 'notifications', 'notification',
    'team', 'billing', 'support', 'hello', 'info', 'contact', 'admin', 'mailer', 'mailer-daemon',
    'news', 'newsletter', 'account', 'accounts', 'help', 'service', 'sales', 'marketing', 'bonjour',
    'invoice', 'invoices', 'receipt', 'receipts', 'payments', 'payment',
    'kontakt', 'contacto', 'contatto', 'equipe', 'equipo', 'vertrieb', 'ventas', 'soporte', 'hilfe',
    'aide', 'ayuda', 'kundendienst', 'atendimento', 'hallo', 'hola', 'ciao', 'ola',
  ],
  financeLocals: [
    'billing', 'invoice', 'invoices', 'receipt', 'receipts', 'payments', 'payment', 'accounting', 'accounts', 'finance',
    'facturation', 'facturacion', 'comptabilite', 'rechnung', 'buchhaltung', 'fakturierung', 'contabilidad', 'contabilita', 'paiement', 'zahlung',
  ],
  invoiceTerms: [
    'invoice', 'facture', 'rechnung', 'factura', 'fattura', 'fatura', 'factuur', 'quote', 'devis', 'angebot',
    'presupuesto', 'preventivo', 'orçamento', 'offerte', 'estimat', 'proforma', 'statement', 'relance',
    'mahnung', 'recordatorio', 'sollecito', 'aanmaning', 'beleg',
  ],
  bankTerms: [
    'bank', 'banque', 'banco', 'banca', 'sparkasse', 'volksbank', 'caisse', 'epargne', 'paypal', 'stripe',
    'revolut', 'wise', 'monzo', 'qonto', 'sumup', 'hsbc', 'barclays', 'santander', 'caixa',
  ],
  healthLegalTerms: [
    'clinic', 'clinique', 'clinica', 'klinik', 'hospital', 'hopital', 'ospedale', 'krankenhaus', 'sante',
    'salud', 'saude', 'medic', 'dentist', 'dental', 'pharma', 'psych', 'therap', 'avocat', 'lawyer',
    'juridi', 'notaire', 'abogado', 'avvocato', 'kanzlei',
  ],
  schoolTerms: [
    'ecole', 'école', 'school', 'schule', 'escuela', 'colegio', 'scuola', 'escola', 'academ', 'pronote',
    'college', 'collège', 'lycee', 'lycée', 'gymnasium', 'hochschule', 'univ', 'universidad', 'università',
    'universidade', 'instituto', 'kindergarten', 'kita', 'scol',
  ],
  currencyCodes: ['eur', 'usd', 'gbp', 'chf', 'sek', 'nok', 'dkk', 'pln', 'czk'],
};
