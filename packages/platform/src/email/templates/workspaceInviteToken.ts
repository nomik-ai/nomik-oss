import { buildLayout } from './layout';
import type { RenderedEmail } from './types';

export interface WorkspaceInviteTokenProps {
  readonly workspaceName?: string;
  readonly role: string;
  readonly acceptUrl: string;
  readonly ttlDays: number;
}

// New-user / token-bearing path: the invitee may not have a Nomik account yet.
// The accept link lands on the public AcceptInvitePage which handles signup or
// login and then calls POST /v1/invites/:token/accept.
export function renderWorkspaceInviteToken(
  props: WorkspaceInviteTokenProps
): RenderedEmail {
  const where = props.workspaceName?.trim()
    ? `the "${props.workspaceName.trim()}" workspace`
    : 'a Nomik workspace';
  const { html, text } = buildLayout({
    preheader: `You're invited to ${where} as ${props.role}. Link valid for ${props.ttlDays} days.`,
    heading: "You're invited to a workspace",
    paragraphs: [
      `You've been invited to join ${where} as ${props.role}.`,
      `Accept the invitation below — it works whether or not you already have a Nomik account. The link is valid for ${props.ttlDays} days.`
    ],
    button: { label: 'Accept invitation', url: props.acceptUrl },
    footerNote: "If you weren't expecting this invitation, you can safely ignore this email."
  });
  return { subject: "You're invited to a Nomik workspace", html, text };
}
