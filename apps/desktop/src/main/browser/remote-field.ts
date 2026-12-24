import type { WebFrameMain } from 'electron';

import type { DesktopRemoteBrowserFocusedField } from '../../shared/contract-browser';

/** In one document or shadow tree: '' when no field has the focus, `<id>:`,
 *  `<id>:password` or `<id>:secret` (a one-time code) for a text field, or the
 *  element itself when it is a frame, or may hold the focus in a closed shadow root.
 *  An editable element is a text field too; such an element is asked itself (READ_INSIDE) once it holds neither. The field's value is never read. */
const READ_FOCUS = `(root, idOf) => {
  let field = root.activeElement;
  while (field?.shadowRoot?.activeElement) field = field.shadowRoot.activeElement;
  if (!field) return '';
  const editor = field.isContentEditable ? idOf(field) + ':' : '';
  if (field === document.body || field === document.documentElement) return editor;
  const name = field.localName;
  if (name !== 'input' && name !== 'textarea') {
    const opaque = name.includes('-') ||
      /^(iframe|frame|object|embed|article|aside|blockquote|div|footer|h[1-6]|header|main|nav|p|section|span)$/.test(name);
    return opaque && !field.shadowRoot ? field : editor;
  }
  const code = (field.getAttribute('autocomplete') ?? '').toLowerCase().split(/\\s+/).includes('one-time-code');
  return idOf(field) + ':' + (field.type === 'password' ? 'password' : code ? 'secret' : '');
}`;
/** A number that stays with the element, kept in the host's own script world. */
const NUMBER_OF = `(field) => {
  const fields = (globalThis.__mixdogFocusedFields ??= { ids: new WeakMap(), last: 0 });
  if (!fields.ids.has(field)) fields.ids.set(field, ++fields.last);
  return fields.ids.get(field);
}`;
const READ_DOCUMENT = `(${READ_FOCUS})(document, ${NUMBER_OF})`;
/** Of a shadow root: the focus in it. Of an element: whether it is an editor. */
const READ_INSIDE = `function() {
  if (this.nodeType === 11) return (${READ_FOCUS})(this, ${NUMBER_OF});
  return this.isContentEditable ? (${NUMBER_OF})(this) + ':' : '';
}`;

/** The commands a read sends besides `Page.getFrameTree`. One that runs a script runs only these: `param` names where
 *  it carries it. */
export const FOCUS_COMMANDS: Record<string, { param: string; script: string } | null> = {
  'Page.createIsolatedWorld': null,
  'DOM.describeNode': null,
  'DOM.resolveNode': null,
  'Runtime.releaseObjectGroup': null,
  'Runtime.evaluate': { param: 'expression', script: READ_DOCUMENT },
  'Runtime.callFunctionOn': { param: 'functionDeclaration', script: READ_INSIDE },
};
/** The same for the page's own world, where nothing may be left: the field's place and name. */
const PLACE_OF = `(field) => {
  const typed = field.localName === 'input' || field.localName === 'textarea';
  const kind = typed ? 'input, textarea' : CSS.escape(field.localName);
  const fields = [...field.getRootNode().querySelectorAll(kind)];
  const name = String(field.name ?? '').slice(0, 100);
  return [performance.timeOrigin, kind, fields.indexOf(field), name, field.id.slice(0, 100)].join('.');
}`;

const OBJECT_GROUP = 'mixdog-focus';
/** How often a command to a frame that may go away asks whether it did: Chromium answers nothing then. */
const GONE_POLL_MS = 150;

type FrameSessions = ReadonlyMap<string, { frameId?: string }>;
type Remote = { value?: unknown; objectId?: string };

export interface FocusReaderPage {
  port: Pick<Electron.Debugger, 'sendCommand'>;
  /** The attached out-of-process frames. */
  sessions(): FrameSessions | undefined;
  /** The frame with the focus, as the browser process knows it. */
  focusedFrame(): WebFrameMain | null;
}

/** What the reads of one document share. */
export interface FocusMemory {
  /** The host's script world of each frame. */
  contexts: Map<string, number>;
  mainFrame: string;
  /** The number each field goes by outside the host. */
  ids: Map<string, string>;
}

export const createFocusMemory = (): FocusMemory => ({ contexts: new Map(), mainFrame: '', ids: new Map() });

interface DescribedNode {
  frameId?: string;
  shadowRoots?: Array<{ backendNodeId: number; shadowRootType?: string }>;
}

let lastField = 0;

/** The answers that name a one-time code's field. Kept beside them: a viewer is told `secret` and no more. */
const codeFields = new WeakSet<DesktopRemoteBrowserFocusedField>();
/** Whether `field`, as a read answered it, takes a one-time code; any other secret one counts as a password. */
export const takesCode = (field: DesktopRemoteBrowserFocusedField): boolean => codeFields.has(field);

/** A field as a viewer is told of it: `key` names the frame and the page's own words, so it stays here. */
function fieldOf(memory: FocusMemory, frame: string, answer: unknown): DesktopRemoteBrowserFocusedField {
  const text = String(answer ?? '');
  const end = text.lastIndexOf(':');
  if (end < 0) return { id: '', secret: false };
  const key = `${frame}.${text.slice(0, end)}`;
  let id = memory.ids.get(key);
  if (!id) {
    lastField += 1;
    id = String(lastField);
    memory.ids.set(key, id);
  }
  const code = text.endsWith(':secret');
  const field = { id, secret: code || text.endsWith(':password') };
  if (code) codeFields.add(field);
  return field;
}

const GONE = 'the frame is gone';

