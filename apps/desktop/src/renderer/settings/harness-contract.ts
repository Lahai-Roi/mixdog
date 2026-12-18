export interface HarnessBlock {
  id: string;
  dir: string;
  source: string;
  disabled: boolean;
  modified: boolean;
  userOverride: boolean;
  locked: boolean;
  bytes: number;
  tools: string[];
}

export interface HarnessPreset {
  group: 'harness';
  id: string;
  label: string;
  shipped: boolean;
  readOnly: boolean;
  active: boolean;
  base: string;
  mode: string;
  disabled: string[];
  appliesTo: Record<string, unknown>;
  inertKeys: string[];
  revision: string;
  contentRevision: string;
  problem?: string;
  diagnostics: string[];
  /** Present on a `getInstructionFile('harness', id)` answer only. */
  blocks?: HarnessBlock[];
}

export interface HarnessActive {
  group: 'harness';
  id: 'active';
  presetId: string;
  revision: string;
  problem?: string;
}

export interface HarnessRule {
  group: 'rule';
  id: string;
  presetId: string;
  blockId: string;
  label: string;
  body: string;
  defaultBody: string;
  userOverride: boolean;
  modified: boolean;
  disabled: boolean;
  readOnly: boolean;
  path?: string;
  problem?: string;
  revision: string;
}

export interface HarnessListing {
  active?: HarnessActive;
  presets: HarnessPreset[];
}

type Raw = Record<string, unknown>;

const object = (value: unknown): Raw | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Raw) : undefined;
const str = (value: unknown): string => (typeof value === 'string' ? value : '');
const optionalStr = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);
const flag = (value: unknown): boolean => value === true;
const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];

export function parseHarnessBlock(value: unknown): HarnessBlock | undefined {
  const raw = object(value);
  const id = str(raw?.id);
  if (!raw || !id) return undefined;
  const bytes = Number(raw.bytes);
  return {
    id,
    dir: str(raw.dir) || id.split('/')[0],
    source: str(raw.source),
    disabled: flag(raw.disabled),
    modified: flag(raw.modified),
    userOverride: flag(raw.userOverride),
    locked: flag(raw.locked),
    bytes: Number.isFinite(bytes) && bytes >= 0 ? bytes : 0,
    tools: strings(raw.tools),
  };
}

export function parseHarnessPreset(value: unknown): HarnessPreset | undefined {
  const raw = object(value);
  const id = str(raw?.id);
  if (raw?.group !== 'harness' || !id || id === 'active') return undefined;
  const preset: HarnessPreset = {
    group: 'harness',
    id,
    label: str(raw.label) || id,
    shipped: flag(raw.shipped),
    readOnly: flag(raw.readOnly) || flag(raw.shipped),
    active: flag(raw.active),
    base: str(raw.base),
    mode: str(raw.mode),
    disabled: strings(raw.disabled),
    appliesTo: object(raw.appliesTo) ?? {},
    inertKeys: strings(raw.inertKeys),
    revision: str(raw.revision),
    contentRevision: str(raw.contentRevision),
    problem: optionalStr(raw.problem),
    diagnostics: strings(raw.diagnostics),
  };
  if (Array.isArray(raw.blocks)) {
    preset.blocks = raw.blocks.map(parseHarnessBlock).filter((block): block is HarnessBlock => Boolean(block));
  }
  return preset;
}

export function parseHarnessActive(value: unknown): HarnessActive | undefined {
  const raw = object(value);
  if (raw?.group !== 'harness' || raw.id !== 'active') return undefined;
  return {
    group: 'harness',
    id: 'active',
    presetId: str(raw.presetId) || 'mixdog',
    revision: str(raw.revision),
    problem: optionalStr(raw.problem),
  };
}

/** The harness items of a `listInstructionFiles` answer. An older core lists
 *  none: `presets` is empty. */
export function parseHarnessListing(value: unknown): HarnessListing {
  const items = Array.isArray(value) ? value : [];
  const presets = items.map(parseHarnessPreset).filter((item): item is HarnessPreset => Boolean(item));
  const active = items.map(parseHarnessActive).find(Boolean);
  if (active) {
    for (const preset of presets) preset.active = preset.id === active.presetId;
  }
  return { active, presets };
}

