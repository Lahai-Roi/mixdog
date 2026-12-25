import { createContext, memo, useContext, useEffect, useLayoutEffect, useMemo, useRef } from 'react';

import { rememberParkedText } from './conversation-find-highlight';
import type { MarkdownAstRoot } from './markdown-ast';
import { useMarkdownAst } from './MarkdownAstBody';
import { useParkedBlock } from './markdown-block';
import {
  type BlockParking,
  MarkdownBlockParkingContext,
  PARKED_ATTRIBUTE,
  UNIT_ATTRIBUTE,
} from './markdown-block-parking';
import type { MarkdownCopyControl } from './markdown-components';
import {
  isMarkdownPage,
  type MarkdownAstChild,
  type MarkdownPage,
  type MarkdownReplacement,
  type MarkdownUnit,
  NO_REPLACEMENT,
} from './markdown-document';
import type { StreamFadeTimeline } from './markdown-stream-fade';
import { containsFencedCodeMarkdown, MarkdownSourceFallback, usePublishedFallbackCode } from './MarkdownSourceFallback';

const NO_CODE = [] as const;

interface DocumentScope {
  fadeTimeline: StreamFadeTimeline | null;
  copyControl: MarkdownCopyControl;
  parking: BlockParking | null;
  replaced: MarkdownReplacement;
}

// Stays the same object while the reply streams: a new value would reach
// every unit.
const DocumentScopeContext = createContext<DocumentScope | null>(null);

/** Parking knows the unit by its key: the box it measured for it goes when
 *  the unit shows another node, and while the reply grows a held unit stays. */
function useUnitParking(
  parking: BlockParking | null,
  id: string | null,
  node: MarkdownAstChild | null,
  held: boolean
): void {
  const measured = useRef(node);
  useLayoutEffect(() => {
    if (id && measured.current !== node) parking?.release(id);
    measured.current = node;
  });
  useLayoutEffect(() => {
    if (!parking || !id || !held) return;
    parking.hold(id, true);
    return () => parking.hold(id, false);
  }, [parking, id, held]);
  // The unit left the reply, and nothing is kept for its code blocks. They
  // leave in the commit's layout phase, which this cleanup comes after.
  useEffect(
    () => () => {
      if (id) parking?.release(id);
    },
    [parking, id]
  );
}

/** Text whose parse is still to land: fenced code shows as source and prose
 *  shows as a height-preserving plain-text fallback while the async parse settles. The code it renders is published for
 *  `unit` (renderedFallbackCode). `replaced`: the replacements of the reply's text so far; while they and where the unit
 *  starts stay, its text only grows. */
function UnitWaiting({
  unit,
  text,
  pending,
  copyControl,
  replaced,
}: {
  unit: MarkdownUnit;
  text: string;
  pending: boolean;
  copyControl: MarkdownCopyControl;
  replaced: number;
}) {
  const fenced = Boolean(text.trim()) && containsFencedCodeMarkdown(text);
  usePublishedFallbackCode(fenced ? null : unit, NO_CODE);
  const marker = pending ? <span hidden data-transcript-pending /> : null;
  if (!text.trim()) return marker;
  if (!fenced) {
    // The blank lines around a block are no lines of it once parsed: kept under `pre-wrap` they drew it a line taller.
    return (
      <p className="markdown-plain">
        {text.replace(/^(?:[ \t]*\r?\n)+/, '').trimEnd()}
        {marker}
      </p>
    );
  }
  return (
    <>
      <MarkdownSourceFallback text={text} copyControl={copyControl} unit={unit} grows={`${unit.from}:${replaced}`} />
      {marker}
    </>
  );
}

