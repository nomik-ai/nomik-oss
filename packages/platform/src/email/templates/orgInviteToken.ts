import { buildLayout } from './layout';
import type { RenderedEmail } from './types';

export interface OrgInviteTokenProps {
  readonly orgName?: string;
  readonly role: string;
  readonly acceptUrl: string;
  readonly ttlDays: number;
}

// New-user / token-bearing path for ORGANIZATION invites (the org sibling of workspace-invite-token).
// The accept link lands on /organizations?invite=<token> — the org-home reads the param, looks the invite
// up, and accepts once the invitee has signed up or logged in (POST /v1/organizations/invites/:token/accept).
export function renderOrgInviteToken(props: OrgInviteTokenProps): RenderedEmail {
  const where = props.orgName?.trim()
    ? `the "${props.orgName.trim()}" organization`
    : 'a Nomik organization';
  const { html, text } = buildLayout({
    preheader: `You're invited to ${where} as ${props.role}. Link valid for ${props.ttlDays} days.`,
    heading: "You're invited to an organization",
    paragraphs: [
      `You've been invited to join ${where} as ${props.role}.`,
      `Accept the invitation below — it works whether or not you already have a Nomik account. The link is valid for ${props.ttlDays} days.`
    ],
    button: { label: 'Accept invitation', url: props.acceptUrl },
    footerNote: "If you weren't expecting this invitation, you can safely ignore this email."
  });
  return { subject: "You're invited to a Nomik organization", html, text };
}
