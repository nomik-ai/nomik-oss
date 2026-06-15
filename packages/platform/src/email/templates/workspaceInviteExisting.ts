import { buildLayout } from './layout';
import type { RenderedEmail } from './types';

export interface WorkspaceInviteExistingProps {
  readonly workspaceName?: string;
  readonly role: string;
  readonly workspaceUrl: string;
}

// Existing-user path: the invitee already has a Nomik account, so we drop them
// straight into the workspace. No token, no signup detour.
export function renderWorkspaceInviteExisting(
  props: WorkspaceInviteExistingProps
): RenderedEmail {
  const where = props.workspaceName?.trim()
    ? `the "${props.workspaceName.trim()}" workspace`
    : 'a Nomik workspace';
  const { html, text } = buildLayout({
    preheader: `You've been added to ${where} as ${props.role}.`,
    heading: "You've been added to a workspace",
    paragraphs: [
      `You've been added to ${where} as ${props.role}.`,
      'Open the workspace to see what your team is working on.'
    ],
    button: { label: 'Open workspace', url: props.workspaceUrl },
    footerNote: "If you weren't expecting this, you can safely ignore the email."
  });
  return { subject: "You've been added to a Nomik workspace", html, text };
}
