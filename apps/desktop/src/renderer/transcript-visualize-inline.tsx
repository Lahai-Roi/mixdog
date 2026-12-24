import { ChevronUp, PanelRightOpen } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';

import type { VisualizeInlineContent } from '../shared/visualize';
import { withHeadMarkup } from '../shared/sandbox-storage-shim';
import { inlineContentIsPage } from '../shared/visualize-inline-page';
import { t } from './i18n';
import { isMobileDeviceSurface, usePhoneSurfaceMarked } from './mobile-surface';
import { isRemoteHostRenderer } from './remote-ui-projection';
import { loadSandboxedPage } from './sandboxed-page-preview';
import { useSurfaceActive } from './surface-activity';
import { HeightSeat } from './transcript-height-motion';
import { withBlockedNetwork } from './visualize-blocked-network';
import { subscribeVisualizeCards, type VisualizeCardCall, visualizeCardNewest } from './visualize-card-model';
import {
  CHAT_SCRIPTED_FRAME_SANDBOX,
  CHAT_STATIC_FRAME_SANDBOX,
  type ChatInlineMode,
  chatInlineExpanded,
  chatInlineMode,
  collapseChatInline,
  pruneChatInline,
  subscribeChatInline,
} from './visualize-chat-inline';
import { forwardFrameGestures } from './visualize-chat-frame-gestures';
import { buildInlineDocument, inlineThemeFromDocument, renderInlineContent } from './visualize-inline';
import { remoteInlinePageSource } from './visualize-inline-remote';

/** A remote client loads scripted pages through the relay's /preview-frame;
 *  the desktop window's CSP refuses their inline scripts. */
export function chatInlineScripted(): boolean {
  return isRemoteHostRenderer();
}

export function useChatInlineExpanded(sessionId: string): readonly string[] {
  return useSyncExternalStore(
    subscribeChatInline,
    () => chatInlineExpanded(sessionId),
    () => chatInlineExpanded(sessionId)
  );
}

const stop = (event: { stopPropagation(): void }) => event.stopPropagation();

function InlineLoading() {
  return <div className="transcript-visualize-inline-status">{t('Loading…')}</div>;
}

type StaticRender =
  | { status: 'loading' }
  | { status: 'ready'; doc: string; version: number }
  | { status: 'error'; error: string };

/** The sanitized, script-free render, as tall as its content up to the cap:
 *  measured on load and when the frame's width changes. */
function StaticChatFrame({ content, title }: { content: VisualizeInlineContent; title: string }) {
  const surfaceActive = useSurfaceActive();
  const [render, setRender] = useState<StaticRender>({ status: 'loading' });
  const [height, setHeight] = useState(0);
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const renderVersionRef = useRef(0);
  const gestures = useRef<(() => void) | null>(null);
  const { kind, source } = content;
  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed on the drawn kind and source
  useEffect(() => {
    if (!surfaceActive) {
      gestures.current?.();
      gestures.current = null;
      setRender((current) => (current.status === 'loading' ? current : { status: 'loading' }));
      setHeight((current) => (current === 0 ? current : 0));
      return undefined;
    }
    let alive = true;
    const theme = inlineThemeFromDocument();
    void renderInlineContent(content, theme).then((result) => {
      if (!alive) return;
      if (!result.ok) {
        setRender({ status: 'error', error: result.error });
        return;
      }
      renderVersionRef.current += 1;
      setRender({
        status: 'ready',
        doc: buildInlineDocument(result.html, theme),
        version: renderVersionRef.current,
      });
    });
    return () => {
      alive = false;
    };
  }, [kind, source, surfaceActive]);
  const measure = useCallback(() => {
    const frame = frameRef.current;
    const root = frame?.contentDocument?.documentElement;
    if (!frame || !root) return;
    // `height:100%` and `100vh` rules size to the frame: measured with no height of its own, only the content's is left.
    const kept = frame.style.height;
    frame.style.height = '0px';
    const next = root.scrollHeight;
    frame.style.height = kept;
    setHeight(Math.ceil(next));
  }, []);
  const loaded = useCallback(
    (frame: HTMLIFrameElement) => {
      measure();
      gestures.current?.();
      gestures.current = forwardFrameGestures(frame);
    },
    [measure]
  );
  useEffect(
    () => () => {
      gestures.current?.();
      gestures.current = null;
    },
    []
  );
  const doc = surfaceActive && render.status === 'ready' ? render.doc : '';
  useEffect(() => {
    const frame = frameRef.current;
    if (!frame || !doc) return undefined;
    let width = frame.clientWidth;
    const observer = new ResizeObserver(() => {
      if (frame.clientWidth === width) return;
      width = frame.clientWidth;
      measure();
    });
    observer.observe(frame);
    return () => observer.disconnect();
  }, [doc, measure]);
  if (!surfaceActive || render.status === 'loading') return <InlineLoading />;
  if (render.status === 'error') {
    return (
      <div className="transcript-visualize-inline-error" role="alert">
        <strong>{t('Could not render the {{kind}}', { kind })}</strong>
        <pre>{render.error}</pre>
      </div>
    );
  }
  return (
    <iframe
      key={render.version}
      ref={frameRef}
      title={title}
      className="transcript-visualize-inline-frame"
      sandbox={CHAT_STATIC_FRAME_SANDBOX}
      referrerPolicy="no-referrer"
      srcDoc={doc}
      style={height ? { height: `${height}px` } : undefined}
      data-visualize-inline-frame="static"
      onLoad={(event) => loaded(event.currentTarget)}
    />
  );
}