function unlessGone<T>(call: Promise<T>, gone: () => boolean): Promise<T> {
  return new Promise((resolve, reject) => {
    const watch = setInterval(() => {
      if (!gone()) return;
      clearInterval(watch);
      reject(new Error(GONE));
    }, GONE_POLL_MS);
    call.then(resolve, reject).finally(() => clearInterval(watch));
  });
}

/** The focus inside a process no session is attached to (a frame nested in an out-of-process one). */
async function readUnattached(
  page: FocusReaderPage,
  memory: FocusMemory
): Promise<DesktopRemoteBrowserFocusedField | null> {
  const frame = page.focusedFrame();
  if (!frame) return null;
  // An element (a closed shadow root in it, a frame) cannot be read any further from here.
  const script = `((answer) => typeof answer === 'string' ? answer : null)((${READ_FOCUS})(document, ${PLACE_OF}))`;
  const answer = await unlessGone(frame.executeJavaScript(script), () => frame.isDestroyed()).catch(() => null);
  return typeof answer === 'string' ? fieldOf(memory, String(frame.frameTreeNodeId), answer) : null;
}

async function readOnce(page: FocusReaderPage, memory: FocusMemory): Promise<DesktopRemoteBrowserFocusedField | null> {
  const send = <T>(method: string, params: Record<string, unknown>, sessionId?: string): Promise<T> => {
    if (sessionId === undefined) return page.port.sendCommand(method, params) as Promise<T>;
    const ended = () => !page.sessions()?.has(sessionId);
    // Chromium may still read a freed child session: one that ended gets no command (cdp-execution.ts `dispatch`).
    if (ended()) return Promise.reject(new Error(GONE));
    return unlessGone(page.port.sendCommand(method, params, sessionId) as Promise<T>, ended);
  };
  const answerOf = async (call: Promise<{ result?: Remote; exceptionDetails?: unknown }>): Promise<Remote> => {
    const { result, exceptionDetails } = await call;
    if (!result || exceptionDetails) throw new Error('the focus could not be read');
    return result;
  };
  const contextOf = async (frameId: string, sessionId?: string): Promise<number> => {
    const known = memory.contexts.get(frameId);
    if (known !== undefined) return known;
    const { executionContextId } = await send<{ executionContextId: number }>(
      'Page.createIsolatedWorld',
      { frameId, worldName: 'mixdog-observation' },
      sessionId
    );
    memory.contexts.set(frameId, executionContextId);
    return executionContextId;
  };

  if (!memory.mainFrame) {
    const tree = await send<{ frameTree: { frame: { id: string } } }>('Page.getFrameTree', {});
    memory.mainFrame = tree.frameTree.frame.id;
  }
  let frameId = memory.mainFrame;
  let sessionId: string | undefined;
  const held = new Set<string | undefined>();
  try {
    for (;;) {
      let contextId: number;
      try {
        contextId = await contextOf(frameId, sessionId);
      } catch (error) {
        if (frameId === memory.mainFrame) throw error;
        return await readUnattached(page, memory);
      }
      let answer = await answerOf(
        send(
          'Runtime.evaluate',
          { expression: READ_DOCUMENT, contextId, objectGroup: OBJECT_GROUP },
          sessionId
        )
      );
      let inner = '';
      while (answer.objectId && !inner) {
        held.add(sessionId);
        const { node } = await send<{ node: DescribedNode }>(
          'DOM.describeNode',
          { objectId: answer.objectId },
          sessionId
        );
        const closed = node.shadowRoots?.find((root) => root.shadowRootType === 'closed');
        if (node.frameId) inner = node.frameId;
        else {
          let objectId: string | undefined = answer.objectId;
          if (closed) {
            const { object } = await send<{ object: Remote }>(
              'DOM.resolveNode',
              { backendNodeId: closed.backendNodeId, executionContextId: contextId, objectGroup: OBJECT_GROUP },
              sessionId
            );
            objectId = object.objectId;
          }
          answer = await answerOf(
            send('Runtime.callFunctionOn', { objectId, functionDeclaration: READ_INSIDE }, sessionId)
          );
        }
      }
      if (!inner) return fieldOf(memory, `${frameId}.${contextId}`, answer.value);
      frameId = inner;
      // A frame of the same process is read through its parent's session.
      sessionId = [...(page.sessions() ?? [])].find(([, target]) => target.frameId === inner)?.[0] ?? sessionId;
    }
  } finally {
    for (const session of held) {
      void send('Runtime.releaseObjectGroup', { objectGroup: OBJECT_GROUP }, session).catch(() => undefined);
    }
  }
}

/** Which field of a page has the focus, through its frames and shadow roots;
 *  null when that cannot be told. Nothing is bounded or cancelled: a busy page
 *  answers late, and no script of the page is ever stopped for it. */
export async function readFocus(
  page: FocusReaderPage,
  memory: FocusMemory
): Promise<DesktopRemoteBrowserFocusedField | null> {
  try {
    return await readOnce(page, memory);
  } catch {
    // A frame loaded another document since its script world was made.
    memory.contexts.clear();
    memory.mainFrame = '';
    return await readOnce(page, memory).catch(() => null);
  }
}

/** Reads the focus each time it is asked and tells `found`; asked while an
 *  answer is due, it reads once more after it, for the focus may have moved. */
export function createFocusReader(
  page: FocusReaderPage,
  memory: FocusMemory,
  found: (field: DesktopRemoteBrowserFocusedField | null) => void
): () => void {
  let reading = false;
  let again = false;
  const ask = (): void => {
    again = reading;
    if (reading) return;
    reading = true;
    void readFocus(page, memory).then((field) => {
      reading = false;
      found(field);
      if (again) ask();
    });
  };
  return ask;
}
