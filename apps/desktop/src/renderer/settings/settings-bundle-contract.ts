/** The core's settings bundle (`instructions/*` group `settings`, id `bundle`)
 *  plus the renderer-owned `client` section: this device's display preferences. */

export const BUNDLE_FORMAT = 'freedog-settings-bundle';
export const BUNDLE_SCHEMA_VERSION = 1;
export const CLIENT_SECTION = 'client';
export const CORE_SECTIONS = ['routes', 'workflow', 'style', 'harness', 'general'] as const;
/** Where the device's previous values go before an import overwrites them. */
export const CLIENT_BACKUP_KEY = 'freedog.settings-bundle.client-backup.v1';
export const BUNDLE_FILE_MAX_BYTES = 8 * 1024 * 1024;
export const CLIENT_VALUE_MAX_BYTES = 512 * 1024;
export const CLIENT_TOTAL_MAX_BYTES = 2 * 1024 * 1024;
export type SectionStatus = 'change' | 'same' | 'refused' | 'invalid' | 'absent';

export interface BundleChange {
  key: string;
  /** Absent: the key is not set now. */
  before?: unknown;
  /** Absent: the import removes the key (a member the merge drops). */
  after?: unknown;
}

export interface BundleSectionPreview {
  id: string;
  status: SectionStatus;
  reason?: string;
  changes: BundleChange[];
}

export interface BundlePreview {
  sections: BundleSectionPreview[];
  skipped: string[];
  warnings: string[];
  revision: string;
}

export interface BundleApplyResult {
  applied: string[];
  failed?: { section: string; message: string };
  archive?: string;
  warnings?: string[];
  revision: string;
}

export interface BundleExportResult {
  bundle: SettingsBundle;
  warnings: string[];
}

export interface SettingsBundle {
  format: typeof BUNDLE_FORMAT;
  schemaVersion: number;
  exportedAt?: string;
  app?: Record<string, unknown>;
  sections: Record<string, unknown>;
}

export type BundleParse =
  | { ok: true; bundle: SettingsBundle }
  | { ok: false; problem: 'json' | 'format' | 'version' | 'sections'; version?: number };

type Raw = Record<string, unknown>;

const object = (value: unknown): Raw | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Raw) : undefined;
const str = (value: unknown): string => (typeof value === 'string' ? value : '');
const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];

const STATUSES: readonly SectionStatus[] = ['change', 'same', 'refused', 'invalid', 'absent'];

/** A bundle as read from a file or the core: format and schema version checked. */
export function validateBundle(value: unknown): BundleParse {
  const raw = object(value);
  if (!raw || raw.format !== BUNDLE_FORMAT) return { ok: false, problem: 'format' };
  const version = raw.schemaVersion;
  if (version !== BUNDLE_SCHEMA_VERSION) {
    return { ok: false, problem: 'version', version: typeof version === 'number' ? version : undefined };
  }
  const sections = object(raw.sections);
  if (!sections) return { ok: false, problem: 'sections' };
  return {
    ok: true,
    bundle: {
      format: BUNDLE_FORMAT,
      schemaVersion: version,
      exportedAt: typeof raw.exportedAt === 'string' ? raw.exportedAt : undefined,
      app: object(raw.app),
      sections,
    },
  };
}

export function parseBundleText(text: string): BundleParse {
  let value: unknown;
  try {
    value = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    return { ok: false, problem: 'json' };
  }
  return validateBundle(value);
}

/** The bundle and any warnings of a `getInstructionFile('settings', 'bundle')` answer. */
export function parseExportResult(value: unknown): BundleExportResult | undefined {
  const raw = object(value);
  const parsed = validateBundle(raw?.bundle);
  if (!parsed.ok) return undefined;
  return { bundle: parsed.bundle, warnings: strings(raw?.warnings) };
}

/** The bundle of a `getInstructionFile('settings', 'bundle')` answer. */
export function exportedBundle(value: unknown): SettingsBundle | undefined {
  return parseExportResult(value)?.bundle;
}