export function parseHarnessRule(value: unknown): HarnessRule | undefined {
  const raw = object(value);
  const id = str(raw?.id);
  if (raw?.group !== 'rule' || !id) return undefined;
  const blockId = str(raw.blockId) || id.split('/').slice(1).join('/');
  return {
    group: 'rule',
    id,
    presetId: str(raw.presetId) || id.split('/')[0],
    blockId,
    label: str(raw.label) || blockId,
    body: str(raw.body),
    defaultBody: str(raw.defaultBody),
    userOverride: flag(raw.userOverride),
    modified: flag(raw.modified),
    disabled: flag(raw.disabled),
    readOnly: flag(raw.readOnly),
    path: optionalStr(raw.path),
    problem: optionalStr(raw.problem),
    revision: str(raw.revision),
  };
}

export const ruleIdFor = (presetId: string, blockId: string): string => `${presetId}/${blockId}`;

const PRESET_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;
const RESERVED_PRESET_IDS = new Set(['active', 'mixdog', 'freedog', 'archive', 'lkg']);

export const isNewPresetId = (id: string): boolean => PRESET_ID.test(id) && !RESERVED_PRESET_IDS.has(id);

/** A free preset id for a clone named `name`: its Latin letters and digits,
 *  else `preset`, numbered when taken. */
export function presetIdFor(name: string, taken: Iterable<string>): string {
  const slug = name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+/, '')
    .slice(0, 28)
    .replace(/-+$/, '');
  const stem = slug || 'preset';
  const used = new Set(taken);
  for (let n = 1; ; n += 1) {
    const id = n === 1 && stem !== 'preset' ? stem : `${stem}-${n}`;
    if (isNewPresetId(id) && !used.has(id)) return id;
  }
}

export const LEAD_IDENTITY = '- You are Mixdog, a coding agent.';
const LEAD_IDENTITY_LINE = /^- You are Mixdog, a coding agent\.\n/m;
const TOOL_MARKER = /^[ \t]*<!--[ \t]*tools:[ \t]*([^>]*?)[ \t]*-->[ \t]*$/;

/** The tools a `<!-- tools: … -->` line names; `null` for any other line. */
export function markerTools(line: string): string[] | null {
  const match = TOOL_MARKER.exec(line);
  if (!match) return null;
  return match[1]
    .split(',')
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean);
}

const lines = (body: string): string[] => body.split(/\r?\n/);
// The core splits on '\n' and drops one trailing '\r' per line (harness.rs `rule_body_problems`).
const coreLines = (body: string): string[] =>
  body.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));

function markedTools(body: string): Set<string> {
  return new Set(coreLines(body).flatMap((line) => markerTools(line) ?? []));
}

export type RuleProblem =
  | { kind: 'empty' }
  | { kind: 'nul' }
  | { kind: 'identity' }
  | { kind: 'marker'; line: number; text: string };

export interface RuleCheck {
  /** Refuse the save. */
  errors: RuleProblem[];
  /** Tools a Default marker names that no Draft marker names any more. */
  missingTools: string[];
}

function bodyProblems(blockId: string, body: string): RuleProblem[] {
  const trimmed = body.trim();
  if (!trimmed) return [{ kind: 'empty' }];
  if (body.includes('\0')) return [{ kind: 'nul' }];
  const errors: RuleProblem[] = [];
  if (blockId === 'lead/LEAD' && !LEAD_IDENTITY_LINE.test(trimmed.replaceAll('\r\n', '\n'))) {
    errors.push({ kind: 'identity' });
  }
  coreLines(body).forEach((line, index) => {
    const opened = line.trim().startsWith('<!--') && line.toLowerCase().includes('tools');
    if (opened && !markerTools(line)) errors.push({ kind: 'marker', line: index + 1, text: line.trim() });
  });
  return errors;
}

/** The core's checks of a rule body (harness.rs `rule_body_problems`), run before saving. */
export function checkRuleBody(blockId: string, body: string, defaultBody: string): RuleCheck {
  const kept = markedTools(body);
  const missingTools = [...markedTools(defaultBody)].filter((name) => !kept.has(name));
  return { errors: bodyProblems(blockId, body), missingTools };
}

const DIR_ORDER = ['shared', 'routes', 'lead'];
const dirRank = (dir: string) => {
  const rank = DIR_ORDER.indexOf(dir);
  return rank < 0 ? DIR_ORDER.length : rank;
};
const fileName = (blockId: string) => `${blockId.split('/').slice(1).join('/')}.md`;
const utf16Order = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

