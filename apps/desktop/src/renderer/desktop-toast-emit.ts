import { t } from './i18n';
import type { Toast, ToastAction } from './desktop-types';
import { errorMessageText, errorWording, safeErrorDetails, type ScreenNotice, WordedError } from './ErrorNotice';

export const DESKTOP_TOAST_EVENT = 'mixdog:desktop-toast';
export const DESKTOP_TOAST_DISMISS_EVENT = 'mixdog:desktop-toast-dismiss';
export type DesktopToastTone = 'info' | 'success' | 'warn' | 'error';
let sequence = 0;
export type DesktopToastOptions = {
  scope?: string;
  groupKey?: string;
  lifetime?: 'event' | 'state';
  details?: string;
  headline?: boolean;
  action?: ToastAction;
};

export function showDesktopToast(
  text: string,
  tone: DesktopToastTone = 'info',
  options: DesktopToastOptions = {}
): string | undefined {
  const message = safeErrorDetails(text);
  if (!message || typeof window === 'undefined') return;
  const id = `renderer:${Date.now()}:${++sequence}`;
  window.dispatchEvent(
    new window.CustomEvent<Toast>(DESKTOP_TOAST_EVENT, {
      detail: { id, text: message, tone, ...options },
    })
  );
  return id;
}

/** An error toast headed by the app's own sentence; a raw error, if any, only behind "Show details". */
export function showErrorToast(
  headline: string,
  error?: unknown,
  options: Omit<DesktopToastOptions, 'details' | 'headline'> = {}
): string | undefined {
  const details = error === undefined ? '' : errorMessageText(error);
  return showDesktopToast(headline, 'error', { ...options, headline: true, ...(details ? { details } : {}) });
}

/** An error toast headed by its classification (a structured code or error kind) or `fallback`, the raw error
 *  behind "Show details"; an unclassified error with no fallback reads its raw text as it is. */
export function showLocalizedErrorToast(
  error: unknown,
  options: Omit<DesktopToastOptions, 'details' | 'headline'> & { fallback?: string } = {}
): string | undefined {
  const { fallback, ...rest } = options;
  if (error instanceof WordedError) {
    return showDesktopToast(error.message, 'error', { ...rest, headline: true });
  }
  const headline = errorWording(error) || fallback;
  if (headline) return showErrorToast(headline, error, rest);
  const raw = errorMessageText(error);
  if (raw) return showDesktopToast(raw, 'error', { ...rest, headline: true });
  return showErrorToast(t('Something went wrong.'), error, rest);
}

/** A screen notice as an error toast: its sentence as the headline, a raw cause behind "Show details". */
export function showNoticeToast(
  notice: ScreenNotice,
  options: Omit<DesktopToastOptions, 'details' | 'headline'> = {}
): string | undefined {
  if (typeof notice === 'string') return showDesktopToast(notice, 'error', { ...options, headline: true });
  return showErrorToast(notice.summary || notice.failed || t('Something went wrong.'), notice.error, options);
}
