import { buildLayout } from './layout';
import type { RenderedEmail } from './types';

export interface PasswordResetProps {
  readonly displayName: string;
  readonly resetUrl: string;
  readonly ttlMinutes: number;
}

export function renderPasswordReset(props: PasswordResetProps): RenderedEmail {
  const greeting = props.displayName?.trim() ? `Hi ${props.displayName.trim()},` : 'Hi there,';
  const { html, text } = buildLayout({
    preheader: `Reset your Nomik password. Link valid for ${props.ttlMinutes} minutes.`,
    heading: 'Reset your password',
    paragraphs: [
      greeting,
      `We received a request to reset your password. The link below is valid for ${props.ttlMinutes} minutes.`
    ],
    button: { label: 'Reset password', url: props.resetUrl },
    footerNote:
      "If you didn't request a password reset, you can safely ignore this email — your password won't be changed."
  });
  return { subject: 'Reset your password — Nomik', html, text };
}