function parseChange(value: unknown): BundleChange | undefined {
  const raw = object(value);
  const key = str(raw?.key);
  if (!raw || !key) return undefined;
  const change: BundleChange = { key };
  if ('before' in raw) change.before = raw.before;
  if ('after' in raw) change.after = raw.after;
  return change;
}

export function parseSectionPreview(value: unknown): BundleSectionPreview | undefined {
  const raw = object(value);
  const id = str(raw?.id);
  const status = STATUSES.find((entry) => entry === raw?.status);
  if (!raw || !id || !status) return undefined;
  return {
    id,
    status,
    reason: str(raw.reason) || undefined,
    changes: (Array.isArray(raw.changes) ? raw.changes : [])
      .map(parseChange)
      .filter((change): change is BundleChange => Boolean(change)),
  };
}

/** A dry-run answer; undefined when it carries no preview. The core's `client`
 *  entry, if any, is dropped: that section is previewed on this device. */
export function parsePreview(value: unknown): BundlePreview | undefined {
  const raw = object(value);
  const preview = object(raw?.preview);
  if (!raw || !preview || !Array.isArray(preview.sections)) return undefined;
  return {
    sections: preview.sections
      .map(parseSectionPreview)
      .filter((section): section is BundleSectionPreview => Boolean(section && section.id !== CLIENT_SECTION)),
    skipped: strings(preview.skipped),
    warnings: strings(preview.warnings),
    revision: str(raw.revision),
  };
}

export function parseApplyResult(value: unknown): BundleApplyResult | undefined {
  const raw = object(value);
  if (!raw || !Array.isArray(raw.applied)) return undefined;
  const failed = object(raw.failed);
  const warnings = strings(raw.warnings);
  return {
    applied: strings(raw.applied),
    failed: failed ? { section: str(failed.section), message: str(failed.message) } : undefined,
    archive: str(raw.archive) || undefined,
    ...(warnings.length ? { warnings } : {}),
    revision: str(raw.revision),
  };
}

/** Sections the user may pick: everything but refused, invalid and absent ones. */
export const selectable = (section: BundleSectionPreview): boolean =>
  section.status === 'change' || section.status === 'same';

/** The first selection: every section that would change something. */
export const defaultSelection = (sections: readonly BundleSectionPreview[]): string[] =>
  sections.filter((section) => section.status === 'change').map((section) => section.id);

const sectionRank = (id: string): number => {
  const rank = [...CORE_SECTIONS, CLIENT_SECTION].indexOf(id);
  return rank < 0 ? CORE_SECTIONS.length + 1 : rank;
};

export const orderSections = (sections: readonly BundleSectionPreview[]): BundleSectionPreview[] =>
  [...sections].sort((left, right) => sectionRank(left.id) - sectionRank(right.id));

export const isConflict = (message: string): boolean => /CONFLICT/.test(message);

/** An apply the core stopped part-way because the settings changed under it. */
export const isConflictFailure = (failed: BundleApplyResult['failed']): boolean =>
  Boolean(failed?.message.startsWith('INSTRUCTION_FILE_CONFLICT'));

/** Display and behavior preferences this device keeps in localStorage. Layout
 *  sizes, drafts, caches and per-session state stay out, as do pairing keys. */
