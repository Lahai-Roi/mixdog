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
  /** Switched-off rules the app no longer has; they take no effect. */
  unknownDisabled: string[];
  /** Roles a role override gives this preset; absent on a core without role overrides. */
  activeRoles?: string[];
  /** Present on a `getInstructionFile('harness', id)` answer only. */
  blocks?: HarnessBlock[];
}

export interface HarnessActive {
  group: 'harness';
  id: 'active';
  presetId: string;
  /** Role id → preset id. Absent on a core without role overrides; `{}` when every role follows `presetId`. */
  roleOverrides?: Record<string, string>;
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
  /** Ids of archived presets, never given to a new one: conversations still run on them. */
  archivedIds: string[];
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
    unknownDisabled: strings(raw.unknownDisabled),
  };
  if (Array.isArray(raw.activeRoles)) preset.activeRoles = strings(raw.activeRoles);
  if (Array.isArray(raw.blocks)) {
    preset.blocks = raw.blocks.map(parseHarnessBlock).filter((block): block is HarnessBlock => Boolean(block));
  }
  return preset;
}

export function parseHarnessActive(value: unknown): HarnessActive | undefined {
  const raw = object(value);
  if (raw?.group !== 'harness' || raw.id !== 'active') return undefined;
  const active: HarnessActive = {
    group: 'harness',
    id: 'active',
    presetId: str(raw.presetId) || MIXDOG_PRESET,
    revision: str(raw.revision),
    problem: optionalStr(raw.problem),
  };
  const overrides = object(raw.roleOverrides);
  if (overrides) {
    active.roleOverrides = Object.fromEntries(
      Object.entries(overrides).filter((entry): entry is [string, string] => Boolean(entry[0]) && Boolean(str(entry[1])))
    );
  }
  return active;
}

export const LEAD_ROLE = 'lead';
export const MIXDOG_PRESET = 'mixdog';
const ASSIGNED_ROLE = '@assigned';

const LEAD_ONLY: readonly string[] = [LEAD_ROLE];
const presetRoleSets = new WeakMap<object, ReadonlySet<string>>();

/** The roles a preset's `appliesTo` lists; a preset that names none is Lead-only, as the core defaults it. */
function presetRoles(preset: Pick<HarnessPreset, 'appliesTo'>): ReadonlySet<string> {
  let roles = presetRoleSets.get(preset.appliesTo);
  if (!roles) {
    const listed = preset.appliesTo.roles;
    roles = new Set(Array.isArray(listed) ? strings(listed) : LEAD_ONLY);
    presetRoleSets.set(preset.appliesTo, roles);
  }
  return roles;
}

/** Whether `preset` steers `role` (harness.rs `role_matches`): the role is listed, or a delegated role was given the
 *  preset by its own override and the list holds `@assigned`. Mixdog default steers every role. Models still
 *  filter on top of this. */
export function presetAppliesToRole(preset: HarnessPreset, role: string, explicit: boolean): boolean {
  if (preset.id === MIXDOG_PRESET) return true;
  const roles = presetRoles(preset);
  return roles.has(role) || (explicit && role !== LEAD_ROLE && roles.has(ASSIGNED_ROLE));
}

/** The model patterns `preset` is limited to; none when it serves every model or names none. */
export function presetModels(preset: Pick<HarnessPreset, 'appliesTo'>): string[] {
  const models = preset.appliesTo.models;
  const listed = Array.isArray(models) ? strings(models) : [];
  return listed.includes('*') ? [] : listed;
}

/** The overrides to save: roles left to inherit are dropped, not stored. */
export function prunedRoleOverrides(overrides: Readonly<Record<string, string | undefined>>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(overrides).filter((entry): entry is [string, string] => Boolean(entry[0] && entry[1]))
  );
}

/** A role's value with no override: it follows the default preset. */
export const INHERITED = '';

export interface Assignment {
  presetId: string;
  overrides: Readonly<Record<string, string>>;
}

/** One edited field: the value picked, and the saved value it replaced. */
export interface AssignmentField {
  to: string;
  from: string;
}

/** Local edits over the saved assignment. Each keeps the value it replaced, so a rebase onto a newer save can tell
 *  a field another device changed from one only edited here. */
export interface AssignmentEdits {
  presetId?: AssignmentField;
  roles: Readonly<Record<string, AssignmentField>>;
}

export function savedAssignment(active: HarnessActive | undefined): Assignment {
  return { presetId: active?.presetId ?? MIXDOG_PRESET, overrides: active?.roleOverrides ?? {} };
}

export function editedAssignment(saved: Assignment, edits: AssignmentEdits | undefined): Assignment {
  if (!edits) return saved;
  const overrides = { ...saved.overrides };
  for (const [role, { to }] of Object.entries(edits.roles)) {
    if (to === INHERITED) delete overrides[role];
    else overrides[role] = to;
  }
  return { presetId: edits.presetId?.to ?? saved.presetId, overrides };
}

const savedRole = (saved: Assignment, role: string) => saved.overrides[role] ?? INHERITED;

/** `edits` without the fields that already match `saved`; undefined when none is left. */
export function settledEdits(edits: AssignmentEdits | undefined, saved: Assignment): AssignmentEdits | undefined {
  if (!edits) return undefined;
  const presetId = edits.presetId && edits.presetId.to !== saved.presetId ? edits.presetId : undefined;
  const roles = Object.fromEntries(
    Object.entries(edits.roles).filter(([role, field]) => field.to !== savedRole(saved, role))
  );
  if (!presetId && !Object.keys(roles).length) return undefined;
  const unchanged = presetId === edits.presetId && Object.keys(roles).length === Object.keys(edits.roles).length;
  return unchanged ? edits : { presetId, roles };
}