const MarkdownDocumentUnit = memo(function MarkdownDocumentUnit({ unit }: { unit: MarkdownUnit }) {
  const scope = useContext(DocumentScopeContext) as DocumentScope;
  const { replaced, parking, fadeTimeline, copyControl } = scope;
  // The last parse this slot showed, and the replacements of the reply's text by then.
  const lastBody = useRef<{ unit: MarkdownUnit; replaced: number } | null>(null);
  const lastWaitingText = useRef('');
  const kept = lastBody.current;
  if (unit.node) lastBody.current = { unit, replaced: replaced.count };
  else if (kept && kept.replaced !== replaced.count) {
    // The text was replaced since: a parse of what it replaced shows no more.
    const gone = replaced.count - kept.replaced > 1 || kept.unit.end > replaced.from;
    lastBody.current = gone ? null : { unit: kept.unit, replaced: replaced.count };
    if (gone) lastWaitingText.current = '';
  }
  const bodyUnit = lastBody.current?.unit ?? null;
  const bodyNode = bodyUnit?.node ?? null;
  const text = unit.text ?? '';
  if (!bodyUnit && text.trim()) lastWaitingText.current = text;
  let shownText = text;
  if (!text.trim() && unit.pending) shownText = lastWaitingText.current;
  const isElementBody = !bodyNode || bodyNode.type === 'element';
  const parkingId = bodyUnit ? bodyUnit.key : null;
  const parkKey = parking && isElementBody ? (parkingId ?? unit.key) : null;
  const parked = useParkedBlock(parkKey, parking);
  useUnitParking(parking, parkingId, bodyNode, bodyUnit?.held ?? false);
  // Text shown as its fallback is on screen: its parse, landing, does not fade it in again.
  const fallbackShown = !bodyNode && Boolean(text.trim());
  useLayoutEffect(() => {
    if (fadeTimeline && fallbackShown)
      fadeTimeline.appear({ from: unit.from, to: unit.end, stretches: [] }, performance.now());
  }, [fadeTimeline, fallbackShown, unit.from, unit.end]);
  const astRoot = useMemo(
    () => (bodyNode && !parked ? ({ type: 'root', children: [bodyNode] } as MarkdownAstRoot) : null),
    [bodyNode, parked]
  );
  const renderedBody = useMarkdownAst(
    astRoot,
    copyControl,
    {
      timeline: fadeTimeline,
      offset: bodyUnit?.base ?? 0,
      from: bodyUnit?.from ?? 0,
      end: bodyUnit?.end,
    },
    parking && bodyUnit ? bodyUnit.key : null
  );
  // The line breaks a whole parse keeps between blocks are no block: no element of their own, as in a reply read whole,
  // and no box beside a block that parks.
  if (bodyUnit && bodyNode && bodyNode.type !== 'element') {
    return renderedBody;
  }
  if (parked && parkKey) {
    // Keyed apart from the mounted div so a returning block is always a fresh element for IntersectionObserver.
    return (
      <div
        key="parked"
        ref={(box) => {
          if (box) rememberParkedText(box, parked.text);
        }}
        {...{ [PARKED_ATTRIBUTE]: parkKey }}
        aria-hidden="true"
        style={{ height: parked.height, marginTop: parked.before, marginBottom: parked.after }}
      />
    );
  }
  const empty = !bodyNode && !shownText.trim();
  const pendingAfterBody = !unit.node && unit.pending ? <span hidden data-transcript-pending /> : null;
  return (
    <div
      key="mounted"
      className="markdown-unit"
      hidden={empty || undefined}
      {...(parking && parkingId ? { [UNIT_ATTRIBUTE]: parkingId } : undefined)}
    >
      {bodyUnit && bodyNode ? (
        <>
          {renderedBody}
          {pendingAfterBody}
        </>
      ) : (
        <UnitWaiting
          unit={unit}
          text={shownText}
          pending={unit.pending ?? false}
          copyControl={copyControl}
          replaced={replaced.count}
        />
      )}
    </div>
  );
});

/** A page adds no element: its units are children of the reply's element. */
function PageItems({ page }: { page: MarkdownPage }) {
  return page.items.map((item) =>
    isMarkdownPage(item) ? (
      <MarkdownDocumentPage key={item.key} page={item} />
    ) : (
      <MarkdownDocumentUnit key={item.slotKey ?? item.key} unit={item} />
    )
  );
}

// Its own pages are this memo too: one page that changes renders alone.
const MarkdownDocumentPage = memo(PageItems);

/** A reply's pages (markdown-document), live or finished alike. `replaced`: the last replacement of a live reply's text. */
export const MarkdownDocumentView = memo(function MarkdownDocumentView({
  root,
  fadeTimeline,
  copyControl,
  replaced = NO_REPLACEMENT,
}: {
  root: MarkdownPage;
  fadeTimeline: StreamFadeTimeline | null;
  copyControl: MarkdownCopyControl;
  replaced?: MarkdownReplacement;
}) {
  const parking = useContext(MarkdownBlockParkingContext);
  const scope = useMemo(
    () => ({ fadeTimeline, copyControl, parking, replaced }),
    [fadeTimeline, copyControl, parking, replaced]
  );
  return (
    <DocumentScopeContext.Provider value={scope}>
      <MarkdownDocumentPage page={root} />
    </DocumentScopeContext.Provider>
  );
});