export const CLIENT_PREFERENCE_KEYS: readonly string[] = [
  'mixdog.desktop.ui-language.v1',
  'mixdog.desktop-theme-preference',
  'mixdog.display-preference-source.v1',
  'mixdog.desktop.user-themes.v1',
  'mixdog.desktop.user-theme.v1',
  'mixdog.desktop.fonts.v1',
  'mixdog.desktop.chat-text-size.v1',
  'mixdog.desktop.composer-style.v1',
  'mixdog.desktop.route-label.v1',
  'mixdog.desktop.link-preview.v1',
  'mixdog.desktop.next-message-suggestion.v1',
  'mixdog.desktop.prompt-rail.v1',
  'mixdog.desktop.question-confirm.v1',
  'mixdog.desktop.time-format.v1',
  'mixdog.desktop.tool-activity-expansion.v1',
  'mixdog.desktop.session-tab-mode.v1',
  'mixdog.desktop.island-git-segments.v1',
  'mixdog.desktop.startup-view.v1',
  'mixdog.desktop.side-panel-mode.v1',
  'mixdog.desktop.side-panel-position.v1',
  'mixdog.desktop.session-info-display.v1',
  'mixdog.desktop.hidden-dock-icons.v1',
  'mixdog.desktop.terminal-scrollback.v1',
  'mixdog.desktop.usage-surface-mode.v1',
  'mixdog.review-diff-style.v1',
  'mixdog.scm-diff-style.v1',
  'mixdog.turn-review-diff-style.v1',
  'mixdog.session-diff-style.v1',
  'mixdog.desktop.skin.v1',
  'mixdog.desktop.skin-transparency-outer.v1',
  'mixdog.desktop.skin-transparency-main.v1',
  'mixdog.desktop.skin-plate.v1',
  'mixdog.desktop.skin-photo.v1',
  'mixdog.desktop.skin-accent.v1',
  'mixdog.desktop.skin-buddy.v1',
];

/** Never exported or imported, whatever the allowlist says: pairing and
 *  push credentials (remote-pairing-recovery.ts, remote-saved-pcs.ts,
 *  push-notification-bridge.ts) and this feature's own backup. */
const DENIED_CLIENT_KEYS = [/^mixdog\.remote-/, /^mixdog\.savedPcs$/, /^mixdog\.push-/, /^freedog\.settings-bundle\./];

const ALLOWED = new Set(CLIENT_PREFERENCE_KEYS);

/** What the user made, not a choice with a default: a file that has none never clears it. */
const CLIENT_COLLECTIONS: ReadonlySet<string> = new Set(['mixdog.desktop.user-themes.v1']);

export const isClientPreferenceKey = (key: string): boolean =>
  ALLOWED.has(key) && !DENIED_CLIENT_KEYS.some((pattern) => pattern.test(key));

