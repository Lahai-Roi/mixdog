// Full-window viewer for a remote local-page preview. The frame has
// `sandbox="allow-scripts"` and deliberately NOT `allow-same-origin`: an opaque
// origin with no access to this app's storage, pairing token or RPC socket.
// It loads the relay's /preview-frame page (own CSP permitting inline script)
// and receives the document by postMessage, so the page's scripts run. A
// srcdoc document inherits the relay page's CSP (no inline script), so that is
// only the fallback: markup, styles and images render, scripts stay inert.
import { withHeadScript, withSandboxStorageShim } from '../shared/sandbox-storage-shim';
import type { LocalPageSource, VisualizeResourceFailure } from '../shared/visualize';
import { t } from './i18n';
import { registerMobileBack } from './mobile-back';
import { PAGE_MEDIA_SHOWN, resourceFailureReason, servePageFetches, withPageFetchBridge } from './page-fetch-bridge';
import { isPreviewCancelled } from './remote-file-range';
import { isRemoteHostRenderer } from './remote-ui-projection';
import { serveBlockedNetwork, withBlockedNetwork } from './visualize-blocked-network';
import { onceSized } from './visualize-frame-size';

const PREVIEW_FRAME_PATH = '/preview-frame';
export const DESKTOP_PREVIEW_FRAME_URL = 'mixdog-media://preview-frame/index.html';
export const STRICT_REMOTE_PREVIEW_FRAME_PATH = '/preview-frame?net=none';

export interface SandboxedPageOptions {
  frameUrl?: string;
  allowLinks?: boolean;
  onMessage?: (data: Record<string, unknown>, frame: HTMLIFrameElement) => void;
}

export function resolvePreviewFrameUrl(options?: { strictNetwork?: boolean }): string {
  if (
    !isRemoteHostRenderer() &&
    typeof window !== 'undefined' &&
    (window.location.protocol === 'file:' ||
      Boolean((window as { mixdogDesktopHost?: unknown }).mixdogDesktopHost || window.mixdogDesktop))
  ) {
    return DESKTOP_PREVIEW_FRAME_URL;
  }
  return options?.strictNetwork ? STRICT_REMOTE_PREVIEW_FRAME_PATH : PREVIEW_FRAME_PATH;
}

const PREVIEW_READY = 'mixdog-preview-ready';
const PREVIEW_DOCUMENT = 'mixdog-preview-document';
export const PREVIEW_LINK = 'mixdog-preview-link';
const PREVIEW_PAINTED = 'mixdog-preview-painted';
/** A page given in two parts: each of them, and the frame's word that the first has painted. */
const PREVIEW_PART = 'mixdog-preview-part';
const PREVIEW_STARTED = 'mixdog-preview-started';
/** How much of a long page from where its body starts is shown before the rest: some screens of dense text. */
export const PAGE_START_CHARS = 128 * 1024;
/** A frame out of view draws no frame that would say its page has painted. */
const PREVIEW_STARTED_TIMEOUT_MS = 500;
const PREVIEW_READY_TIMEOUT_MS = 3000;
/** The longest a frame stays hidden waiting for its page to paint or load. */
const PREVIEW_REVEAL_TIMEOUT_MS = 8000;
const MAX_LINK_LENGTH = 8192;
/** Frames loadSandboxedPage navigated once already. */
const loadedFrames = new WeakSet<HTMLIFrameElement>();

