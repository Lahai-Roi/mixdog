import { useRef, useState } from 'react';

import { errorMessage } from '../editor-pane-session-errors';
import { fileDownloadFailureMessage, saveBlobOnDevice } from '../file-download-transfer';
import { t } from '../i18n';
import { safeLocalStorage } from '../local-storage';
import { ActionButton, Group, ResourceRow } from './capability-controls';
import type { PanelContext } from './capability-data';
import {
  applyClientValues,
  BUNDLE_FILE_MAX_BYTES,
  bundleFileName,
  CLIENT_SECTION,
  changeText,
  clientStorageChanged,
  clientValues,
  coreBundleText,
  defaultSelection,
  isConflict,
  isConflictFailure,
  orderSections,
  parseApplyResult,
  parseBundleText,
  parseExportResult,
  parsePreview,
  previewClientSection,
  refusesBundleText,
  selectable,
  serializeExportBundle,
  snapshotClientStorage,
  type BundleApplyResult,
  type BundleExportResult,
  type BundleParse,
  type BundlePreview,
  type BundleSectionPreview,
  type ClientStorageSnapshot,
  type ClientValues,
  type SettingsBundle,
} from './settings-bundle-contract';
import './settings-bundle-panel.css';

type BundleContext = Pick<PanelContext, 'run' | 'confirm' | 'notice' | 'pending'>;

interface Review {
  bundle: SettingsBundle;
  fileName: string;
  preview: BundlePreview;
  /** Core sections and this device's `client`, in display order. */
  sections: BundleSectionPreview[];
  client: ClientValues;
  clientSnapshot: ClientStorageSnapshot | null;
  selected: string[];
}

interface ImportHistory {
  /** Sections an import stopped by a conflict had already applied. */
  alreadyApplied: string[];
  archives: string[];
  warnings: string[];
}

const EMPTY_HISTORY: ImportHistory = { alreadyApplied: [], archives: [], warnings: [] };

type ClientOutcome = 'none' | 'applied' | 'skipped' | 'failed';

interface Outcome {
  core?: BundleApplyResult;
  client: ClientOutcome;
  clientError?: string;
}

function sectionLabel(id: string): string {
  switch (id) {
    case 'routes':
      return t('Models, roles and fallbacks');
    case 'workflow':
      return t('Workflow and collaboration');
    case 'style':
      return t('Output style and profile');
    case 'harness':
      return t('Instruction presets');
    case 'general':
      return t('General settings');
    case CLIENT_SECTION:
      return t('Display preferences on this device');
    default:
      return id;
  }
}

function statusText(section: BundleSectionPreview): string {
  switch (section.status) {
    case 'change':
      return t('Changes: {{n}}', { n: section.changes.length });
    case 'same':
      return t('No changes');
    case 'refused':
      return section.reason === 'desktopOnly' ? t('PC only') : t('Not allowed here');
    case 'invalid':
      return t('Not valid in this file');
    case 'absent':
      return t('Not in this file');
  }
}

function parseProblemText(parsed: Exclude<BundleParse, { ok: true }>): string {
  switch (parsed.problem) {
    case 'json':
      return t('This file is not a settings file (it is not valid JSON).');
    case 'format':
      return t('This file is not a Freedog settings file.');
    case 'version':
      return parsed.version !== undefined && parsed.version > 1
        ? t('This settings file was made by a newer version of Freedog. Update the app, then import it again.')
        : t('This settings file has a version this app cannot read.');
    case 'sections':
      return t('This settings file has no settings in it.');
  }
}

