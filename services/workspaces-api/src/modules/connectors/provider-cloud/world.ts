// 🟣 PROVIDER-CLOUD — per-provider MUTABLE worlds, in each provider's REAL wire
// shape, all drawn from the shared business universe (mock/providers/_seed.ts:
// Northwind Trading Co., INVOICES INV-2001..2010, CUSTOMERS, VENDORS, PEOPLE) so a
// Stripe invoice, a Mercury deposit and a Slack message reference the SAME business.
// initXWorld() returns a fresh mutable object; writes mutate it (per-workspace via
// state.ts). Deterministic (no Date.now/Math.random — §_seed determinism rule).

import {
  INVOICES,
  CUSTOMERS,
  PEOPLE,
  OUR_COMPANY,
  customerByKey,
  invoiceDetail,
  epochSecDaysAgo,
  isoDaysAgo,
  slackTs,
  token,
} from '../mock/providers/_seed';

type Row = Record<string, unknown>;

// ── Stripe (api.stripe.com/v1) ────────────────────────────────────────────────

export interface StripeWorld {
  customers: Row[];
  invoices: Row[];
}

function stripeCustomerId(i: number): string {
  return `cus_${token('', i + 1, 14)}`;
}

export function initStripeWorld(): StripeWorld {
  const customers = CUSTOMERS.map((c, i) => ({
    id: stripeCustomerId(i),
    object: 'customer',
    name: c.name,
    email: c.contactEmail,
    description: `${c.name} (${c.city}, ${c.country})`,
    created: epochSecDaysAgo(120),
    currency: 'usd',
    livemode: false,
    metadata: { universe_key: c.key },
  }));
  const custIndex = new Map(CUSTOMERS.map((c, i) => [c.key, i]));
  const invoices = INVOICES.map((inv, i) => {
    const cust = customerByKey(inv.customerKey);
    const paid = inv.status === 'paid';
    // Itemized lines + tax + terms (derived; subtotal + tax === total). subscription is set
    // for a recurring cycle, so "what recurs / MRR" reads off the Stripe surface too. Currency
    // stays 'usd' here (unchanged) — the cross-currency reconcile mismatch is sourced from QB's
    // CurrencyRef vs the EUR bank deposit; this projection only adds the line/tax/subscription depth.
    const currency = 'usd';
    const detail = invoiceDetail(inv, i);
    return {
      id: `in_${token('', i + 1, 16)}`,
      object: 'invoice',
      number: inv.number,
      customer: stripeCustomerId(custIndex.get(inv.customerKey) ?? 0),
      customer_name: cust.name,
      customer_email: cust.contactEmail,
      currency,
      status: paid ? 'paid' : 'open',
      subtotal: detail.subtotalCents,
      tax: detail.taxCents,
      total: inv.amountCents,
      amount_due: paid ? 0 : inv.amountCents,
      amount_paid: paid ? inv.amountCents : 0,
      amount_remaining: paid ? 0 : inv.amountCents,
      created: epochSecDaysAgo(inv.issuedDaysAgo),
      due_date: epochSecDaysAgo(inv.dueDaysAgo),
      paid,
      collection_method: 'send_invoice',
      subscription: detail.recurring ? `sub_${token('', i + 1, 14)}` : null,
      lines: {
        object: 'list',
        total_count: detail.lineItems.length,
        data: detail.lineItems.map((li, k) => ({
          id: `il_${token('', i * 10 + k + 1, 12)}`,
          object: 'line_item',
          description: li.description,
          quantity: li.qty,
          amount: li.amountCents,
          currency,
          price: { object: 'price', unit_amount: li.unitAmountCents, currency, type: detail.recurring ? 'recurring' : 'one_time', ...(detail.recurring ? { recurring: { interval: detail.recurring.interval } } : {}) },
        })),
      },
      metadata: { terms: detail.terms, ...(detail.recurring ? { recurring_plan: detail.recurring.planKey, recurring_interval: detail.recurring.interval } : {}) },
      livemode: false,
    };
  });
  return { customers, invoices };
}

// ── Mercury (api.mercury.com/api/v1) ──────────────────────────────────────────

export interface MercuryWorld {
  accounts: Row[];
  transactions: Row[];
}

export function initMercuryWorld(): MercuryWorld {
  const accounts: Row[] = [
    {
      id: token('acc_', 1, 20),
      name: 'Operating',
      nickname: 'Northwind Operating',
      legalBusinessName: OUR_COMPANY.legalName,
      accountNumber: '8800123456',
      routingNumber: '021000021',
      type: 'mercury',
      kind: 'checking',
      status: 'active',
      availableBalance: 201706.71,
      currentBalance: 201706.71,
      createdAt: isoDaysAgo(420),
      canReceiveTransactions: true,
    },
    {
      id: token('acc_', 2, 20),
      name: 'Savings',
      nickname: 'Northwind Reserve',
      legalBusinessName: OUR_COMPANY.legalName,
      accountNumber: '8800987654',
      routingNumber: '021000021',
      type: 'mercury',
      kind: 'savings',
      status: 'active',
      availableBalance: 750000.0,
      currentBalance: 750000.0,
      createdAt: isoDaysAgo(420),
      canReceiveTransactions: true,
    },
  ];
  const transactions: Row[] = INVOICES.filter((inv) => inv.status === 'paid').map((inv, i) => {
    const cust = customerByKey(inv.customerKey);
    return {
      id: token('txn_', i + 1, 20),
      amount: inv.amountCents / 100,
      status: 'sent',
      createdAt: isoDaysAgo(inv.dueDaysAgo),
      postedAt: isoDaysAgo(inv.dueDaysAgo),
      counterpartyName: cust.name,
      kind: 'incomingPayment',
      note: `Payment for ${inv.number}`,
      externalMemo: inv.number,
    };
  });
  return { accounts, transactions };
}

// ── Slack (slack.com/api, RPC) ────────────────────────────────────────────────

export interface SlackWorld {
  channels: Row[];
  users: Row[];
  messages: Record<string, Row[]>; // channelId → messages
}

export function initSlackWorld(): SlackWorld {
  const channels: Row[] = [
    { id: 'C0FINANCE', name: 'finance', is_channel: true, is_private: false, num_members: PEOPLE.length },
    { id: 'C0GENERAL', name: 'general', is_channel: true, is_private: false, num_members: PEOPLE.length },
    { id: 'C0SALES', name: 'sales', is_channel: true, is_private: false, num_members: PEOPLE.length },
  ];
  const users: Row[] = PEOPLE.map((p, i) => ({
    id: `U0${token('', i + 1, 6).toUpperCase()}`,
    name: p.key,
    real_name: p.name,
    is_bot: false,
    profile: { real_name: p.name, email: p.email, title: p.role },
  }));
  const overdue = INVOICES.filter((inv) => inv.status === 'overdue');
  const finance: Row[] = overdue.map((inv, i) => {
    const cust = customerByKey(inv.customerKey);
    return {
      type: 'message',
      user: users[i % users.length].id,
      text: `${cust.name} is overdue on ${inv.number} ($${(inv.amountCents / 100).toFixed(2)}).`,
      ts: slackTs(10 - i, i * 1200),
    };
  });
  return {
    channels,
    users,
    messages: { C0FINANCE: finance, C0GENERAL: [], C0SALES: [] },
  };
}