const chartToken = `${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
export const WIDGET_CHART_HEAD = `<!doctype html><html data-mixdog-chart="${chartToken}"><head><meta charset="utf-8">`;
export const WIDGET_CHART_SCRIPT = '<script data-mixdog-chart></script>';
let chartScript: { source: string; inline: (html: string) => string } | undefined;

/** The library and bootstrap are constant across charts; options never become executable code. */
export function registerWidgetChartScript(library: string, boot: string): void {
  chartScript ??= {
    source: `${library}\n;${boot}`,
    inline: (html) =>
      html
        .replace(WIDGET_CHART_SCRIPT, () => `<script>${boot}</script>`)
        .replace('</head>', () => `<script>${library.replace(/<\/(script)/gi, '<\\/$1')}</script></head>`),
  };
}

/** The in-page half of link handling (plain ES5, no `</script`). A link
 *  click would navigate the frame itself away from the page, onto an address
 *  the app's frame policy refuses: the page went blank and stayed blank. The
 *  click is cancelled instead and the address handed to the app; in-page
 *  `#anchors`, `javascript:` links and clicks the page handles itself keep
 *  their own behaviour. */
const PREVIEW_LINK_START = `(function () {
  var parentWindow = window.parent;
  if (!parentWindow || parentWindow === window) return;
  window.addEventListener('click', function (event) {
    if (event.defaultPrevented || event.button !== 0) return;
    var node = event.target;
    while (node && !(node.nodeType === 1 && /^(a|area)$/i.test(node.nodeName) && (node.hasAttribute('href') || node.hasAttribute('xlink:href')))) node = node.parentNode;
    if (!node) return;
    var raw = String(node.getAttribute('href') || node.getAttribute('xlink:href') || '').trim();
    if (/^javascript:/i.test(raw)) return;
    if (raw.charAt(0) === '#') {
      // Replaced, not pushed: an in-frame history entry would take the
      // phone's Back press meant for the app's panel. (A page that calls
      // history.pushState itself still adds one; its own Back/Forward needs it.)
      event.preventDefault();
      try { location.replace(raw); } catch (error) {}
      return;
    }
    event.preventDefault();
    var href;
    try { href = new URL(raw, document.baseURI).href; } catch (error) { return; }
    parentWindow.postMessage({ type: ${JSON.stringify(PREVIEW_LINK)}, href: href }, '*');
  });`;
const PREVIEW_LINK_SCRIPT = `${PREVIEW_LINK_START}
  // The page has painted once (two frames after its DOM is ready): the app
  // shows the frame then, without waiting for slow images or fonts.
  function painted() {
    requestAnimationFrame(function () {
      requestAnimationFrame(function () {
        parentWindow.postMessage({ type: ${JSON.stringify(PREVIEW_PAINTED)} }, '*');
      });
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', painted);
  else painted();
})();`;

/** Strict widgets report directly to their owner. A first height also acknowledges rendering. */
const WIDGET_REPORT_SCRIPT = `${PREVIEW_LINK_START}
  var port = window.mixdogWidgetPort;
  delete window.mixdogWidgetPort;
  var reported = false;
  var lastTouch = 0;
  window.mixdogWidgetHeight = function (message) {
    reported = true;
    port.postMessage(message);
  };
  window.addEventListener('pointerdown', function (event) {
    if (!event.isTrusted) return;
    var now = Date.now();
    if (now - lastTouch < 1000) return;
    lastTouch = now;
    port.postMessage({ type: 'mixdog-widget-touch' });
  }, { capture: true, passive: true });
  // The height observer starts in the capture phase, scheduling its check first.
  function painted() {
    requestAnimationFrame(function () {
      if (!reported) port.postMessage({ type: '${PREVIEW_PAINTED}' });
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', painted);
  else painted();
})();`;

/** The document that writes a page given in parts (plain ES5): the page is parsed as it comes, as one read from a server is,
 *  and is its own document from its first part on. */
