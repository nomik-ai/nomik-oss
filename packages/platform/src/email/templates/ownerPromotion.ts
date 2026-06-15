import { buildLayout } from './layout';
import type { RenderedEmail } from './types';

export interface OwnerPromotionProps {
  readonly workspaceName?: string;
  readonly workspaceUrl: string;
}

// Sent when a member is promoted to owner. Idempotent owner→owner re-PUTs
// stay silent; the controller only triggers this on a real role transition.
export function renderOwnerPromotion(props: OwnerPromotionProps): RenderedEmail {
  const where = props.workspaceName?.trim()
    ? `the "${props.workspaceName.trim()}" workspace`
    : 'a Nomik workspace';
  const { html, text } = buildLayout({
    preheader: `You're now an owner of ${where}.`,
    heading: "You're now an owner",
    paragraphs: [
      `You've been promoted to owner of ${where}.`,
      "Owners can invite teammates, change roles, and configure the workspace."
    ],
    button: { label: 'Open workspace', url: props.workspaceUrl }
  });
  return { subject: "You're now an owner of a Nomik workspace", html, text };
}