export interface DraftSection {
  dir: string;
  blockIds: string[];
  text: string;
}

/** Each directory's enabled block bodies joined in file-name order with a
 *  blank line, as the core joins a rules directory, before its tool-marker
 *  filtering. Blocks whose body is not loaded are left out. */
export function draftSections(
  blocks: readonly HarnessBlock[],
  bodies: Readonly<Record<string, string>>
): DraftSection[] {
  const dirs = [...new Set(blocks.map((block) => block.dir))].sort(
    (left, right) => dirRank(left) - dirRank(right) || utf16Order(left, right)
  );
  return dirs.map((dir) => {
    const included = blocks
      .filter((block) => block.dir === dir && !block.disabled && (bodies[block.id] ?? '') !== '')
      .sort((left, right) => utf16Order(fileName(left.id), fileName(right.id)));
    return {
      dir,
      blockIds: included.map((block) => block.id),
      text: included.map((block) => bodies[block.id]).join('\n\n'),
    };
  });
}

export interface DiffLine {
  kind: 'same' | 'add' | 'del';
  text: string;
}

const DIFF_CELL_LIMIT = 4_000_000;

/** A line diff of `before` → `after` (longest common subsequence). */
export function lineDiff(before: string, after: string): DiffLine[] {
  const left = lines(before);
  const right = lines(after);
  if (left.length * right.length > DIFF_CELL_LIMIT) {
    return [
      ...left.map((text) => ({ kind: 'del' as const, text })),
      ...right.map((text) => ({ kind: 'add' as const, text })),
    ];
  }
  const width = right.length + 1;
  const table = new Uint32Array((left.length + 1) * width);
  for (let i = left.length - 1; i >= 0; i -= 1) {
    for (let j = right.length - 1; j >= 0; j -= 1) {
      table[i * width + j] =
        left[i] === right[j]
          ? table[(i + 1) * width + j + 1] + 1
          : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < left.length && j < right.length) {
    if (left[i] === right[j]) {
      out.push({ kind: 'same', text: left[i] });
      i += 1;
      j += 1;
    } else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) {
      out.push({ kind: 'del', text: left[i] });
      i += 1;
    } else {
      out.push({ kind: 'add', text: right[j] });
      j += 1;
    }
  }
  while (i < left.length) out.push({ kind: 'del', text: left[i++] });
  while (j < right.length) out.push({ kind: 'add', text: right[j++] });
  return out;
}

export interface RequestSnapshotView {
  provider: string;
  model: string;
  system: string[];
  tools: { name: string; description: string }[];
}

/** `requestSnapshot` of a `toolsStatus` answer with `snapshot: true`. */
export function parseRequestSnapshot(value: unknown): RequestSnapshotView | undefined {
  const snapshot = object(object(value)?.requestSnapshot);
  if (!snapshot) return undefined;
  return {
    provider: str(snapshot.provider),
    model: str(snapshot.model),
    system: strings(snapshot.system),
    tools: (Array.isArray(snapshot.tools) ? snapshot.tools : [])
      .map(object)
      .filter((tool): tool is Raw => Boolean(tool && str(tool.name)))
      .map((tool) => ({ name: str(tool.name), description: str(tool.description) })),
  };
}

export interface HarnessPin {
  presetId?: string;
  revision?: string;
  appliedRevision?: string;
}

/** The harness fields a session header carries, from the first source that has them. */
export function harnessPin(...sources: unknown[]): HarnessPin {
  const pin: HarnessPin = {};
  for (const source of sources.map(object)) {
    if (!source) continue;
    pin.presetId ??= optionalStr(source.harnessPresetId);
    pin.revision ??= optionalStr(source.harnessRevision);
    pin.appliedRevision ??= optionalStr(source.harnessAppliedRevision);
  }
  return pin;
}

/** Whether a session's prompt is behind the preset's current content. */
export function revisionDrift(pin: HarnessPin, contentRevision: string): 'current' | 'behind' | 'unknown' {
  const applied = pin.appliedRevision ?? pin.revision;
  if (!applied || !contentRevision) return 'unknown';
  return applied === contentRevision ? 'current' : 'behind';
}