const PREVIEW_PARTS_SCRIPT = `(function () {
  var parentWindow = window.parent;
  var opened = false;
  function take(event) {
    var data = event.data;
    if (event.source !== parentWindow || !data || data.type !== ${JSON.stringify(PREVIEW_PART)} || typeof data.html !== 'string') return;
    if (!opened) {
      opened = true;
      document.open();
      // Opening a document drops the listeners of the one before it.
      window.addEventListener('message', take);
      // A page that ends its own writing does not end the parts still to come.
      document.close = function () {};
    }
    document.write(data.html);
    if (data.last) {
      window.removeEventListener('message', take);
      delete document.close;
      document.close();
      return;
    }
    var told = false;
    var started = function () {
      if (told) return;
      told = true;
      parentWindow.postMessage({ type: ${JSON.stringify(PREVIEW_STARTED)} }, '*');
    };
    requestAnimationFrame(function () { requestAnimationFrame(started); });
    setTimeout(started, ${PREVIEW_STARTED_TIMEOUT_MS});
  }
  window.addEventListener('message', take);
})();`;

/** Where the start of a page's `text` ends that is worth showing before the rest; 0 when the page is as well shown whole. */
export function pageStart(text: string): number {
  const end = Math.max(0, text.search(/<body[\s>]/i)) + PAGE_START_CHARS;
  return text.length > end + PAGE_START_CHARS ? end : 0;
}

/** `html` as the sandboxed frame receives it: the storage shim first (the
 *  opaque origin makes localStorage/sessionStorage throw), then the link
 *  handler, then the page. */
export function sandboxedPageDocument(html: string): string {
  if (chartScript && html.startsWith(WIDGET_CHART_HEAD)) html = chartScript.inline(html);
  return withSandboxStorageShim(withHeadScript(html, PREVIEW_LINK_SCRIPT));
}

/** Only a link the person just clicked: the page's script can post the same message unprompted, and an address it chose carries its data out. */
function openPageLink(href: unknown): void {
  if (!window.navigator.userActivation?.isActive) return;
  if (typeof href !== 'string' || href.length > MAX_LINK_LENGTH) return;
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return;
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.origin === window.location.origin) return;
  window.open(url.href, '_blank', 'noopener,noreferrer');
}

/** Reads the relay's /preview-frame page into the browser's cache while a page for it is still on its way, so the frame opens
 *  without a round trip of its own. Returns the cleanup. */
export function warmPreviewFrame(): () => void {
  const frame = document.createElement('iframe');
  frame.setAttribute('sandbox', 'allow-scripts');
  frame.setAttribute('aria-hidden', 'true');
  frame.hidden = true;
  frame.src = PREVIEW_FRAME_PATH;
  document.body.append(frame);
  return () => frame.remove();
}

/** Loads `srcdoc` into a `sandbox="allow-scripts"` frame: through the relay's
 *  /preview-frame page when it answers, else as a plain srcdoc. Returns the
 *  cleanup. Shared by the full-window viewer and the visualize panel.
 *  `onShown` runs once the page has painted (never after the cleanup). `whole`: the page's pictures load once it is shown;
 *  `onShown` then waits for them too, and the scriptless fallback shows what `whole` gives, with all of them inside.
 *  `rest`: `page` is only the start of the page this gives. A long page is shown from its start on either way.
 *  `onFallback` runs if `/preview-frame` times out and the scriptless page is shown in its place. */
