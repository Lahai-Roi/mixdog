import {
  memo,
  type ReactNode,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from 'react';

import type { MarkdownAstRoot } from './markdown-ast';
import { type HeldElements, markdownElements } from './markdown-held-elements';
import { useKeptBlocks } from './markdown-kept-blocks';
import { highlightMentions, MarkdownMentionNamesContext } from './markdown-mentions';
import { markdownComponents, type MarkdownCopyControl } from './markdown-components';
import { applyStreamFade, type StreamFadeTimeline } from './markdown-stream-fade';

function useBodyFade(
  body: MarkdownAstRoot | null,
  fadeTimeline: StreamFadeTimeline | null,
  fadeOffset: number,
  fadeEnd: number | undefined,
  fadeFrom: number
) {
  const holder = useRef({});
  const subscribe = useCallback(
    (listener: () => void) => (fadeTimeline ? fadeTimeline.subscribeBody(holder.current, listener) : () => {}),
    [fadeTimeline]
  );
  const readSnapshot = useCallback(
    () => (fadeTimeline ? fadeTimeline.bodySnapshot(holder.current) : 0),
    [fadeTimeline]
  );
  const snapshot = useSyncExternalStore(subscribe, readSnapshot, readSnapshot);
  const held = snapshot < 0;
  const endedAt = held ? -snapshot - 1 : snapshot;
  // biome-ignore lint/correctness/useExhaustiveDependencies: `held` changes what the timeline wraps
  const fresh = useMemo(
    () =>
      body && fadeTimeline
        ? applyStreamFade(body, fadeOffset, fadeTimeline, Math.max(performance.now(), endedAt), fadeEnd, fadeFrom)
        : null,
    [body, fadeTimeline, fadeOffset, fadeEnd, fadeFrom, endedAt, held]
  );
  const until = fresh?.until ?? 0;
  // What this tree brings on screen starts fading as it commits; the row
  // stays live while text is still to come on screen or a body shows a fade
  // (useStreamFade).
  useLayoutEffect(() => {
    if (!fadeTimeline || !fresh) return;
    fadeTimeline.appear(fresh.appearance, performance.now());
  }, [fadeTimeline, fresh]);
  useLayoutEffect(() => {
    if (!fadeTimeline) return;
    fadeTimeline.show(holder.current, held || until > 0 ? until : 0);
  }, [fadeTimeline, until, held]);
  useLayoutEffect(() => {
    if (!fadeTimeline) return undefined;
    const key = holder.current;
    return () => fadeTimeline.show(key, 0);
  }, [fadeTimeline]);
  return fresh && fresh.until > 0 ? fresh : null;
}

/** How a body's text fades in: its reply's timeline, where the offsets of its
 *  tree count from in the reply, and the text of the reply it shows [from,
 *  end) (`end`: by default all revealed so far). */
interface MarkdownAstFade {
  timeline: StreamFadeTimeline | null;
  offset: number;
  from: number;
  end: number | undefined;
}

/** `root` as React elements, fading in as `fade` says. `place`: where the
 *  tree is in a reply whose blocks park (null: they do not): each code block
 *  is told its place under it, under which what is parked of its lines is
 *  kept while the block around it is out of the DOM (markdown-code-lines). */
export function useMarkdownAst(
  root: MarkdownAstRoot | null,
  copyControl: MarkdownCopyControl,
  fade: MarkdownAstFade,
  place: string | null
): ReactNode {
  const mentionNames = useContext(MarkdownMentionNamesContext);
  const body = useMemo(
    () => (root && mentionNames ? highlightMentions(root, mentionNames) : root),
    [root, mentionNames]
  );
  const shown = useBodyFade(body, fade.timeline, fade.offset, fade.end, fade.from);
  const base = markdownComponents(copyControl);
  // A body rendered once (a settled reply's) holds nothing; a live one, or one that renders again, holds what it makes, as
  // long as it is made alike.
  const making = useRef<{ base: object; place: string | null; held: HeldElements | null } | null>(null);
  if (!body) return null;
  const last = making.current;
  if (last?.base !== base || last.place !== place || !last.held) {
    making.current = { base, place, held: last || fade.timeline ? new WeakMap() : null };
  }
  return markdownElements(shown?.root ?? body, base, place, making.current?.held ?? null);
}

// A streamed token re-renders the owner while the same parse stays on screen;
// only a newly landed AST rebuilds the element tree.
export default memo(function MarkdownAstBody({
  root,
  copyControl,
  fadeTimeline = null,
  fadeOffset = 0,
  fadeEnd,
}: {
  root: MarkdownAstRoot;
  copyControl: MarkdownCopyControl;
  /** A streamed reply's timeline: its text fades in (markdown-stream-fade). */
  fadeTimeline?: StreamFadeTimeline | null;
  /** Where this body's text starts in the reply. */
  fadeOffset?: number;
  /** Where the text `root` was parsed from ends in the reply (by default all
   *  of it revealed so far). */
  fadeEnd?: number;
}) {
  const body = useMarkdownAst(
    root,
    copyControl,
    { timeline: fadeTimeline, offset: fadeOffset, from: fadeOffset, end: fadeEnd },
    null
  );
  return useKeptBlocks(root, body);
});