/** Settings → System: the settings bundle out to a file and back. */
export function SettingsBundleGroup({ context }: { context: BundleContext }) {
  const { run, confirm, notice, pending } = context;
  const picker = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState<'' | 'export' | 'preview' | 'apply'>('');
  const [error, setError] = useState('');
  const [exportWarnings, setExportWarnings] = useState<string[]>([]);
  const [history, setHistory] = useState<ImportHistory>(EMPTY_HISTORY);
  const [review, setReview] = useState<Review>();
  const [outcome, setOutcome] = useState<Outcome>();
  const blocked = Boolean(busy || pending);

  const exportBundle = async () => {
    setBusy('export');
    setError('');
    setExportWarnings([]);
    try {
      let exported: BundleExportResult | undefined;
      try {
        const value = await run('getInstructionFile', ['settings', 'bundle'], 'settings-bundle-export', false, true, 'throw');
        if (value === undefined) return;
        exported = parseExportResult(value);
      } catch (reason) {
        setError(t('Could not read the settings: {{message}}', { message: errorMessage(reason) }));
        return;
      }
      if (!exported) {
        setError(t('The core on the PC cannot export settings yet. Update Freedog on the PC.'));
        return;
      }
      const serialized = serializeExportBundle(exported, safeLocalStorage());
      if (!serialized.ok) {
        setError(t('The settings backup is too large to export (maximum 8 MB).'));
        return;
      }
      try {
        const saved = await saveBlobOnDevice(
          new Blob([serialized.text], { type: 'application/json' }),
          bundleFileName(new Date())
        );
        if (saved !== 'dismissed') {
          setExportWarnings([...new Set(serialized.warnings)]);
          notice(t('Settings exported.'), serialized.warnings.length ? 'warn' : undefined);
        }
      } catch (reason) {
        setError(fileDownloadFailureMessage(reason));
      }
    } finally {
      setBusy('');
    }
  };

  const previewBundle = async (bundle: SettingsBundle, fileName: string) => {
    setBusy('preview');
    setError('');
    setExportWarnings([]);
    setReview(undefined);
    setOutcome(undefined);
    try {
      let preview: BundlePreview | undefined;
      try {
        const value = await run(
          'saveInstructionFile',
          [{ group: 'settings', id: 'bundle', bundle: coreBundleText(bundle), dryRun: true }],
          'settings-bundle-preview',
          false,
          true,
          'throw'
        );
        if (value === undefined) return;
        preview = parsePreview(value);
      } catch (reason) {
        setError(
          refusesBundleText(reason)
            ? t('The core on the PC cannot import settings yet. Update Freedog on the PC.')
            : t('Could not preview the import: {{message}}', { message: errorMessage(reason) })
        );
        return;
      }
      if (!preview) {
        setError(t('The core on the PC cannot import settings yet. Update Freedog on the PC.'));
        return;
      }
      const storage = safeLocalStorage();
      const clientSection = bundle.sections[CLIENT_SECTION];
      const clientPreview = previewClientSection(clientSection, storage);
      const clientSnapshot = snapshotClientStorage(storage);
      const sections = orderSections([...preview.sections, clientPreview]);
      setReview({
        bundle,
        fileName,
        preview,
        sections,
        client: clientValues(clientSection) ?? {},
        clientSnapshot,
        selected: defaultSelection(sections),
      });
    } finally {
      setBusy('');
    }
  };

  const pickFile = async (file: File | undefined) => {
    if (!file) return;
    setError('');
    setExportWarnings([]);
    setHistory(EMPTY_HISTORY);
    setOutcome(undefined);
    if (typeof file.size === 'number' && file.size > BUNDLE_FILE_MAX_BYTES) {
      setReview(undefined);
      setError(t('This settings file is too large (maximum 8 MB).'));
      return;
    }
    let text: string;
    try {
      text = await file.text();
    } catch (reason) {
      setError(t('Could not read the file: {{message}}', { message: errorMessage(reason) }));
      return;
    }
    const parsed = parseBundleText(text);
    if (!parsed.ok) {
      setReview(undefined);
      setError(parseProblemText(parsed));
      return;
    }
    await previewBundle(parsed.bundle, file.name);
  };

  const apply = async (current: Review) => {
    const core = current.selected.filter((id) => id !== CLIENT_SECTION);
    const withClient = current.selected.includes(CLIENT_SECTION);
    setBusy('apply');
    setError('');
    setExportWarnings([]);
    let result: BundleApplyResult | undefined;
    const reviewAgain = async (applied: string[], archive?: string, warnings: string[] = []) => {
      setHistory((prev) => ({
        alreadyApplied: [...new Set([...prev.alreadyApplied, ...applied])],
        archives: archive && !prev.archives.includes(archive) ? [...prev.archives, archive] : prev.archives,
        warnings: warnings.length ? [...new Set([...prev.warnings, ...warnings])] : prev.warnings,
      }));
      notice(
        t('The settings changed while you were reviewing. The preview is updated; check it and import again.'),
        'warn'
      );
      setBusy('');
      await previewBundle(current.bundle, current.fileName);
    };
    try {
      if (withClient && clientStorageChanged(current.clientSnapshot, safeLocalStorage())) {
        await reviewAgain([]);
        return;
      }
      if (core.length) {
        try {
          const value = await run(
            'saveInstructionFile',
            [
              {
                group: 'settings',
                id: 'bundle',
                bundle: coreBundleText(current.bundle),
                dryRun: false,
                sections: core,
                expectedRevision: current.preview.revision,
              },
            ],
            'settings-bundle-apply',
            true,
            false,
            'throw'
          );
          if (value === undefined) return;
          result = parseApplyResult(value);
          if (!result) throw new Error(t('The core gave no import result.'));
        } catch (reason) {
          const message = errorMessage(reason);
          if (isConflict(message)) {
            await reviewAgain([]);
            return;
          }
          setError(t('Import failed: {{message}}', { message }));
          return;
        }
        if (isConflictFailure(result.failed)) {
          await reviewAgain(result.applied, result.archive, result.warnings ?? []);
          return;
        }
      }
      const next: Outcome = { core: result, client: 'none' };
      if (withClient) {
        const storage = safeLocalStorage();
        if (result?.failed) next.client = 'skipped';
        else if (!storage) {
          next.client = 'failed';
          next.clientError = t('This device has no storage for preferences.');
        } else if (clientStorageChanged(current.clientSnapshot, storage)) {
          await reviewAgain(result?.applied ?? [], result?.archive, result?.warnings ?? []);
          return;
        } else {
          try {
            applyClientValues(current.client, storage);
            next.client = 'applied';
          } catch (reason) {
            next.client = 'failed';
            next.clientError = errorMessage(reason);
          }
        }
      }
      setReview(undefined);
      setOutcome(next);
    } finally {
      setBusy('');
    }
  };

  const confirmApply = (current: Review) =>
    confirm({
      title: t('Import the selected settings?'),
      description: t(
        'The current settings are backed up automatically first, so nothing is lost. Selected: {{sections}}.',
        { sections: current.selected.map(sectionLabel).join(', ') }
      ),
      confirmLabel: t('Import'),
      onConfirm: () => apply(current),
    });

  const toggle = (id: string, on: boolean) =>
    setReview((current) =>
      current
        ? {
            ...current,
            selected: on
              ? [...new Set([...current.selected, id])]
              : current.selected.filter((entry) => entry !== id),
          }
        : current
    );

  return (
    <Group
      title={t('Settings backup')}
      description={t(
        'Save your settings to a file, or bring them back from one. API keys, logins, cookies and SSH or pairing keys are never included.'
      )}
      className="settings-bundle"
    >
      <ResourceRow
        className="settings-bundle-row"
        title={t('Export settings')}
        meta={t(
          "Models and roles, workflow, output style and profile, instruction presets, general settings and this device's display preferences, in one file."
        )}
        actions={
          <ActionButton disabled={blocked} onClick={() => void exportBundle()}>
            {busy === 'export' ? t('Exporting…') : t('Export')}
          </ActionButton>
        }
      />
      <ResourceRow
        className="settings-bundle-row"
        title={t('Import settings')}
        meta={t(
          'See what a file would change before anything is applied. The current settings are backed up automatically before the import.'
        )}
        actions={
          <ActionButton disabled={blocked} onClick={() => picker.current?.click()}>
            {busy === 'preview' ? t('Reading…') : t('Choose file')}
          </ActionButton>
        }
      />
      <input
        ref={picker}
        type="file"
        accept=".json,application/json"
        hidden
        onChange={(event) => {
          void pickFile(event.currentTarget.files?.[0]);
          event.currentTarget.value = '';
        }}
      />
      {error && (
        <p className="settings-bundle-note settings-bundle-note--error" role="alert">
          {error}
        </p>
      )}
      {exportWarnings.map((warning) => (
        <p key={warning} className="settings-bundle-note settings-bundle-note--warn">
          {warning}
        </p>
      ))}
      {!review &&
        !outcome &&
        history.archives.map((archive) => (
          <p key={archive} className="settings-bundle-note">
            {t('Backup of the previous settings:')} <code className="settings-bundle-path">{archive}</code>
          </p>
        ))}
      {!review &&
        !outcome &&
        history.warnings.map((warning) => (
          <p key={warning} className="settings-bundle-note settings-bundle-note--warn">
            {warning}
          </p>
        ))}
      {review && (
        <BundleReview
          review={review}
          history={history}
          busy={blocked}
          onToggle={toggle}
          onCancel={() => {
            setReview(undefined);
            setHistory(EMPTY_HISTORY);
          }}
          onApply={() => confirmApply(review)}
        />
      )}
      {outcome && (
        <BundleOutcome
          outcome={outcome}
          history={history}
          onClose={() => {
            setOutcome(undefined);
            setHistory(EMPTY_HISTORY);
          }}
        />
      )}
    </Group>
  );
}