export function loadSandboxedPage(
  frame: HTMLIFrameElement,
  page: string,
  onShown?: () => void,
  whole?: () => Promise<string>,
  rest?: () => Promise<string>,
  onFallback?: () => void,
  options?: SandboxedPageOptions
): () => void {
  const frameUrl = options?.frameUrl ?? PREVIEW_FRAME_PATH;
  const widget =
    !whole &&
    !rest &&
    options?.allowLinks === false &&
    (frameUrl === STRICT_REMOTE_PREVIEW_FRAME_PATH || frameUrl === DESKTOP_PREVIEW_FRAME_URL);
  let srcdoc = widget ? page : sandboxedPageDocument(page);
  const legacyDocument = () => (widget ? sandboxedPageDocument(srcdoc) : srcdoc);
  let port: MessagePort | undefined;
  /** The part of `srcdoc` given first; empty for a page given in one piece. */
  let start = widget ? '' : rest ? srcdoc : srcdoc.slice(0, pageStart(srcdoc));
  /** The frame has the page: it is not held here too. */
  const letGo = (): void => {
    srcdoc = '';
    start = '';
  };
  const post = (message: Record<string, unknown>): void => frame.contentWindow?.postMessage(message, '*');
  let finishing = false;
  const finish = async (): Promise<void> => {
    if (finishing) return;
    finishing = true;
    // A page whose rest cannot be read ends where it is; `rest` tells why.
    const html = rest ? await rest().then(sandboxedPageDocument, () => start) : srcdoc;
    if (stopped) return;
    if (html.startsWith(start)) {
      post({ type: PREVIEW_PART, html: html.slice(start.length), last: true });
      letGo();
      return;
    }
    // Its end changed what its start is (text a table does not take is moved before it).
    srcdoc = html;
    start = '';
    sent = false;
    loads = 0;
    loadsToReveal = 2;
    frame.style.visibility = 'hidden';
    clearTimeout(revealTimer);
    revealTimer = armReveal();
    fallbackTimer = armFallback(whole);
    frame.addEventListener('load', onLoad);
    frame.contentWindow?.location.replace(new URL(frameUrl, window.location.href).href);
  };
  const onMessage = (event: MessageEvent): void => {
    if (event.source === null || event.source !== frame.contentWindow) return;
    const data = event.data as { type?: unknown; href?: unknown } | null;
    if (!data || Object.prototype.toString.call(data) !== '[object Object]') return;
    if (data.type === PREVIEW_LINK) {
      if (options?.allowLinks !== false) openPageLink(data.href);
      return;
    }
    if (data.type === PREVIEW_STARTED) {
      if (!sent || !start) return;
      reveal(false);
      void finish();
      return;
    }
    if (data.type === PREVIEW_PAINTED || data.type === PAGE_MEDIA_SHOWN) {
      if (sent) reveal(!whole || data.type === PAGE_MEDIA_SHOWN);
      return;
    }
    if (data.type !== PREVIEW_READY) {
      if (data.type === 'mixdog-widget-touch') return;
      options?.onMessage?.(data as Record<string, unknown>, frame);
      return;
    }
    if (sent) return;
    sent = true;
    clearTimeout(fallbackTimer);
    if (!start) {
      if (widget && event.ports?.[0]) {
        port = event.ports[0];
        let first = true;
        port.onmessage = ({ data }) => {
          if (stopped || !data) return;
          if (data.type === 'mixdog-widget-height' || data.type === 'mixdog-widget-touch') {
            options?.onMessage?.(data, frame);
            if (data.type === 'mixdog-widget-touch') return;
          } else if (data.type !== PREVIEW_PAINTED) return;
          if (first && !stopped) {
            first = false;
            reveal(true);
          }
        };
        const script = srcdoc.startsWith(WIDGET_CHART_HEAD) ? chartScript?.source : undefined;
        const html = withSandboxStorageShim(withHeadScript(srcdoc, WIDGET_REPORT_SCRIPT));
        port.postMessage({ type: PREVIEW_DOCUMENT, html, script });
      } else {
        post({ type: PREVIEW_DOCUMENT, html: legacyDocument() });
      }
      letGo();
      return;
    }
    loadsToReveal = 3;
    post({ type: PREVIEW_DOCUMENT, html: `<script>${PREVIEW_PARTS_SCRIPT}</script>` });
    post({ type: PREVIEW_PART, html: start });
  };
  let sent = false;
  let stopped = false;
  const showScriptless = (html: string): void => {
    if (stopped) return;
    frame.removeAttribute('src');
    frame.srcdoc = html;
    loadsToReveal = loads + 1;
    scriptless = true;
    onFallback?.();
  };
  /** `read`: the whole page for the scriptless fallback, when `srcdoc` is not it. */
  const armFallback = (read?: () => Promise<string>) =>
    setTimeout(() => {
      if (sent) return;
      sent = true;
      const complete = read?.();
      if (!complete) {
        showScriptless(legacyDocument());
        return;
      }
      // The frame has nothing to show until then.
      clearTimeout(revealTimer);
      void complete.then(
        (html) => showScriptless(sandboxedPageDocument(html)),
        () => showScriptless(srcdoc)
      );
    }, PREVIEW_READY_TIMEOUT_MS);
  // `rest` first, which tells why a page is not whole.
  let fallbackTimer = armFallback(rest ? () => rest().then((html) => (whole ? whole() : html)) : whole);
  window.addEventListener('message', onMessage);
  // The frame stays hidden (the panel's own background shows) until the page
  // itself has painted: the relay's blank /preview-frame page and a page not
  // yet painted are an opaque light canvas under the dark shell, one white
  // flash. The page's script reports its first paint; a srcdoc fallback runs
  // no script, so its load event reveals it. Load 1 is /preview-frame, load 2
  // the document written into it (a srcdoc fallback has just the one; a page
  // given in parts is the third, after the document that writes it).
  let loads = 0;
  let loadsToReveal = 2;
  // The srcdoc fallback (no page script): its load is the only sign it is drawn.
  let scriptless = false;
  const priorVisibility = frame.style.visibility;
  let notifyShown = onShown;
  // `onShown` waits for the page's own paint report; a load or the timeout
  // only unhides the frame.
  const reveal = (painted: boolean): void => {
    clearTimeout(revealTimer);
    frame.removeEventListener('load', onLoad);
    frame.style.visibility = priorVisibility;
    if (!painted) return;
    const notify = notifyShown;
    notifyShown = undefined;
    notify?.();
  };
  const onLoad = (): void => {
    loads += 1;
    if (loads >= loadsToReveal) reveal(scriptless);
  };
  const armReveal = () => setTimeout(() => reveal(false), PREVIEW_REVEAL_TIMEOUT_MS);
  let revealTimer = armReveal();
  frame.style.visibility = 'hidden';
  frame.addEventListener('load', onLoad);
  // A frame that already shows a page reloads in place by replacing its
  // entry: a pushed in-frame entry would take the phone's next Back press
  // meant for the panel (the top window sees no popstate for it).
  const shown = frame.contentWindow && loadedFrames.has(frame);
  loadedFrames.add(frame);
  if (shown) frame.contentWindow?.location.replace(new URL(frameUrl, window.location.href).href);
  else frame.src = frameUrl;
  return () => {
    stopped = true;
    port?.close();
    clearTimeout(fallbackTimer);
    reveal(false);
    window.removeEventListener('message', onMessage);
  };
}

