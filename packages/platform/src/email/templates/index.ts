// Typed dispatcher over every transactional template. Add a template by:
//   1. dropping a `renderX` file in this directory, exporting its props type
//      and a `renderX(props): RenderedEmail` function;
//   2. extending TemplateMap below.
// The renderTemplate generic stays strongly-typed end-to-end.

import { renderVerifyEmail, type VerifyEmailProps } from './verifyEmail';
import { renderPasswordReset, type PasswordResetProps } from './passwordReset';
import {
  renderWorkspaceInviteExisting,
  type WorkspaceInviteExistingProps
} from './workspaceInviteExisting';
import {
  renderWorkspaceInviteToken,
  type WorkspaceInviteTokenProps
} from './workspaceInviteToken';
import { renderOwnerPromotion, type OwnerPromotionProps } from './ownerPromotion';
import { renderOrgInviteToken, type OrgInviteTokenProps } from './orgInviteToken';
import type { RenderedEmail } from './types';

export type TemplateMap = {
  'verify-email': VerifyEmailProps;
  'password-reset': PasswordResetProps;
  'workspace-invite-existing': WorkspaceInviteExistingProps;
  'workspace-invite-token': WorkspaceInviteTokenProps;
  'owner-promotion': OwnerPromotionProps;
  'org-invite-token': OrgInviteTokenProps;
};

export type TemplateName = keyof TemplateMap;

export function renderTemplate<K extends TemplateName>(
  name: K,
  props: TemplateMap[K]
): RenderedEmail {
  switch (name) {
    case 'verify-email':
      return renderVerifyEmail(props as VerifyEmailProps);
    case 'password-reset':
      return renderPasswordReset(props as PasswordResetProps);
    case 'workspace-invite-existing':
      return renderWorkspaceInviteExisting(props as WorkspaceInviteExistingProps);
    case 'workspace-invite-token':
      return renderWorkspaceInviteToken(props as WorkspaceInviteTokenProps);
    case 'owner-promotion':
      return renderOwnerPromotion(props as OwnerPromotionProps);
    case 'org-invite-token':
      return renderOrgInviteToken(props as OrgInviteTokenProps);
    default: {
      const exhaustive: never = name;
      throw new Error(`renderTemplate: unknown template '${exhaustive as string}'`);
    }
  }
}

export type { RenderedEmail } from './types';
export type { VerifyEmailProps } from './verifyEmail';
export type { PasswordResetProps } from './passwordReset';
export type { WorkspaceInviteExistingProps } from './workspaceInviteExisting';
export type { WorkspaceInviteTokenProps } from './workspaceInviteToken';
export type { OwnerPromotionProps } from './ownerPromotion';
export type { OrgInviteTokenProps } from './orgInviteToken';
