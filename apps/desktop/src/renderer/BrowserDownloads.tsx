import { Download, RotateCcw, X } from 'lucide-react';
import type { DesktopBrowserDownload, DesktopBrowserPageAction } from '../shared/contract';
import { t } from './i18n';
import { formatByteSize } from './worktree-branch-model';
import './desktop/browser-isolated-view.css';
import './file-download-panel.css';

function statusText({ state, received, total, folder }: DesktopBrowserDownload): string {
  if (state === 'done') return t('Saved to {{path}}', { path: folder });
  if (state === 'failed') return t('Unable to download the file');
  if (state === 'stopped') return t('Connection lost');
  const size = formatByteSize(received) || '0 B';
  return total ? `${size} / ${formatByteSize(total)}` : size;
}

/** What the person's own browsing downloads: how far each file is, and how it ended until it is dismissed. */
export function BrowserDownloads({
  downloads,
  control,
}: {
  downloads: readonly DesktopBrowserDownload[] | undefined;
  control(action: DesktopBrowserPageAction): Promise<unknown>;
}) {
  if (!downloads?.length) return null;
  return (
    <section className="browser-downloads" aria-label={t('Downloads')} aria-live="polite">
      {downloads.map((row) => {
        const { id, name, state } = row;
        const over = state === 'done' || state === 'failed';
        const nameId = `browser-download-${id}`;
        // The client shows a request that failed; the row stays as the host last described it.
        const act = (what: 'cancel' | 'resume' | 'dismiss') =>
          void control({ type: 'download', downloadId: id, act: what }).catch(() => {});
        return (
          <div className="file-download" key={id} data-status={state === 'stopped' ? 'failed' : state}>
            <Download size={14} aria-hidden="true" />
            <span className="file-download-name" id={nameId} title={name}>
              {name}
            </span>
            <span className="file-download-actions">
              {state === 'stopped' && (
                <button
                  type="button"
                  className="file-download-button"
                  aria-label={t('Retry download of {{name}}', { name })}
                  data-tooltip={t('Retry')}
                  onClick={() => act('resume')}
                >
                  <RotateCcw size={14} aria-hidden="true" />
                </button>
              )}
              <button
                type="button"
                className="file-download-button"
                aria-label={over ? t('Dismiss {{name}}', { name }) : t('Cancel download of {{name}}', { name })}
                data-tooltip={over ? t('Dismiss') : t('Cancel')}
                onClick={() => act(over ? 'dismiss' : 'cancel')}
              >
                <X size={14} aria-hidden="true" />
              </button>
            </span>
            <span className="file-download-status" role={state === 'failed' ? 'alert' : undefined}>
              {statusText(row)}
            </span>
            {state === 'running' && (
              <progress
                aria-labelledby={nameId}
                value={row.total ? Math.min(row.received, row.total) : undefined}
                max={row.total || 1}
              />
            )}
          </div>
        );
      })}
    </section>
  );
}