/** A page for the full-window viewer, or the source of one (`localPageSource`). It reads the project's files, so it reaches
 *  no outside network, as in the visualize tab it stands in for. */
export function openSandboxedPagePreview(source: string | LocalPageSource, title: string): () => void {
  const page: LocalPageSource = typeof source === 'string' ? { html: source } : source;
  const { fetch: serve, rest } = page;
  const bridged = (html: string): string =>
    withBlockedNetwork(serve ? withPageFetchBridge(html, page.page ?? '') : html);
  const overlay = document.createElement('div');
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-label', title);
  overlay.style.cssText =
    'position:fixed;inset:0;z-index:2147483000;display:flex;flex-direction:column;background:#fff;box-sizing:border-box;padding-bottom:env(safe-area-inset-bottom)';
  const bar = document.createElement('div');
  // The bar clears the notch / status bar on a phone.
  bar.style.cssText =
    'display:flex;align-items:center;gap:8px;padding:calc(6px + env(safe-area-inset-top)) calc(10px + env(safe-area-inset-right)) 6px calc(10px + env(safe-area-inset-left));background:#222;color:#fff;font:13px sans-serif';
  const label = document.createElement('span');
  label.style.cssText = 'flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
  label.textContent = title;
  const close = document.createElement('button');
  close.type = 'button';
  close.textContent = t('Close');
  const frame = document.createElement('iframe');
  frame.setAttribute('sandbox', 'allow-scripts');
  frame.setAttribute('referrerpolicy', 'no-referrer');
  frame.style.cssText = 'flex:1;min-height:0;border:0;width:100%;background:#fff';
  const { whole } = page;
  const failures = [...(page.resourceFailures ?? [])];
  let notice: HTMLElement | null = null;
  const showFailures = (): void => {
    const next = failures.length ? failureNotice(failures) : null;
    if (next && notice) notice.replaceWith(next);
    else if (next) bar.after(next);
    notice = next;
  };
  const fail = (failure: VisualizeResourceFailure): void => {
    failures.push(failure);
    showFailures();
  };
  const load = () =>
    loadSandboxedPage(
      frame,
      bridged(page.html),
      undefined,
      whole && (async () => bridged(await whole())),
      rest &&
        (async () => {
          try {
            return bridged(await rest(fail));
          } catch (error) {
            if (!isPreviewCancelled(error)) fail({ reference: title, reason: resourceFailureReason(error) });
            throw error;
          }
        })
    );
  const unserve = serve
    ? servePageFetches(frame, serve, (failure) => {
        // What the page asks for by its own scripts was never served here.
        const reference = page.lateName?.(failure.reference);
        if (reference) fail({ ...failure, reference });
      })
    : undefined;
  const unreport = serveBlockedNetwork(frame, (url) =>
    fail({ reference: url, reason: t('Outside network is blocked.') })
  );
  // The phone's back gesture closes the page instead of leaving the app.
  const unregisterBack = registerMobileBack(() => dismiss());
  const dismiss = (): void => {
    unregisterBack();
    unload();
    unserve?.();
    unreport();
    document.removeEventListener('keydown', onKey, true);
    overlay.remove();
    page.close?.();
  };
  const onKey = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') dismiss();
  };
  close.addEventListener('click', dismiss);
  document.addEventListener('keydown', onKey, true);
  bar.append(label, close);
  overlay.append(bar);
  showFailures();
  overlay.append(frame);
  document.body.append(overlay);
  let unload = onceSized(frame, () => {
    unload = load();
  });
  return dismiss;
}

