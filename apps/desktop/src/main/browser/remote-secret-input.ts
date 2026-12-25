import { BROWSER_INPUT_FOCUS_MOVED } from '../../shared/browser-input-policy';
import type { DesktopRemoteBrowserFocusedField, DesktopRemoteBrowserPageInput } from '../../shared/contract-browser';
import { takesCode } from './remote-field';

/** Sends typed input on; what was typed for a secret field (`secretField`)
 *  only while that field has the focus, and not the Enter behind it either. */
export function createSecretInput<Page extends object>(
  /** null: it cannot be told. */
  focusOf: (page: Page, signal?: AbortSignal) => Promise<DesktopRemoteBrowserFocusedField | null>
) {
  /** By page: the field whose text was refused last. */
  const refused = new WeakMap<Page, string>();
  /** By page: the fields whose text moved the focus on to `at` (the boxes of a
   *  one-time code or a card's number), and whether each is one. A viewer still names the one
   *  it last saw. Sites mark only the first box, so such text goes on into any
   *  next one; a password only into one that takes a secret itself. */
  const passed = new WeakMap<Page, { fields: ReadonlyMap<string, boolean>; at: string }>();
  return async function dispatchSecret(
    page: Page,
    { type, secretField: field }: DesktopRemoteBrowserPageInput,
    dispatch: () => Promise<void>,
    signal?: AbortSignal
  ): Promise<void> {
    if (field === undefined || (type === 'key' && refused.get(page) !== field)) return dispatch();
    const focused = await focusOf(page, signal);
    const on = passed.get(page);
    const there = field
      ? focused !== null && (focused.id === field || (focused.id === on?.at && on.fields.has(field) && (focused.secret || on.fields.get(field) === true)))
      : focused === null || focused.secret;
    if (!there) {
      refused.set(page, field);
      throw new Error(BROWSER_INPUT_FOCUS_MOVED);
    }
    refused.delete(page);
    await dispatch();
    if (!focused?.id) return;
    void focusOf(page, signal).then(
      (next) => {
        if (!next?.id || next.id === focused.id) return;
        const fields = new Map(on?.at === focused.id ? on.fields : []).set(focused.id, takesCode(focused));
        passed.set(page, { fields, at: next.id });
      },
      () => undefined
    );
  };
}
