import { loginSiteLabel } from '../shared/login-site';
import type { Approval } from './desktop-types';
import { t } from './i18n';
import { asRecord } from './text-format';

/** The action kind's name: the card title and the remember row's "<agent>의 <action>". */
export function actionLabel(action: string): string {
  const labels: Record<string, string> = {
    comment: t('Post a comment'),
    review: t('Post a review'),
    message: t('Send a message'),
    email: t('Send an email'),
    publish: t('Publish a post'),
    form: t('Send a form'),
    payment: t('Confirm payment'),
    delete: t('Confirm permanent delete'),
    trash: t('Move to Trash'),
    browser_submit: t('Submit a form in the browser'),
    browser_post: t('Click a send or post button in the browser'),
    browser_upload: t('Upload files in the browser'),
  };
  return labels[action] || t('Tool approval required');
}

/** What a built-in tool does, in a few words ("Run a command"); '' for any other tool. */
export function toolActionNoun(name: string): string {
  const tool = name.toLowerCase();
  if (['shell', 'bash', 'powershell', 'exec', 'run_command'].includes(tool)) return t('Run a command');
  if (['edit', 'write', 'multi_edit', 'apply_patch', 'patch', 'notebook_edit'].includes(tool)) return t('Edit files');
  if (['web_fetch', 'web_search', 'fetch', 'http'].includes(tool)) return t('Network request');
  return '';
}

/** What a browser secret's bound field is: every one is a step of a sign-in (handoff.rs `SIGN_IN_FORMS`). */
const SIGN_IN_FORMS = ['login', 'password', 'new-password', 'otp'];

const plainWord = (text: string) =>
  text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '');

/** The site's own name as its page's title carries it: the part that reads as the host does, or what stands beside
 *  "Log in" in a two-part title. The host otherwise: any other title may name the page, not the site. */
function signInSiteName(url: string, pageTitle: string): string {
  const site = loginSiteLabel(url);
  const parts = pageTitle
    .split(/\s+[-–—|·•:»]+\s+/)
    .map((part) => part.trim())
    .filter(Boolean);
  const host = plainWord(site.split('.')[0]);
  const own = parts.find((part) => plainWord(part) === host);
  if (own) return own;
  const signIn = ['Log in', 'Login', 'Sign in', t('Log in'), t('Sign in')].map(plainWord);
  const others = parts.filter((part) => !signIn.includes(plainWord(part)));
  return parts.length === 2 && others.length === 1 ? others[0] : site;
}

/** The sign-in a request asks for, or null: a browser takeover made for one, or a browser secret whose page is known. */
export function signInRequest(kind: string, request: Record<string, unknown> | null) {
  const text = (key: string) => (typeof request?.[key] === 'string' ? String(request[key]).trim() : '');
  const secret = kind === 'secret';
  if (secret ? text('surface') === 'computer' || !SIGN_IN_FORMS.includes(text('form')) : text('purpose') !== 'login') {
    return null;
  }
  const url = text('url') || text('origin');
  let host: string;
  try {
    host = new URL(url).host;
  } catch {
    return null;
  }
  const site = signInSiteName(url, text('pageTitle'));
  let title = t('Sign in to {{site}}', { site });
  if (secret && text('form') === 'otp') title = t('Enter the {{site}} verification code', { site });
  if (secret && text('form') === 'new-password') title = t('Set a new password for {{site}}', { site });
  return {
    host,
    site,
    title,
    tab: text('tab'),
    opened: request?.opened === true,
    handsOver: secret && Boolean(text('url') || text('tab')),
  };
}

export function isApprovalSignIn(approval: Approval): boolean {
  const kind = String(approval.kind || 'approval');
  if (kind !== 'secret' && kind !== 'takeover') return false;
  return Boolean(signInRequest(kind, asRecord(kind === 'secret' ? approval.secret : approval.takeover)));
}

/** What an approval decided, named for the one line that reports it after
 *  another device answered ("Send an email"). */
export function approvalRecordLabel(approval: Approval): string {
  const kind = String(approval.kind || 'approval');
  if (kind === 'outbound') {
    const outbound = asRecord(approval.outbound);
    return actionLabel(String(outbound?.category || ''));
  }
  const signIn =
    kind === 'secret' || kind === 'takeover'
      ? signInRequest(kind, asRecord(kind === 'secret' ? approval.secret : approval.takeover))
      : null;
  if (signIn) return signIn.site;
  const args = asRecord(approval.args);
  const office =
    String(approval.name || '').toLowerCase() === 'office' &&
    ['commit', 'rollback', 'discard'].includes(String(args?.action || '').toLowerCase());
  if (office) return t('Office transaction review');
  if (kind === 'takeover') return t('Do it yourself');
  if (kind === 'secret') {
    const secret = asRecord(approval.secret);
    const form = String(secret?.form || '');
    const digits = Number(secret?.length) || 6;
    return form === 'otp' ? t('Verification code, {{n}} digits', { n: digits }) : t('Enter a secret');
  }
  if (kind === 'permission' || kind === 'connector') return t('Permission request');
  if (kind === 'approval') {
    const noun = toolActionNoun(String(approval.name || ''));
    if (noun) return noun;
  }
  return t('Tool approval required');
}