export function editDefault(edits: AssignmentEdits | undefined, saved: Assignment, to: string): AssignmentEdits {
  return { roles: edits?.roles ?? {}, presetId: { to, from: edits?.presetId?.from ?? saved.presetId } };
}

/** `to` is a preset id, or `INHERITED` to drop the role's override. */
export function editRole(
  edits: AssignmentEdits | undefined,
  saved: Assignment,
  role: string,
  to: string
): AssignmentEdits {
  const from = edits?.roles[role]?.from ?? savedRole(saved, role);
  return { presetId: edits?.presetId, roles: { ...edits?.roles, [role]: { to, from } } };
}

export interface AssignmentRebase {
  edits?: AssignmentEdits;
  /** Fields another device changed to something else: their edits are dropped for the latest value. */
  clashes: { presetId: boolean; roles: string[] };
}

/** `edits` moved onto `latest`: a field `latest` changed since it was edited takes the latest value; every other edit
 *  stays, so another device's changes to the fields left alone here are kept. */
export function rebaseEdits(edits: AssignmentEdits | undefined, latest: Assignment): AssignmentRebase {
  const changed = (field: AssignmentField, now: string) => now !== field.from && now !== field.to;
  const keep = (field: AssignmentField, now: string) => now === field.from;
  const presetClash = Boolean(edits?.presetId && changed(edits.presetId, latest.presetId));
  const roleEntries = Object.entries(edits?.roles ?? {});
  const presetId = edits?.presetId && keep(edits.presetId, latest.presetId) ? edits.presetId : undefined;
  const keptRoles = roleEntries.filter(([role, field]) => keep(field, savedRole(latest, role)));
  const unchanged = Boolean(edits) && presetId === edits?.presetId && keptRoles.length === roleEntries.length;
  const next = unchanged ? edits : { presetId, roles: Object.fromEntries(keptRoles) };
  return {
    edits: settledEdits(next, latest),
    clashes: {
      presetId: presetClash,
      roles: roleEntries.filter(([role, field]) => changed(field, savedRole(latest, role))).map(([role]) => role),
    },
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
  return { active, presets, archivedIds: strings(items.map(object).find((item) => item?.archivedIds)?.archivedIds) };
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
/** Names Windows reads as devices (harness.rs `is_device_name`): such a preset could not be exported. */
const DEVICE_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/;

export const isNewPresetId = (id: string): boolean =>
  PRESET_ID.test(id) && !RESERVED_PRESET_IDS.has(id) && !DEVICE_NAME.test(id);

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

export const LEAD_BLOCK = 'lead/LEAD';
export const LEAD_IDENTITY_BLOCK = 'lead/identity';

/** Whether an enabled `lead/identity` block with text carries the Lead identity, so `lead/LEAD` need not
 *  (harness.rs `composes_lead_identity`). */
export const presetCarriesLeadIdentity = (blocks: readonly HarnessBlock[]): boolean =>
  blocks.some((block) => block.id === LEAD_IDENTITY_BLOCK && !block.disabled && block.bytes > 0);

/** The preset new Lead conversations run on. */
export const leadPresetId = (active: HarnessActive | undefined): string =>
  active?.roleOverrides?.[LEAD_ROLE] ?? active?.presetId ?? MIXDOG_PRESET;

const GLOBAL_ROLE_BLOCKS: Record<string, string> = {
  lead: LEAD_BLOCK,
  'lead-identity': LEAD_IDENTITY_BLOCK,
  'lead-persona': 'lead/PERSONA',
};

/** Whether a conversation on a preset with these blocks does not read the global text `group`/`id`
 *  (setup_actions.rs `Pin::replaces`). */
export function presetReplacesText(
  blocks: readonly HarnessBlock[],
  group: 'shared' | 'role',
  id: string,
  custom = false
): boolean {
  const blockId = group === 'shared' ? `shared/${id}` : GLOBAL_ROLE_BLOCKS[id];
  if (!blockId || !blocks.length) return false;
  const own = blocks.find((block) => block.id === blockId && !block.disabled);
  return own ? own.source === 'preset' : !(custom || id === 'lead-persona');
}

export interface RuleCheckOptions {
  /** The preset's own `lead/identity` block carries the identity line. */
  leadIdentityProvided?: boolean;
}

function bodyProblems(blockId: string, body: string, options: RuleCheckOptions): RuleProblem[] {
  const trimmed = body.trim();
  if (!trimmed) return [{ kind: 'empty' }];
  if (body.includes('\0')) return [{ kind: 'nul' }];
  const errors: RuleProblem[] = [];
  if (
    blockId === LEAD_BLOCK &&
    !options.leadIdentityProvided &&
    !LEAD_IDENTITY_LINE.test(trimmed.replaceAll('\r\n', '\n'))
  ) {
    errors.push({ kind: 'identity' });
  }
  coreLines(body).forEach((line, index) => {
    const opened = line.trim().startsWith('<!--') && line.toLowerCase().includes('tools');
    if (opened && !markerTools(line)) errors.push({ kind: 'marker', line: index + 1, text: line.trim() });
  });
  return errors;
}

/** The core's checks of a rule body (harness.rs `rule_body_problems`), run before saving. */
export function checkRuleBody(
  blockId: string,
  body: string,
  defaultBody: string,
  options: RuleCheckOptions = {}
): RuleCheck {
  const kept = markedTools(body);
  const missingTools = [...markedTools(defaultBody)].filter((name) => !kept.has(name));
  return { errors: bodyProblems(blockId, body, options), missingTools };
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