function BundleReview({
  review,
  history,
  busy,
  onToggle,
  onCancel,
  onApply,
}: {
  review: Review;
  history: ImportHistory;
  busy: boolean;
  onToggle(id: string, on: boolean): void;
  onCancel(): void;
  onApply(): void;
}) {
  const { bundle, preview, sections, selected } = review;
  const app = bundle.app ?? {};
  const origin = [
    typeof app.name === 'string' ? app.name : '',
    typeof app.version === 'string' ? app.version : '',
    bundle.exportedAt ? new Date(bundle.exportedAt).toLocaleString() : '',
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <section className="settings-bundle-review" aria-label={t('Import preview')}>
      <div className="settings-bundle-file">
        <b>{review.fileName}</b>
        {origin && <span>{origin}</span>}
      </div>
      {history.alreadyApplied.length > 0 && (
        <p className="settings-bundle-note settings-bundle-note--warn">
          {t('Already imported before the settings changed: {{sections}}', {
            sections: history.alreadyApplied.map(sectionLabel).join(', '),
          })}
        </p>
      )}
      {history.archives.map((archive) => (
        <p key={archive} className="settings-bundle-note">
          {t('Backup of the previous settings:')} <code className="settings-bundle-path">{archive}</code>
        </p>
      ))}
      {history.warnings.map((warning) => (
        <p key={warning} className="settings-bundle-note settings-bundle-note--warn">
          {warning}
        </p>
      ))}
      {[...new Set(preview.warnings)].map((warning) => (
        <p key={warning} className="settings-bundle-note settings-bundle-note--warn">
          {warning}
        </p>
      ))}
      <ul className="settings-bundle-sections">
        {sections.map((section) => {
          const enabled = selectable(section);
          const checked = enabled && selected.includes(section.id);
          return (
            <li
              key={section.id}
              className="settings-bundle-section"
              data-section={section.id}
              data-status={section.status}
            >
              <label className="settings-bundle-section-head">
                <input
                  type="checkbox"
                  className="settings-check"
                  checked={checked}
                  disabled={!enabled || busy}
                  onChange={(event) => onToggle(section.id, event.currentTarget.checked)}
                />
                <span className="settings-bundle-section-name">{sectionLabel(section.id)}</span>
                <span className={`settings-bundle-tag settings-bundle-tag--${section.status}`}>
                  {statusText(section)}
                </span>
                {section.id === CLIENT_SECTION && (
                  <span className="settings-bundle-tag">{t('This device only')}</span>
                )}
              </label>
              {section.status === 'refused' && section.reason === 'desktopOnly' && (
                <p className="settings-bundle-note">{t('Import this part on the PC.')}</p>
              )}
              {section.status === 'refused' && section.reason && section.reason !== 'desktopOnly' && (
                <p className="settings-bundle-note">{section.reason}</p>
              )}
              {section.status === 'invalid' && section.reason === 'sizeLimit' && (
                <p className="settings-bundle-note">{t('Display preferences exceed the size limit.')}</p>
              )}
              {section.status === 'invalid' && section.reason && section.reason !== 'sizeLimit' && (
                <p className="settings-bundle-note">{section.reason}</p>
              )}
              {section.changes.length > 0 && (
                <details className="settings-bundle-changes">
                  <summary>{t('Show changes')}</summary>
                  <ul>
                    {section.changes.map((change) => (
                      <li key={change.key}>
                        <code>{change.key}</code>
                        <span className="settings-bundle-change">
                          <span className="settings-bundle-before">
                            {'before' in change ? changeText(change.before) : t('(not set)')}
                          </span>
                          <span aria-hidden="true">→</span>
                          <span className="settings-bundle-after">
                            {'after' in change ? changeText(change.after) : t('(removed)')}
                          </span>
                        </span>
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </li>
          );
        })}
      </ul>
      {preview.skipped.length > 0 && (
        <p className="settings-bundle-note">
          {t('Left out on purpose: {{sections}}', { sections: preview.skipped.map(sectionLabel).join(', ') })}
        </p>
      )}
      <div className="settings-bundle-actions">
        <ActionButton disabled={busy} onClick={onCancel}>
          {t('Cancel')}
        </ActionButton>
        <ActionButton primary disabled={busy || !selected.length} onClick={onApply}>
          {t('Import selected')}
        </ActionButton>
      </div>
    </section>
  );
}

function BundleOutcome({
  outcome,
  history,
  onClose,
}: {
  outcome: Outcome;
  history: ImportHistory;
  onClose(): void;
}) {
  const { core, client, clientError } = outcome;
  const applied = [
    ...new Set([...history.alreadyApplied, ...(core?.applied ?? []), ...(client === 'applied' ? [CLIENT_SECTION] : [])]),
  ];
  const archives = [...new Set([...history.archives, ...(core?.archive ? [core.archive] : [])])];
  const warnings = [...new Set([...history.warnings, ...(core?.warnings ?? [])])];
  return (
    <div className="settings-bundle-review settings-bundle-outcome" role="status">
      <p className="settings-bundle-note">
        {applied.length
          ? t('Imported: {{sections}}', { sections: applied.map(sectionLabel).join(', ') })
          : t('Nothing was imported.')}
      </p>
      {core?.failed && (
        <p className="settings-bundle-note settings-bundle-note--error">
          {t('Not imported: {{section}} ({{message}})', {
            section: sectionLabel(core.failed.section),
            message: core.failed.message,
          })}
        </p>
      )}
      {client === 'skipped' && (
        <p className="settings-bundle-note settings-bundle-note--warn">
          {t("This device's display preferences were left as they were because the import did not finish.")}
        </p>
      )}
      {client === 'failed' && (
        <p className="settings-bundle-note settings-bundle-note--error">
          {t("This device's display preferences could not be saved: {{message}}", { message: clientError ?? '' })}
        </p>
      )}
      {client === 'applied' && (
        <p className="settings-bundle-note">
          {t('Display preferences take full effect after the app is reopened.')}
        </p>
      )}
      {archives.map((archive) => (
        <p key={archive} className="settings-bundle-note">
          {t('Backup of the previous settings:')} <code className="settings-bundle-path">{archive}</code>
        </p>
      ))}
      {warnings.map((warning) => (
        <p key={warning} className="settings-bundle-note settings-bundle-note--warn">
          {warning}
        </p>
      ))}
      <div className="settings-bundle-actions">
        <ActionButton onClick={onClose}>{t('Close')}</ActionButton>
      </div>
    </div>
  );
}
