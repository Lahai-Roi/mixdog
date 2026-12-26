// A reply's `freedog-ui` / `freedog-chart` fence, drawn live in the message body: a placeholder while the reply streams,
// then the widget's card.
import { ChevronDown, ChevronUp } from 'lucide-react';
import {
  createContext,
  isValidElement,
  memo,
  type ReactNode,
  useCallback,
  useContext,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';

import './desktop/34-interactive-widget.css';
import { deferredModule, useDeferredModule } from './deferred-module';
import { t } from './i18n';
import type { CodeOnUse, MarkdownCopyControl } from './markdown-components';
import {
  claimLiveWidget,
  clampWidgetHeight,
  heldWidgetHeight,
  type InteractiveWidgetKind,
  interactiveWidgetTitle,
  MarkdownInteractiveWidgetContext,
  nextWidgetHeight,
  noteSessionWidthBucket,
  parseWidgetChart,
  releaseLiveWidget,
  rememberedWidgetHeight,
  rememberWidgetHeight,
  rememberWidgetView,
  sessionWidthBucket,
  startWidgetHeight,
  widgetContentHash,
  widgetKey,
  widgetMountInterrupted,
  widgetView,
  type WidgetView,
  widgetWidthBucket,
} from './markdown-interactive-widget-state';
import { isMobileDeviceSurface, isPhoneSurfaceMarked } from './mobile-surface';
import { useSurfaceActive } from './surface-activity';

const frameModule = deferredModule(() => import('./markdown-interactive-widget-frame'));
const WidgetSource = createContext<ReactNode>(null);

/** How far beyond the transcript's view a widget runs. */
const LIVE_MARGIN = '300px 0px';

/** Reads the same in every language. */
const UI_KIND = 'UI';

function KindPill({ kind }: { kind: InteractiveWidgetKind }) {
  return <span className="freedog-widget-kind">{kind === 'chart' ? t('Chart') : UI_KIND}</span>;
}

/** The fence while its reply streams: one line, whatever the source grows to. */
function WidgetPlaceholder({ kind, unit, code }: { kind: InteractiveWidgetKind; unit?: string; code: ReactNode }) {
  const [peeking, setPeeking] = useState(false);
  const id = useId();
  return (
    <div className="freedog-widget is-building" data-md-unit={unit} data-freedog-widget={kind}>
      <div className="freedog-widget-head">
        <span className="freedog-widget-name">
          <span className="freedog-widget-pulse" aria-hidden="true" />
          <span className="freedog-widget-title">{t('Building interactive UI…')}</span>
          <KindPill kind={kind} />
        </span>
        <button
          type="button"
          className="freedog-widget-action"
          aria-expanded={peeking}
          aria-controls={id}
          data-widget-peek=""
          onClick={() => setPeeking((value) => !value)}
        >
          {t('View code')}
        </button>
      </div>
      <div id={id} className="markdown-code freedog-widget-code" hidden={!peeking}>
        {peeking ? code : null}
      </div>
    </div>
  );
}

const phoneListeners = new Set<() => void>();
let phoneObserver: MutationObserver | undefined;

function subscribePhone(listener: () => void) {
  if (!phoneObserver) {
    const Observer = document.defaultView?.MutationObserver ?? MutationObserver;
    phoneObserver = new Observer(() => {
      for (const notify of phoneListeners) notify();
    });
    phoneObserver.observe(document.documentElement, { attributeFilter: ['data-mixdog-mobile-tabs'] });
  }
  phoneListeners.add(listener);
  return () => {
    phoneListeners.delete(listener);
    if (!phoneListeners.size) {
      phoneObserver?.disconnect();
      phoneObserver = undefined;
    }
  };
}

interface WidgetWatch {
  near(value: boolean): void;
  resize(width: number): void;
}

const roots = new WeakMap<Element | Document, ReturnType<typeof watchRoot>>();

function watchRoot(root: Element | Document) {
  const cards = new Map<Element, WidgetWatch>();
  const waiting = new Set<WidgetWatch>();
  let quietFrame = 0;
  const settle = () => {
    quietFrame = 0;
    for (const watch of waiting) watch.near(true);
    waiting.clear();
  };
  // Leave immediately; enter only after a full frame without another scroll.
  const scroll = () => {
    if (quietFrame) cancelAnimationFrame(quietFrame);
    quietFrame = requestAnimationFrame(() => {
      quietFrame = requestAnimationFrame(settle);
    });
  };
  root.addEventListener('scroll', scroll, { passive: true });
  const sizes = new ResizeObserver((entries) => {
    for (const entry of entries) cards.get(entry.target)?.resize(entry.contentRect.width);
  });
  const onVisibility = (entries: IntersectionObserverEntry[]) => {
    for (const entry of entries) {
      const watch = cards.get(entry.target);
      if (!watch) continue;
      if (entry.isIntersecting && quietFrame) waiting.add(watch);
      else {
        waiting.delete(watch);
        watch.near(entry.isIntersecting);
      }
    }
  };
  const visibility =
    typeof IntersectionObserver === 'undefined'
      ? null
      : new IntersectionObserver(onVisibility, { root: root === document ? null : root, rootMargin: LIVE_MARGIN });
  return (card: Element, watch: WidgetWatch) => {
    cards.set(card, watch);
    sizes.observe(card);
    visibility?.observe(card);
    return () => {
      waiting.delete(watch);
      cards.delete(card);
      sizes.unobserve(card);
      visibility?.unobserve(card);
      if (cards.size) return;
      root.removeEventListener('scroll', scroll);
      if (quietFrame) cancelAnimationFrame(quietFrame);
      sizes.disconnect();
      visibility?.disconnect();
      roots.delete(root);
    };
  };
}

function watchCard(card: Element, watch: WidgetWatch) {
  const root = card.closest('.transcript') ?? card.ownerDocument;
  // A single-target observer shim cannot identify entries or unobserve one of many targets.
  if (
    !ResizeObserver.prototype.unobserve ||
    (typeof IntersectionObserver !== 'undefined' && !IntersectionObserver.prototype.unobserve)
  ) {
    const sizes = new ResizeObserver((entries) => watch.resize(entries[entries.length - 1].contentRect.width));
    const visibility =
      typeof IntersectionObserver === 'undefined'
        ? null
        : new IntersectionObserver((entries) => watch.near(entries[entries.length - 1].isIntersecting), {
            root: root === document ? null : root,
            rootMargin: LIVE_MARGIN,
          });
    sizes.observe(card);
    visibility?.observe(card);
    return () => {
      sizes.disconnect();
      visibility?.disconnect();
    };
  }
  let register = roots.get(root);
  if (!register) {
    register = watchRoot(root);
    roots.set(root, register);
  }
  return register(card, watch);
}

/** The widget's height by the width it has: what the page last reported there, from the first render on. */
function useWidgetHeight(key: string, kind: InteractiveWidgetKind, sessionId: string, mobile: boolean) {
  const stage = useRef<HTMLDivElement>(null);
  const [bucket, setBucket] = useState(() => sessionWidthBucket(sessionId));
  const last = useRef(startWidgetHeight(kind, mobile));
  const resize = useCallback(
    (width: number) => {
      if (width <= 0) return;
      const next = widgetWidthBucket(width);
      if (sessionWidthBucket(sessionId) !== next) noteSessionWidthBucket(sessionId, next);
      setBucket((prev) => (prev === next ? prev : next));
    },
    [sessionId]
  );
  useLayoutEffect(() => {
    if (!stage.current) return;
    const height =
      kind === 'chart'
        ? startWidgetHeight(kind, mobile)
        : clampWidgetHeight(rememberedWidgetHeight(key, bucket) ?? last.current, mobile);
    if (stage.current.style.height !== `${height}px`) stage.current.style.height = `${height}px`;
  });
  const report = useCallback(
    (reported: unknown, held: boolean) => {
      if (kind === 'chart' || !stage.current) return;
      const current = clampWidgetHeight(rememberedWidgetHeight(key, bucket) ?? last.current, mobile);
      const next = nextWidgetHeight(current, reported, mobile);
      rememberWidgetHeight(key, bucket, next, held);
      last.current = next;
      if (stage.current.style.height !== `${next}px`) stage.current.style.height = `${next}px`;
    },
    [kind, key, bucket, mobile]
  );
  return { stage, resize, held: heldWidgetHeight(key, bucket), report };
}

/** Whether the widget holds one of its session's live frames. One evicted for a newer widget waits for the reader, or
 *  for its next way into view. */
function useLiveSlot(wanted: boolean, near: boolean, sessionId: string) {
  const [evicted, setEvicted] = useState(false);
  const [owner, setOwner] = useState<string | null>(null);
  const [slot] = useState(() => ({ evict: () => setEvicted(true) }));
  if (evicted && !near) setEvicted(false);
  const requested = wanted && !evicted;
  if (!requested && owner !== null) setOwner(null);
  useLayoutEffect(() => {
    if (!requested) return undefined;
    claimLiveWidget(sessionId, slot);
    setOwner(sessionId);
    return () => releaseLiveWidget(sessionId, slot);
  }, [requested, sessionId, slot]);
  const touch = useCallback(() => claimLiveWidget(sessionId, slot), [sessionId, slot]);
  return { live: requested && owner === sessionId, evicted, touch, resume: () => setEvicted(false) };
}

function SourceView() {
  return <div className="markdown-code freedog-widget-code">{useContext(WidgetSource)}</div>;
}

const WidgetCard = memo(function WidgetCard({
  kind,
  source,
  hash,
  title,
  blockKey,
  unit,
  copyControl: CopyControl,
}: {
  kind: InteractiveWidgetKind;
  source: string;
  hash: string;
  title: string;
  blockKey: string;
  unit?: string;
  copyControl?: MarkdownCopyControl;
}) {
  const scope = useContext(MarkdownInteractiveWidgetContext);
  const key = widgetKey(scope, blockKey, hash);
  const mobile = useSyncExternalStore(subscribePhone, isPhoneSurfaceMarked, () => false);
  const touchSurface = mobile || isMobileDeviceSurface();
  const surfaceActive = useSurfaceActive();
  const card = useRef<HTMLElement>(null);
  const [near, setNear] = useState(typeof IntersectionObserver === 'undefined');
  const { stage, resize, held, report } = useWidgetHeight(key, kind, scope.sessionId, mobile);
  useLayoutEffect(() => {
    if (card.current) return watchCard(card.current, { near: setNear, resize });
    return undefined;
  }, [resize]);
  const [view, setView] = useState(() => widgetView(key));
  // The last load took the page down with it: it runs again only when asked.
  const [interrupted, setInterrupted] = useState(() => widgetMountInterrupted(hash));
  const [engaged, setEngaged] = useState(false);
  const [shown, setShown] = useState(false);
  const showsCode = view.code || view.unavailable;
  const wanted = surfaceActive && near && !showsCode && !view.collapsed && !interrupted;
  const { live, evicted, touch, resume } = useLiveSlot(wanted, near, scope.sessionId);
  if (!live && (engaged || shown)) {
    setEngaged(false);
    setShown(false);
  }
  const frame = useDeferredModule(frameModule, { load: live, retry: true });
  const shield = useRef<HTMLButtonElement>(null);
  const releasing = useRef(false);
  // The control that let go of the page is gone: the focus goes to what enters it again.
  useLayoutEffect(() => {
    if (!releasing.current || engaged) return;
    releasing.current = false;
    shield.current?.focus({ preventScroll: true });
  });
  const change = useCallback(
    (next: Partial<WidgetView>) => {
      setView((prev) => {
        const changed = { ...prev, ...next };
        rememberWidgetView(key, changed);
        return changed;
      });
    },
    [key]
  );
  const onShown = useCallback(() => setShown(true), []);
  const onUnavailable = useCallback(() => change({ unavailable: true }), [change]);
  const paused = !live && (interrupted || evicted);
  return (
    <section
      ref={card}
      className="freedog-widget"
      aria-label={title}
      data-md-unit={unit}
      data-freedog-widget={kind}
      data-collapsed={view.collapsed ? '' : undefined}
    >
      <div className="freedog-widget-head">
        <span className="freedog-widget-name">
          <span className="freedog-widget-title" title={title}>
            {title}
          </span>
          <KindPill kind={kind} />
        </span>
        <span className="freedog-widget-actions">
          <span className="freedog-widget-texts">
            {live && engaged ? (
              <button
                type="button"
                className="freedog-widget-action is-engaged"
                data-widget-release=""
                onClick={() => {
                  releasing.current = true;
                  setEngaged(false);
                }}
              >
                {t('Stop interacting')}
              </button>
            ) : null}
            {view.collapsed ? null : (
              <button
                type="button"
                className="freedog-widget-action"
                data-widget-view=""
                onClick={() => {
                  change({ code: !showsCode, unavailable: false });
                  resume();
                }}
              >
                {showsCode ? t('Preview') : t('View code')}
              </button>
            )}
          </span>
          {CopyControl ? (
            <CopyControl value={source} label="Copy code" className="freedog-widget-action is-icon" />
          ) : null}
          <button
            type="button"
            className="freedog-widget-action is-icon"
            aria-label={view.collapsed ? t('Unfold') : t('Collapse')}
            data-tooltip={view.collapsed ? t('Unfold') : t('Collapse')}
            data-tooltip-side="top"
            aria-expanded={!view.collapsed}
            data-widget-collapse=""
            onClick={() => change({ collapsed: !view.collapsed })}
          >
            {view.collapsed ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronUp size={14} aria-hidden="true" />}
          </button>
        </span>
      </div>
      {view.collapsed ? null : (
        <>
          {view.unavailable ? (
            <div className="freedog-widget-note" role="status">
              {t('The interactive view could not be loaded; showing its source.')}
            </div>
          ) : null}
          {showsCode ? (
            <SourceView />
          ) : (
            <div ref={stage} className="freedog-widget-stage" data-shown={shown ? '' : undefined}>
              {live && frame ? (
                <frame.InteractiveWidgetFrame
                  kind={kind}
                  source={source}
                  hash={hash}
                  title={title}
                  interactive={engaged}
                  held={held}
                  onShown={onShown}
                  onHeight={report}
                  onUnavailable={onUnavailable}
                />
              ) : null}
              {live && !shown ? <span className="freedog-widget-loading">{t('Loading…')}</span> : null}
              {live && !engaged ? (
                <button
                  ref={shield}
                  type="button"
                  className="freedog-widget-shield"
                  data-widget-shield=""
                  onClick={() => {
                    touch();
                    setEngaged(true);
                  }}
                >
                  <span>{touchSurface ? t('Tap to interact') : t('Click to interact')}</span>
                </button>
              ) : null}
              {paused ? (
                <button
                  type="button"
                  className="freedog-widget-run"
                  data-widget-run=""
                  onClick={() => {
                    setInterrupted(false);
                    resume();
                  }}
                >
                  <span>{touchSurface ? t('Tap to run widget') : t('Click to run widget')}</span>
                </button>
              ) : null}
            </div>
          )}
        </>
      )}
    </section>
  );
});

interface WidgetProps {
  kind: InteractiveWidgetKind;
  code: CodeOnUse;
  card: ReactNode;
  pre: ReactNode;
  blockKey: string;
  unit?: string;
  copyControl?: MarkdownCopyControl;
}

function sameNode(a: ReactNode, b: ReactNode) {
  if (Object.is(a, b)) return true;
  if (!isValidElement<Record<string, unknown>>(a) || !isValidElement<Record<string, unknown>>(b)) return false;
  if (a.type !== b.type || a.key !== b.key) return false;
  const keys = Object.keys(a.props);
  return (
    keys.length === Object.keys(b.props).length &&
    keys.every((key) => Object.hasOwn(b.props, key) && Object.is(a.props[key], b.props[key]))
  );
}

function sameWidget(a: WidgetProps, b: WidgetProps) {
  return (
    a.kind === b.kind &&
    a.blockKey === b.blockKey &&
    a.unit === b.unit &&
    a.copyControl === b.copyControl &&
    Object.is(a.code.revision, b.code.revision) &&
    sameNode(a.pre, b.pre) &&
    sameNode(a.card, b.card)
  );
}

/** `code` is the fence's text; `card` its ordinary code card, which a chart that is no JSON object stays; `pre` that
 *  card's code alone. */
export const MarkdownInteractiveWidget = memo(function MarkdownInteractiveWidget({
  kind,
  code,
  card,
  pre,
  blockKey,
  unit,
  copyControl,
}: WidgetProps) {
  const { streaming } = useContext(MarkdownInteractiveWidgetContext);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `revision` is new whenever the text is
  const source = useMemo(() => (streaming ? null : code.text()), [streaming, code.revision]);
  const widget = useMemo(() => {
    if (source === null) return null;
    const chart = kind === 'chart' ? parseWidgetChart(source) : null;
    if (kind === 'chart' ? !chart : !source.trim()) return null;
    return { hash: widgetContentHash(source), title: interactiveWidgetTitle(source, chart) };
  }, [kind, source]);
  if (source === null) return <WidgetPlaceholder kind={kind} unit={unit} code={pre} />;
  if (!widget) return card;
  return (
    <WidgetSource.Provider value={pre}>
      <WidgetCard
        key={widget.hash}
        kind={kind}
        source={source}
        hash={widget.hash}
        title={widget.title || (kind === 'chart' ? t('Interactive chart') : t('Interactive UI'))}
        blockKey={blockKey}
        unit={unit}
        copyControl={copyControl}
      />
    </WidgetSource.Provider>
  );
}, sameWidget);