/** A scripted page keeps its own scroll at its edges: the transcript never moves under a gesture it cannot hear. */
function containedPage(page: string): string {
  return withHeadMarkup(page, '<style>html,body{overscroll-behavior:contain}</style>');
}

/** The page with its scripts, in the opaque-origin frame the side panel uses. */
function ScriptedChatFrame({
  content,
  title,
  onUnavailable,
}: {
  content: VisualizeInlineContent;
  title: string;
  onUnavailable: () => void;
}) {
  const surfaceActive = useSurfaceActive();
  const [pageState, setPageState] = useState<{ srcdoc: string; version: number } | null>(null);
  const [frame, setFrame] = useState<HTMLIFrameElement | null>(null);
  const pageVersionRef = useRef(0);
  const unavailable = useRef(onUnavailable);
  unavailable.current = onUnavailable;
  const { kind, source } = content;
  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed on the drawn kind and source
  useEffect(() => {
    if (!surfaceActive) {
      setPageState((current) => (current === null ? current : null));
      setFrame((current) => (current === null ? current : null));
      return undefined;
    }
    let alive = true;
    remoteInlinePageSource(content).then(
      (next) => {
        if (!alive) return;
        if (next.srcdoc === undefined) unavailable.current();
        else {
          pageVersionRef.current += 1;
          setPageState({ srcdoc: next.srcdoc, version: pageVersionRef.current });
        }
      },
      () => {
        if (alive) unavailable.current();
      }
    );
    return () => {
      alive = false;
    };
  }, [kind, source, surfaceActive]);
  const page = surfaceActive ? pageState : null;
  useEffect(
    () =>
      frame && page !== null
        ? loadSandboxedPage(
            frame,
            withBlockedNetwork(containedPage(page.srcdoc)),
            undefined,
            undefined,
            undefined,
            () => unavailable.current()
          )
        : undefined,
    [frame, page]
  );
  if (page === null) return <InlineLoading />;
  return (
    <iframe
      key={page.version}
      ref={setFrame}
      title={title}
      className="transcript-visualize-inline-frame is-scripted"
      sandbox={CHAT_SCRIPTED_FRAME_SANDBOX}
      referrerPolicy="no-referrer"
      data-visualize-inline-frame="scripted"
    />
  );
}

