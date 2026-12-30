import { MAX_PROMPT_IMAGE_BASE64_LENGTH } from '../shared/prompt-limits';
import {
  attachmentDataLength,
  attachmentUnread,
  isFileKind,
  MAX_COMPOSER_ATTACHMENTS,
  MAX_INLINE_FILE_BASE64_TOTAL,
  MAX_INLINE_IMAGE_BASE64_TOTAL,
  MAX_INLINE_TEXT_TOTAL,
  type ComposerAttachment,
} from './composer-support';
import { t } from './i18n';
import { learnedRelayUplinkBinaryBytes } from './remote-shim-payload-limit';
import { isRemoteHostRenderer } from './remote-ui-projection';
import { uiNumber } from './ui-format';

const SUPPORTED_IMAGE_PATH = /\.(?:png|jpe?g|gif|webp)$/i;

export function isSupportedComposerImagePath(path: string): boolean {
  return SUPPORTED_IMAGE_PATH.test(String(path || '').trim());
}

const REMOTE_FRAME_RESERVE_BYTES = 8 * 1024;

export function remoteAttachmentLimitBytes(binaryCeiling: number | null): number | null {
  if (binaryCeiling === null) return null;
  return Math.max(0, Math.floor(((binaryCeiling - REMOTE_FRAME_RESERVE_BYTES) * 3) / 4));
}

export function remoteAttachmentSizeError(
  name: string,
  rawBytes: number,
  binaryCeiling: number | null = isRemoteHostRenderer() ? learnedRelayUplinkBinaryBytes() : null
): string {
  const limit = remoteAttachmentLimitBytes(binaryCeiling);
  if (limit === null || rawBytes <= limit) return '';
  const mb = (value: number) => `${(value / (1024 * 1024)).toFixed(value >= 1024 * 1024 ? 1 : 2)} MB`;
  return t("{{name}}: {{size}} is over this remote connection's {{limit}} limit per attachment.", {
    name,
    size: mb(rawBytes),
    limit: mb(limit),
  });
}

export function attachmentPolicy(
  currentAttachments: ComposerAttachment[],
  attachment: ComposerAttachment
): { error: string; oversized: boolean } {
  const refused = (error: string, oversized: boolean) => ({ error, oversized });
  const dataLength = attachmentDataLength(attachment);
  const remoteError = remoteAttachmentSizeError(
    attachment.name,
    attachment.kind !== 'text'
      ? Math.ceil((dataLength * 3) / 4)
      : attachmentUnread(attachment)
        ? dataLength
        : new TextEncoder().encode(attachment.data).length
  );
  if (remoteError) return refused(remoteError, true);
  if (currentAttachments.length >= MAX_COMPOSER_ATTACHMENTS) {
    return refused(t('Attach up to {{count}} items at a time.', { count: MAX_COMPOSER_ATTACHMENTS }), false);
  }
  const dataTotal = (matches: (item: ComposerAttachment) => boolean) =>
    [...currentAttachments, attachment].reduce(
      (sum, item) => sum + (matches(item) ? attachmentDataLength(item) : 0),
      0
    );
  if (dataTotal((item) => item.kind === 'text') > MAX_INLINE_TEXT_TOTAL) {
    return refused(t('Inline text attachments are too large together. Keep the total under 850 KB.'), true);
  }
  if (attachment.kind === 'image' && dataLength > MAX_PROMPT_IMAGE_BASE64_LENGTH) {
    return refused(t('{{name}}: use PNG, JPEG, GIF, or WebP under 12 MB.', { name: attachment.name }), true);
  }
  if (dataTotal((item) => item.kind === 'image') > MAX_INLINE_IMAGE_BASE64_TOTAL) {
    return refused(t('Attached images are too large together. Remove one or use smaller files.'), true);
  }
  if (dataTotal((item) => isFileKind(item.kind)) > MAX_INLINE_FILE_BASE64_TOTAL) {
    return refused(
      t('Attached PDFs, Office files, audio and video are too large together. Keep the total under 20 MB.'),
      true
    );
  }
  return refused('', false);
}

export function attachmentPolicyError(
  currentAttachments: ComposerAttachment[],
  attachment: ComposerAttachment
): string {
  return attachmentPolicy(currentAttachments, attachment).error;
}

const reportedOriginalErrors = new WeakSet<Promise<unknown>>();
const pendingRemovalListeners = new WeakMap<Promise<unknown>, Set<() => void>>();
const pendingPageCountCancels = new WeakMap<Promise<number>, () => void>();

export function registerPendingPageCountCancel(pending: Promise<number>, cancel: () => void): void {
  pendingPageCountCancels.set(pending, cancel);
}

export function claimOriginalUploadError(pending: Promise<unknown>): boolean {
  if (reportedOriginalErrors.has(pending)) return false;
  reportedOriginalErrors.add(pending);
  return true;
}

export function notifyPendingAttachmentRemoved(pending: Promise<unknown>): void {
  const listeners = pendingRemovalListeners.get(pending);
  if (!listeners) return;
  pendingRemovalListeners.delete(pending);
  for (const listener of listeners) listener();
}

export function cancelPendingPageCount(pending: Promise<number>): void {
  const cancel = pendingPageCountCancels.get(pending);
  if (!cancel) return;
  pendingPageCountCancels.delete(pending);
  cancel();
}

export function awaitWhileAttached<T>(
  pending: Promise<T>,
  isAttached: () => boolean
): Promise<{ removed: true } | { removed: false; value: T }> {
  if (!isAttached()) return Promise.resolve({ removed: true });
  return new Promise((resolve) => {
    let done = false;
    let listeners = pendingRemovalListeners.get(pending);
    if (!listeners) {
      listeners = new Set();
      pendingRemovalListeners.set(pending, listeners);
    }
    const onRemoved = () => {
      if (done) return;
      done = true;
      listeners?.delete(onRemoved);
      resolve({ removed: true });
    };
    listeners.add(onRemoved);
    void pending.then((value) => {
      if (done) return;
      done = true;
      listeners?.delete(onRemoved);
      resolve(isAttached() ? { removed: false, value } : { removed: true });
    });
  });
}

const PDF_PAGE_IMAGE_TOKENS = 1_568;
const ATTACHMENT_NOTICE_TOKENS = 60_000;

export function attachmentContextNotice(attachments: ComposerAttachment[]): string {
  const pdfs = attachments.filter((item) => item.kind === 'pdf');
  const pages = pdfs.reduce((sum, item) => sum + (item.pageCount || 0), 0);
  const tokens = pages * PDF_PAGE_IMAGE_TOKENS;
  if (tokens < ATTACHMENT_NOTICE_TOKENS) return '';
  return t(
    'The attached PDFs total about {{pages}} pages (~{{tokens}} tokens). If that is too much for the model, they stay on this computer and the model reads only the pages it needs.',
    { pages: uiNumber(pages), tokens: uiNumber(tokens) }
  );
}