type ReadStorage = Pick<Storage, 'getItem'>;
type WriteStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
function storedValue(storage: ReadStorage, key: string): string | null {
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

const utf8Encoder = new TextEncoder();
const byteLength = (text: string): number => utf8Encoder.encode(text).byteLength;

/** A device preference as a bundle holds it; null: unset, so its default is in force. */
export type ClientValues = Record<string, string | null>;

/** The `client` section of an export, omitting keys that cannot be read or exceed the per-key or total caps. */
export function exportClientSection(storage: ReadStorage | null): {
  section: { storage: ClientValues };
  warnings: string[];
} {
  const values: ClientValues = {};
  const warnings: string[] = [];
  let totalBytes = 0;
  if (storage) {
    for (const key of CLIENT_PREFERENCE_KEYS) {
      if (!isClientPreferenceKey(key)) continue;
      let value: string | null;
      try {
        value = storage.getItem(key);
      } catch {
        warnings.push(`${CLIENT_SECTION}.${key}: could not be read, left out`);
        continue;
      }
      if (value === null) {
        if (!CLIENT_COLLECTIONS.has(key)) values[key] = null;
        continue;
      }
      const bytes = byteLength(value);
      if (bytes > CLIENT_VALUE_MAX_BYTES) {
        warnings.push(`${CLIENT_SECTION}.${key}: larger than 512 KB, left out`);
        continue;
      }
      if (totalBytes + bytes > CLIENT_TOTAL_MAX_BYTES) {
        warnings.push(`${CLIENT_SECTION}.${key}: exceeds 2 MB device preference limit, left out`);
        continue;
      }
      totalBytes += bytes;
      values[key] = value;
    }
  }
  return { section: { storage: values }, warnings };
}

/** The `client` section of an export: the allowed preferences of this device. */
export function readClientSection(storage: ReadStorage | null): { storage: ClientValues } {
  return exportClientSection(storage).section;
}

function parseClientValues(
  section: unknown
): { ok: true; values: ClientValues } | { ok: false; reason?: 'sizeLimit' } {
  const values = object(object(section)?.storage);
  if (!values) return { ok: false };
  const allowed: ClientValues = {};
  let totalBytes = 0;
  for (const [key, value] of Object.entries(values)) {
    if (!isClientPreferenceKey(key)) continue;
    if (value === null) {
      if (!CLIENT_COLLECTIONS.has(key)) allowed[key] = null;
      continue;
    }
    if (typeof value !== 'string') continue;
    const bytes = byteLength(value);
    if (bytes > CLIENT_VALUE_MAX_BYTES) return { ok: false, reason: 'sizeLimit' };
    totalBytes += bytes;
    if (totalBytes > CLIENT_TOTAL_MAX_BYTES) return { ok: false, reason: 'sizeLimit' };
    allowed[key] = value;
  }
  return { ok: true, values: allowed };
}

/** The allowed values of an imported `client` section; undefined when
 *  the section is not shaped as an export writes it or exceeds size caps. */
export function clientValues(section: unknown): ClientValues | undefined {
  const parsed = parseClientValues(section);
  return parsed.ok ? parsed.values : undefined;
}

export function previewClientSection(section: unknown, storage: ReadStorage | null): BundleSectionPreview {
  if (section === undefined) return { id: CLIENT_SECTION, status: 'absent', changes: [] };
  const parsed = parseClientValues(section);
  if (!parsed.ok) {
    return {
      id: CLIENT_SECTION,
      status: 'invalid',
      ...(parsed.reason ? { reason: parsed.reason } : {}),
      changes: [],
    };
  }
  const changes: BundleChange[] = [];
  for (const [key, after] of Object.entries(parsed.values)) {
    const before = storage ? storedValue(storage, key) : null;
    if (before === after) continue;
    changes.push({ key, ...(before === null ? {} : { before }), ...(after === null ? {} : { after }) });
  }
  return { id: CLIENT_SECTION, status: changes.length ? 'change' : 'same', changes };
}

export type ClientStorageSnapshot = Record<string, string | null>;

export function snapshotClientStorage(
  storage: ReadStorage | null,
  keys: readonly string[] = CLIENT_PREFERENCE_KEYS
): ClientStorageSnapshot | null {
  if (!storage) return null;
  const snapshot: ClientStorageSnapshot = {};
  for (const key of keys) {
    if (isClientPreferenceKey(key)) snapshot[key] = storedValue(storage, key);
  }
  return snapshot;
}

export function clientStorageChanged(
  snapshot: Readonly<ClientStorageSnapshot> | null,
  storage: ReadStorage | null
): boolean {
  if (!snapshot) return storage !== null;
  if (!storage) return true;
  for (const [key, before] of Object.entries(snapshot)) {
    if (storedValue(storage, key) !== before) return true;
  }
  return false;
}

export interface ClientBackup {
  savedAt: string;
  /** Each key's value before the import; null: it was unset. */
  values: Record<string, string | null>;
}

/** How many earlier device backups CLIENT_BACKUP_KEY keeps; the oldest goes first. */
export const CLIENT_BACKUP_LIMIT = 5;

const isBackup = (value: unknown): value is ClientBackup => {
  const raw = object(value);
  return Boolean(raw && typeof raw.savedAt === 'string' && object(raw.values));
};

/** The kept device backups, oldest first; none when the slot is empty or unreadable. */
export function readClientBackups(storage: ReadStorage): ClientBackup[] {
  try {
    const backups = object(JSON.parse(storedValue(storage, CLIENT_BACKUP_KEY) ?? 'null'))?.backups;
    return Array.isArray(backups) ? backups.filter(isBackup) : [];
  } catch {
    return [];
  }
}

function restoreSlot(storage: WriteStorage, key: string, previous: string | null): void {
  try {
    if (previous === null) storage.removeItem(key);
    else storage.setItem(key, previous);
  } catch {
    // Best-effort rollback so the original write error still surfaces.
  }
}

/** Writes `values`, first adding the current value of every key it changes
 *  (null: was unset) to the backups under CLIENT_BACKUP_KEY, which keeps the
 *  newest CLIENT_BACKUP_LIMIT. Rolls back already-written keys if a write fails. */
export function applyClientValues(
  values: Readonly<ClientValues>,
  storage: WriteStorage,
  now: Date = new Date()
): string[] {
  const previous: Record<string, string | null> = {};
  for (const [key, value] of Object.entries(values)) {
    if (!isClientPreferenceKey(key)) continue;
    const before = storedValue(storage, key);
    if (before !== value) previous[key] = before;
  }
  const keys = Object.keys(previous);
  if (!keys.length) return [];
  const previousBackup = storedValue(storage, CLIENT_BACKUP_KEY);
  const backups = [...readClientBackups(storage), { savedAt: now.toISOString(), values: previous }];
  storage.setItem(CLIENT_BACKUP_KEY, JSON.stringify({ backups: backups.slice(-CLIENT_BACKUP_LIMIT) }));
  const written: string[] = [];
  try {
    for (const key of keys) {
      const value = values[key];
      if (value === null) storage.removeItem(key);
      else storage.setItem(key, value);
      written.push(key);
    }
  } catch (error) {
    for (let index = written.length - 1; index >= 0; index -= 1) {
      const key = written[index];
      restoreSlot(storage, key, previous[key]);
    }
    restoreSlot(storage, CLIENT_BACKUP_KEY, previousBackup);
    throw error;
  }
  return keys;
}

/** The export file: the core's bundle with this device's `client` section. */
export function bundleWithClient(bundle: SettingsBundle, storage: ReadStorage | null): SettingsBundle {
  return { ...bundle, sections: { ...bundle.sections, [CLIENT_SECTION]: readClientSection(storage) } };
}

/** What the core imports of a bundle, as one text: a text of any size reaches it (sized-call.ts), an object only up to one
 *  request frame. This device's own section stays here. */
export function coreBundleText(bundle: SettingsBundle): string {
  const { [CLIENT_SECTION]: _client, ...sections } = bundle.sections;
  return JSON.stringify({ ...bundle, sections });
}

/** Whether the core refused the bundle for coming as text: only one from before it could be sent so does. */
export function refusesBundleText(error: unknown): boolean {
  const failure = error as { message?: unknown; detail?: unknown; cause?: { detail?: unknown } } | null;
  if (String(failure?.message).includes('SETTINGS_BUNDLE_REFUSED: the bundle must be an object')) return true;
  const detail = object(failure?.detail) ?? object(failure?.cause?.detail);
  const data = object(detail?.data);
  // A text too large for one frame, which that core takes for this field in no other form.
  return data?.reason === 'invalidParams' && data.path === '/input/bundle';
}

export type ExportSerializeResult =
  | { ok: true; text: string; warnings: string[] }
  | { ok: false; problem: 'sizeLimit'; bytes: number };

/** Serializes the export bundle with size-capped device preferences and checks the 8 MiB file limit. */
export function serializeExportBundle(
  exported: BundleExportResult,
  storage: ReadStorage | null
): ExportSerializeResult {
  const { section, warnings: clientWarnings } = exportClientSection(storage);
  const bundle: SettingsBundle = {
    ...exported.bundle,
    sections: { ...exported.bundle.sections, [CLIENT_SECTION]: section },
  };
  const text = `${JSON.stringify(bundle, null, 2)}\n`;
  const bytes = byteLength(text);
  if (bytes > BUNDLE_FILE_MAX_BYTES) {
    return { ok: false, problem: 'sizeLimit', bytes };
  }
  return { ok: true, text, warnings: [...exported.warnings, ...clientWarnings] };
}

const pad = (value: number) => String(value).padStart(2, '0');

export const bundleFileName = (now: Date): string =>
  `freedog-settings-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}.json`;

export function changeText(value: unknown, limit = 120): string {
  if (value === '') return '""';
  const text = typeof value === 'string' ? value : (JSON.stringify(value) ?? String(value));
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > limit ? `${line.slice(0, limit - 1)}…` : line;
}