function ChatInlinePreview({
  call,
  content,
  sessionId,
  title,
  onOpen,
}: {
  call: VisualizeCardCall;
  content: VisualizeInlineContent;
  sessionId: string;
  title: string;
  onOpen: (call: VisualizeCardCall) => void;
}) {
  const [mode, setMode] = useState<ChatInlineMode>(() => chatInlineMode(content, chatInlineScripted()) ?? 'static');
  // A touch screen's swipe, and a scripted page's wheel, scroll the transcript until the reader enters the page.
  const touch = usePhoneSurfaceMarked() || isMobileDeviceSurface();
  const [interactive, setInteractive] = useState(false);
  const shieldable = touch || mode === 'scripted';
  const shielded = shieldable && !interactive;
  return (
    <section
      className="transcript-visualize-inline"
      aria-label={title}
      data-visualize-inline-call={call.id}
      data-visualize-inline-mode={mode}
    >
      <div className="transcript-visualize-inline-head">
        <b className="transcript-visualize-inline-title" title={title}>
          {title}
        </b>
        {shieldable && interactive ? (
          <button
            type="button"
            className="transcript-visualize-all"
            onPointerDown={stop}
            onClick={() => setInteractive(false)}
          >
            {t('Stop interacting')}
          </button>
        ) : null}
        <button
          type="button"
          className="transcript-visualize-inline-action"
          aria-label={t('Show in the side panel')}
          title={t('Show in the side panel')}
          onPointerDown={stop}
          onClick={() => onOpen(call)}
        >
          <PanelRightOpen size={14} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="transcript-visualize-inline-action"
          aria-label={t('Collapse')}
          title={t('Collapse')}
          aria-expanded="true"
          data-visualize-inline-collapse=""
          onPointerDown={stop}
          onClick={() => collapseChatInline(sessionId, call.id)}
        >
          <ChevronUp size={14} aria-hidden="true" />
        </button>
      </div>
      {mode === 'static' && inlineContentIsPage(content) ? (
        <div className="transcript-visualize-inline-note" role="status">
          {t('The interactive view is unavailable here; showing a static render.')}
        </div>
      ) : null}
      <div className="transcript-visualize-inline-body">
        {mode === 'scripted' ? (
          <ScriptedChatFrame content={content} title={title} onUnavailable={() => setMode('static')} />
        ) : (
          <StaticChatFrame content={content} title={title} />
        )}
        {shielded ? (
          <button
            type="button"
            className="transcript-visualize-inline-shield"
            data-visualize-inline-shield=""
            onPointerDown={stop}
            onClick={() => setInteractive(true)}
          >
            <span>{touch ? t('Tap to interact') : t('Click to interact')}</span>
          </button>
        ) : null}
      </div>
    </section>
  );
}

/** The card's expanded tiles drawn live under its tiles: only a tab's newest
 *  card, and only inline content (file targets stay with the side panel). */
export function ChatInlinePreviews({
  calls,
  sessionId,
  titleOf,
  onOpen,
}: {
  calls: readonly VisualizeCardCall[];
  sessionId: string;
  titleOf: (call: VisualizeCardCall) => string;
  onOpen: (call: VisualizeCardCall) => void;
}) {
  const expanded = useChatInlineExpanded(sessionId);
  const newestKey = useSyncExternalStore(
    subscribeVisualizeCards,
    () =>
      calls
        .filter((call) => visualizeCardNewest(sessionId, call))
        .map((call) => call.id)
        .join('\n'),
    () => calls.map((call) => call.id).join('\n')
  );
  const newest = useMemo(() => new Set(newestKey.split('\n')), [newestKey]);
  // A newer card of a tab takes the inline view: its earlier ones fold back to their pictures, mounted or not.
  // biome-ignore lint/correctness/useExhaustiveDependencies: a change of the newest cards is the trigger
  useEffect(() => {
    if (expanded.length) pruneChatInline(sessionId);
  }, [expanded, newestKey, sessionId]);
  const shown = calls.filter((call) => call.content && expanded.includes(call.id) && newest.has(call.id));
  return (
    <HeightSeat motionKey={shown.map((call) => call.id).join('\n')}>
      {shown.length ? (
        <div className="transcript-visualize-inline-list">
          {shown.map((call) =>
            call.content ? (
              <ChatInlinePreview
                key={call.id}
                call={call}
                content={call.content}
                sessionId={sessionId}
                title={titleOf(call)}
                onOpen={onOpen}
              />
            ) : null
          )}
        </div>
      ) : null}
    </HeightSeat>
  );
}
