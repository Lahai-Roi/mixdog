/** FNV-1a over the whole text: one linear pass, no allocation. */
export function textHash(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

export const textIdentity = (value: unknown): string =>
  typeof value === 'string' ? `${value.length}.${textHash(value)}` : '0';

/** An output field on a tool row with a full-read ID and no folded result. */
export const outputOnly = (row: Record<string, unknown>): boolean =>
  typeof row.output === 'string' &&
  row.id != null &&
  row.id !== '' &&
  row.aggregate !== true &&
  !Object.hasOwn(row, 'result') &&
  !Object.hasOwn(row, 'rawResult');

/** What identifies the whole output and diff of a tool row (and of an aggregate's members): the host computes it over the uncut text
 *  and sends it on a cut row, so two revisions that differ only in the text the phone's copy leaves out do not look alike. */
export function wholeOutputRevision(row: Record<string, unknown>, identities?: Map<string, string>): string {
  const identity = (value: unknown): string => {
    if (!identities || typeof value !== 'string') return textIdentity(value);
    let held = identities.get(value);
    if (held === undefined) {
      held = textIdentity(value);
      identities.set(value, held);
    }
    return held;
  };
  const members = Array.isArray(row.toolMembers) ? row.toolMembers : [];
  return [row, ...members]
    .map((record) => {
      const fields = record && typeof record === 'object' ? (record as Record<string, unknown>) : {};
      const result = outputOnly(fields) ? fields.output : fields.result;
      return `${identity(result)}.${identity(fields.rawResult)}.${identity(fields.uiDiff)}`;
    })
    .join('|');
}
