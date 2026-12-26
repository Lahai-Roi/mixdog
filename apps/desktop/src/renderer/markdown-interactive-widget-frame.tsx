import { useEffect, useRef, useState } from 'react';

import {
  interactiveChartDocument,
  interactiveUiDocument,
  subscribeWidgetTheme,
  WIDGET_HEIGHT_REPORT,
  WIDGET_THEME_UPDATE,
  WIDGET_TOUCH_REPORT,
  type WidgetTheme,
  widgetThemeFromDocument,
} from './markdown-interactive-widget-page';
import { beginWidgetMount, type InteractiveWidgetKind } from './markdown-interactive-widget-state';
import { loadSandboxedPage, resolvePreviewFrameUrl } from './sandboxed-page-preview';
import { loadEchartsSource } from './visualize-inline-remote';

/** An opaque origin: never with `allow-same-origin`. */
const WIDGET_FRAME_SANDBOX = 'allow-scripts allow-forms';

interface WidgetFrameEvents {
  onShown: () => void;
  /** A height the page reported, unchecked, and whether it holds that height. */
  onHeight: (height: unknown, held: boolean) => void;
  /** The reader interacted inside the widget: refresh its LRU slot. */
  onTouch?: () => void;
  /** No frame here runs its scripts. */
  onUnavailable: () => void;
}

/** A widget's live page. Loads once per mount: its card mounts another for another source. */
export function InteractiveWidgetFrame({
  kind,
  source,
  hash,
  title,
  held,
  ...events
}: WidgetFrameEvents & {
  kind: InteractiveWidgetKind;
  source: string;
  hash: string;
  title: string;
  /** The height it was held at when it last ran here (0: none). */
  held: number;
}) {
  const [frame, setFrame] = useState<HTMLIFrameElement | null>(null);
  const latest = useRef(events);
  latest.current = events;
  const heldBefore = useRef(held);
  useEffect(() => {
    if (!frame) return undefined;
    let stopped = false;
    let shown = false;
    let unload: (() => void) | undefined;
    let settle: (() => void) | undefined;
    let painted: WidgetTheme | null = null;
    const paint = (theme: WidgetTheme) => {
      if (!shown || theme.css === painted?.css) return;
      painted = theme;
      frame.contentWindow?.postMessage({ type: WIDGET_THEME_UPDATE, theme }, '*');
    };
    const load = (page: (theme: WidgetTheme) => string) => {
      if (stopped) return;
      painted = widgetThemeFromDocument();
      settle = beginWidgetMount(hash);
      unload = loadSandboxedPage(
        frame,
        page(painted),
        () => {
          settle?.();
          shown = true;
          // The app's look may have changed while the page loaded.
          paint(widgetThemeFromDocument());
          latest.current.onShown();
        },
        undefined,
        undefined,
        () => {
          settle?.();
          latest.current.onUnavailable();
        },
        {
          frameUrl: resolvePreviewFrameUrl({ strictNetwork: true }),
          allowLinks: false,
          // Only messages of this frame's own window arrive here (loadSandboxedPage).
          onMessage: (data) => {
            if (data.type === WIDGET_TOUCH_REPORT) {
              latest.current.onTouch?.();
              return;
            }
            if (data.type !== WIDGET_HEIGHT_REPORT) return;
            settle?.();
            latest.current.onHeight(data.height, data.held === true);
          },
        }
      );
    };
    if (kind === 'ui') load((theme) => interactiveUiDocument(source, theme, heldBefore.current));
    else {
      loadEchartsSource().then(
        (echarts) => load((theme) => interactiveChartDocument(source, theme, echarts)),
        () => {
          if (!stopped) latest.current.onUnavailable();
        }
      );
    }
    const onWindowBlur = () => {
      if (document.activeElement === frame) latest.current.onTouch?.();
    };
    window.addEventListener('blur', onWindowBlur);
    const unsubscribe = subscribeWidgetTheme(paint);
    return () => {
      stopped = true;
      window.removeEventListener('blur', onWindowBlur);
      unsubscribe();
      unload?.();
      settle?.();
    };
  }, [frame, kind, source, hash]);
  return (
    <iframe
      ref={setFrame}
      title={title}
      className="freedog-widget-frame"
      sandbox={WIDGET_FRAME_SANDBOX}
      referrerPolicy="no-referrer"
    />
  );
}
