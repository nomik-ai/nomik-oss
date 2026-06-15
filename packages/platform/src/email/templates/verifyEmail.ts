import { buildLayout } from './layout';
import type { RenderedEmail } from './types';

export interface VerifyEmailProps {
  readonly displayName: string;
  readonly verifyUrl: string;
  readonly ttlHours: number;
}

export function renderVerifyEmail(props: VerifyEmailProps): RenderedEmail {
  const greeting = props.displayName?.trim() ? `Hi ${props.displayName.trim()},` : 'Hi there,';
  const { html, text } = buildLayout({
    preheader: `Confirm your email to finish setting up Nomik. Link valid for ${props.ttlHours} hours.`,
    heading: 'Verify your email',
    paragraphs: [
      greeting,
      `Confirm your address so we know it's really you. The link below is valid for ${props.ttlHours} hours.`
    ],
    button: { label: 'Verify email', url: props.verifyUrl },
    footerNote: "If you didn't create a Nomik account, you can safely ignore this email."
  });
  return { subject: 'Verify your email — Nomik', html, text };
}
