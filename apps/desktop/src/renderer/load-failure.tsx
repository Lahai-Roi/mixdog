// What the page says when the code of something asked for could not be fetched: the connection failed, or the page is older than
// the release now served and its files are gone. Trying again answers the first, a reload the second.
import { showErrorToast } from './desktop-toast-emit';
import type { DeferredLoad } from './deferred-module';
import { ErrorNotice } from './ErrorNotice';
import { t } from './i18n';

const reload = (): void => window.location.reload();

/** Stands where a surface that must not go missing would be; nothing while its first load is on its way. */
export function LoadFailureNotice({ title, load }: { title: string; load: DeferredLoad<unknown> }) {
  if (!load.failure) return null;
  return (
    <ErrorNotice
      error={load.failure.error}
      title={title}
      summary={t('Could not draw this view')}
      recovery={t('Check the connection, then try again.')}
      onRetry={load.retry}
      retryDisabled={load.retrying}
      action={
        <button type="button" onClick={reload}>
          {t('Reload interface')}
        </button>
      }
    />
  );
}

/** Answers a press that opened nothing; pressing again tries again. */
export function showLoadFailureToast(name: string, error: unknown): void {
  showErrorToast(t("Couldn't open {{name}}.", { name }), error, {
    groupKey: `load-failure:${name}`,
    action: { label: t('Reload interface'), run: reload },
  });
}
