// 🔴 PRESENTATION LAYER — Resend webhook receiver.
//
// Resend POSTs delivery events here (signed via Svix). Hard bounces and
// complaints are routed to the suppression list so future sendEmail() calls
// refuse to dispatch — this keeps sender reputation from degrading.
//
// Mounted at POST /v1/internal/email/webhook with express.raw() (the raw body
// is the signing input; express.json() would mutate it). No auth middleware:
// the Svix signature IS the auth.
//
// Status responses:
//   200 — recorded (or no-op for non-suppression events)
//   400 — malformed / unverified signature
//   500 — DB write blew up. Resend will retry; this is OK — INSERT is idempotent.

import { Request, Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import type { Logger } from 'winston';
import {
  ApiResponse,
  verifySvixSignature,
  SvixVerificationError,
  PostgresSuppressionList
} from '@nomik/platform';

const HEADER_ID = 'svix-id';
const HEADER_TIMESTAMP = 'svix-timestamp';
const HEADER_SIGNATURE = 'svix-signature';

interface ResendEvent {
  type?: string;
  created_at?: string;
  data?: {
    email_id?: string;
    from?: string;
    to?: string[] | string;
    subject?: string;
    bounce?: {
      type?: string;     // 'Permanent' | 'Transient' (case from Resend varies)
      subType?: string;
      message?: string;
    };
  };
}

export class EmailWebhookController {
  constructor(
    private readonly suppressionList: PostgresSuppressionList,
    private readonly webhookSecret: string,
    private readonly logger: Logger
  ) {
    this.handle = this.handle.bind(this);
  }

  async handle(req: Request, res: Response): Promise<void> {
    const requestId = uuidv4();
    const id = String(req.header(HEADER_ID) || '');
    const timestamp = String(req.header(HEADER_TIMESTAMP) || '');
    const signature = String(req.header(HEADER_SIGNATURE) || '');

    // req.body is a Buffer thanks to express.raw().
    const raw = req.body as Buffer | string | undefined;
    if (!raw || (typeof raw !== 'string' && !Buffer.isBuffer(raw))) {
      res.status(400).json(ApiResponse.problemDetails(
        'malformed-webhook', 'Webhook body missing', 400,
        'Webhook handler expects a raw body (mount with express.raw()).',
        req.originalUrl, { requestId }
      ));
      return;
    }

    try {
      verifySvixSignature({
        id, timestamp, signature,
        rawBody: raw,
        secret: this.webhookSecret
      });
    } catch (err) {
      if (err instanceof SvixVerificationError) {
        this.logger.warn('Webhook signature verification failed', { requestId, error: err.message });
        res.status(400).json(ApiResponse.problemDetails(
          'invalid-signature', 'Invalid webhook signature', 400,
          err.message, req.originalUrl, { requestId }
        ));
        return;
      }
      throw err;
    }

    let event: ResendEvent;
    try {
      event = JSON.parse(Buffer.isBuffer(raw) ? raw.toString('utf8') : raw);
    } catch {
      res.status(400).json(ApiResponse.problemDetails(
        'malformed-webhook', 'Webhook body is not valid JSON', 400,
        'Body failed to parse as JSON.', req.originalUrl, { requestId }
      ));
      return;
    }

    try {
      await this.dispatch(event, requestId);
      res.status(200).json({ received: true });
    } catch (err: any) {
      this.logger.error('Webhook dispatch failed', { requestId, error: err.message, eventType: event.type });
      // Return 500 so Resend retries — our INSERT is idempotent on email PK.
      res.status(500).json(ApiResponse.internalServerProblem(
        'Failed to process webhook',
        req.originalUrl,
        requestId
      ));
    }
  }

  private toAddresses(to: string[] | string | undefined): string[] {
    if (!to) return [];
    return (Array.isArray(to) ? to : [to])
      .map((x) => String(x).trim().toLowerCase())
      .filter((x) => x.length > 0);
  }

  private async dispatch(event: ResendEvent, requestId: string): Promise<void> {
    const type = String(event.type || '').toLowerCase();
    const addresses = this.toAddresses(event.data?.to);
    if (addresses.length === 0) {
      this.logger.info('Webhook event ignored — no recipient', { requestId, type });
      return;
    }

    if (type === 'email.bounced') {
      const bounceType = String(event.data?.bounce?.type || '').toLowerCase();
      // Only suppress on PERMANENT bounces. Transient = retry, suppressing
      // would block legitimate addresses (mailbox-full, greylisting, etc.).
      if (bounceType !== 'permanent') {
        this.logger.info('Transient bounce — not suppressing', { requestId, addresses, bounceType });
        return;
      }
      for (const email of addresses) {
        await this.suppressionList.suppress({
          email,
          reason: 'bounce',
          bounceType: 'permanent',
          source: 'resend',
          detail: event.data?.bounce?.message ?? null
        });
      }
      this.logger.warn('Suppressed addresses on hard bounce', { requestId, addresses });
      return;
    }

    if (type === 'email.complained') {
      for (const email of addresses) {
        await this.suppressionList.suppress({
          email,
          reason: 'complaint',
          source: 'resend',
          detail: null
        });
      }
      this.logger.warn('Suppressed addresses on complaint', { requestId, addresses });
      return;
    }

    // email.sent / email.delivered / email.delivery_delayed / email.opened /
    // email.clicked — informational only; no DB write today.
    this.logger.info('Webhook event acknowledged (no action)', { requestId, type });
  }
}