function failureNotice(failures: readonly VisualizeResourceFailure[]): HTMLElement {
  const notice = document.createElement('div');
  notice.setAttribute('role', 'status');
  notice.style.cssText =
    'flex:0 0 auto;max-height:35%;display:flex;flex-direction:column;overflow:hidden;border-bottom:1px solid #444;background:#1c1c1e;color:#f5f5f5;font:12px/1.4 sans-serif';
  const heading = document.createElement('div');
  heading.style.cssText = 'flex:0 0 auto;padding:4px 10px 2px;font-weight:600;color:#ff6b6b';
  heading.textContent =
    failures.length === 1
      ? t('1 resource failed to load')
      : t('{{count}} resources failed to load', { count: failures.length });
  const list = document.createElement('ul');
  list.setAttribute('aria-label', t('Failed resources'));
  list.style.cssText = 'flex:1 1 auto;min-height:0;margin:0;padding:2px 10px 6px;list-style:none;overflow-y:auto';
  for (const failure of failures) {
    const item = document.createElement('li');
    item.style.cssText = 'display:flex;flex-wrap:wrap;gap:2px 8px;padding:2px 0';
    const ref = document.createElement('code');
    ref.style.cssText = 'color:#c8c8cc';
    ref.textContent = failure.reference;
    const reason = document.createElement('span');
    reason.style.cssText = 'flex:1 1 12em;min-width:0;overflow-wrap:anywhere';
    reason.textContent = failure.reason;
    item.append(ref, reason);
    list.append(item);
  }
  notice.append(heading, list);
  return notice;
}
