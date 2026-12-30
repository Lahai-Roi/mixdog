import { ChevronDown, ChevronUp, X } from 'lucide-react';
import {
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { createFindPainter } from './conversation-find-highlight';
import {
  type FindMatch,
  type FindPass,
  FindReading,
  findPass,
  holdsLiveThought,
  stepMatch,
} from './conversation-find-model';
import { offerConversationFind } from './conversation-find-store';
import { publishedPagesVersion, subscribePublishedPages } from './markdown-document';
import {
  readBackStoredPastes,
  storedPasteIds,
  storedPastesVersion,
  subscribeStoredPastes,
} from './transcript-attachments';
import { t } from './i18n';
import {
  preloadSyncMarkdownParser,
  subscribeSyncMarkdownParser,
  syncMarkdownParserLoad,
} from './markdown-worker-client';
import { isImeKey } from './question-card-keys';
import { useSurfaceActive } from './surface-activity';
import { usePaneKey } from './pane-key-context';
import { isTerminalFindChord } from './TerminalFindBar';
import { ownScrollWrites } from './own-scroll-writes';
import { transcriptDockInset } from './transcript-list-dock-inset';
import {
  openReaderPlace,
  owedReaderPlace,
  pendingReaderPlace,
  readerRows,
  releaseReaderScope,
  settleOwedReaderPlace,
  useReaderPane,
} from './transcript-list-reader-place';
import type { TranscriptRowModel } from './transcript-rows';
import { defaultSessionLaneStore } from './session-lane-store';
import { lineOver, searchedRows } from './turn-fold';
import { chooseWork } from './chosen-work';
import { liveThoughtOf } from './working-line';

const BODY_PENDING = '[data-transcript-pending]:not([data-transcript-pending="read"])';
const IS_MAC = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform);
/** Surfaces a conversation may hold that keep a find of their own. */
const OWN_FIND = '.xterm, .monaco-editor, .rich-markdown';

/** Ctrl+F (Cmd+F on macOS) in a conversation, outside a surface with its own find. */
export function isConversationFindChord(event: KeyboardEvent, isMac = IS_MAC): boolean {
  if (!isTerminalFindChord(event, isMac)) return false;
  const target = event.target as Partial<Element> | null;
  return !target?.closest?.(OWN_FIND);
}

/** The history above the rows held: its page is read on request. */
interface ConversationFindOlder {
  load(): void;
  reading: boolean;
}

const NO_MATCHES: readonly FindMatch[] = [];
const subscribeNothing = (): (() => void) => () => {};
const noVersion = (): number => 0;

/** One conversation's find: the query, the rows that hold it, the current one and the moves between them.
 *
 *  A move opens the reader at the current row's record (transcript-list-reader-place.ts), so a row the list has not
 *  mounted is read and put mid-view like any place the reader returns to; a row not stored yet stands at the live end,
 *  and the move takes the reader there. Nothing else moves the view: rows arriving change the count only.
 *
 *  Follow: a move lets go of the end as a reader scrolling away does. Closing the bar leaves the view at the current
 *  match and holds nothing: the transcript takes follow back as for any reader, once the view stands at the end again. */
export function useConversationFind({
  rows: shownRows,
  sessionKey,
  sessionId,
  viewport,
  pauseFollow,
  toEnd,
  older,
  offered,
}: {
  rows: readonly TranscriptRowModel[];
  sessionKey: string;
  /** The stored session the rows show ('' for a draft): its live replies and read-back pastes, as its rows read them. */
  sessionId: string;
  viewport: RefObject<HTMLDivElement | null>;
  pauseFollow: () => void;
  /** Takes the reader to the live end (a match not stored yet). */
  toEnd: () => void;
  /** Absent once the rows held begin with the conversation's first. */
  older: ConversationFindOlder | null;
  /** The conversation is the one on screen in its pane: the pane's strip may toggle its bar. */
  offered: boolean;
}) {
  const pane = usePaneKey();
  // Where the reader's place is kept: the pane's, or a dock panel's own scope (ReaderPlaceScope).
  const readerPane = useReaderPane();
  // A retained or parked conversation searches and marks nothing until it is shown again.
  const shown = useSurfaceActive();
  const [open, setOpen] = useState(false);
  const [query, setQueryState] = useState('');
  const [currentKey, setCurrentKey] = useState<string | null>(null);
  const [jumpNonce, setJumpNonce] = useState(0);
  const [focusNonce, setFocusNonce] = useState(0);
  const [shownSession, setShownSession] = useState(sessionKey);
  if (shownSession !== sessionKey) {
    setShownSession(sessionKey);
    setCurrentKey(null);
  }
  const searching = open && shown;
  const rows = useMemo(() => (searching ? searchedRows(shownRows).rows : shownRows), [searching, shownRows]);
  // Replies are read as they render: the bar waits for the resident markdown parser, and reads again once it is in.
  const parser = useSyncExternalStore(subscribeSyncMarkdownParser, syncMarkdownParserLoad, syncMarkdownParserLoad);
  // A live reply is read as its row rendered it (publishedPages): the live rows are read again when a row renders anew.
  const watchesLive = searching && rows.some((row) => row._tag === 'AssistantPart' && row.live);
  const published = useSyncExternalStore(
    watchesLive ? subscribePublishedPages : subscribeNothing,
    watchesLive ? publishedPagesVersion : noVersion
  );
  // The thought under way grows in the session's lane alone: its row is read again with every piece.
  const watchesThought = searching && sessionId !== '' && rows.some(holdsLiveThought);
  const followThought = useCallback(
    (listener: () => void) => (watchesThought ? defaultSessionLaneStore.subscribe(sessionId, listener) : () => {}),
    [watchesThought, sessionId]
  );
  const thought = useSyncExternalStore(followThought, () =>
    watchesThought ? defaultSessionLaneStore.get(sessionId)?.streamingThought : null
  );
  // A paste of a row never mounted is read back for the search: every loaded row is searched, not only those drawn.
  const pasteIds = useMemo(
    () =>
      searching && query !== '' && sessionId !== ''
        ? storedPasteIds(
            rows.flatMap((row) => (row._tag === 'UserMessage' ? [row.item] : [])),
            sessionId
          )
        : '',
    [searching, query, rows, sessionId]
  );
  useEffect(() => readBackStoredPastes(sessionId, pasteIds), [sessionId, pasteIds]);
  const pastes = useSyncExternalStore(
    searching ? subscribeStoredPastes : subscribeNothing,
    searching ? storedPastesVersion : noVersion
  );
  useEffect(() => {
    if (searching) void preloadSyncMarkdownParser();
  }, [searching]);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const barRef = useRef<HTMLDivElement | null>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const composing = useRef(false);
  const shownRowsRef = useRef(shownRows);
  shownRowsRef.current = shownRows;
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const currentRef = useRef(currentKey);
  currentRef.current = currentKey;
  // One pass over the rows per query or rows change: the pass a keystroke runs is the one its render reads. A live row
  // rendering anew searches the live rows alone.
  const scan = useRef<{
    rows: readonly TranscriptRowModel[];
    query: string;
    read: readonly unknown[];
    live: readonly unknown[];
    pass: FindPass;
  } | null>(null);
  const [reading] = useState(() => new FindReading());
  const prevSessionRef = useRef(sessionKey);
  if (prevSessionRef.current !== sessionKey) {
    prevSessionRef.current = sessionKey;
    reading.clear();
    scan.current = null;
  }
  // Everything a pass reads besides the rows, the query and the live rows' pages: what the settled rows are read with.
  const readRef = useRef<readonly unknown[]>([]);
  const read = [parser, sessionId, pastes, sessionKey];
  if (read.some((value, index) => value !== readRef.current[index])) readRef.current = read;
  const matchesFor = useCallback(
    (inRows: readonly TranscriptRowModel[], text: string): readonly FindMatch[] => {
      if (!text) return NO_MATCHES;
      const held = scan.current;
      const same = held && held.rows === inRows && held.query === text && held.read === readRef.current;
      if (same && held.live[0] === published && held.live[1] === thought) return held.pass.matches;
      const [, session] = readRef.current as [unknown, string];
      const live = (id: unknown) => liveThoughtOf(defaultSessionLaneStore.get(session), id);
      const pass = findPass(inRows, text, { session, reading, live }, same ? held.pass : null);
      scan.current = { rows: inRows, query: text, read: readRef.current, live: [published, thought], pass };
      return pass.matches;
    },
    [reading, published, thought]
  );
  const matches = searching ? matchesFor(rows, query) : NO_MATCHES;
  // biome-ignore lint/correctness/useExhaustiveDependencies: sessionKey resets FindReading cache on session switch
  useEffect(() => {
    if (!searching) return undefined;
    return () => {
      reading.clear();
      scan.current = null;
    };
  }, [searching, reading, sessionKey]);
  const currentIndex = currentKey === null ? -1 : matches.findIndex((match) => match.key === currentKey);

  const jumpNonceRef = useRef(0);
  const pendingCenterRef = useRef<{ key: string; liveEnd: boolean; nonce: number; readySince: number | null } | null>(
    null
  );
  const view = useCallback(() => {
    const seen = viewport.current ? readerRows(viewport.current) : null;
    if (!seen) return null;
    const { rows: searched, first } = searchedRows(shownRowsRef.current);
    return { from: first[seen.from] ?? searched.length, to: (first[seen.to + 1] ?? searched.length) - 1 };
  }, [viewport]);
  const jump = useCallback(
    (match: FindMatch, text: string) => {
      setCurrentKey(match.key);
      const line = lineOver(shownRowsRef.current, match.key);
      if (line) chooseWork(line.rows.map(({ key }) => [key, true]));
      const nextNonce = jumpNonceRef.current + 1;
      jumpNonceRef.current = nextNonce;
      setJumpNonce(nextNonce);
      if (match.position === undefined) {
        pendingCenterRef.current = { key: match.key, liveEnd: true, nonce: nextNonce, readySince: null };
        toEnd();
        return;
      }
      if (!readerPane) return;
      pendingCenterRef.current = { key: match.key, liveEnd: false, nonce: nextNonce, readySince: null };
      pauseFollow();
      openReaderPlace(readerPane, sessionKey, { position: match.position, key: match.key, top: 'center', find: text });
    },
    [readerPane, pauseFollow, sessionKey, toEnd]
  );
  /** Makes a match of `text` current: the one current already when it still holds the text, else the nearest the
   *  reader's view. `move`: the reader is taken there (never while an IME composes). */
  const select = useCallback(
    (text: string, move: 'new' | 'always' | 'never') => {
      const found = matchesFor(rowsRef.current, text);
      const held = found.find((match) => match.key === currentRef.current);
      const match = held ?? stepMatch(found, null, 1, view());
      if (!match) {
        setCurrentKey(null);
        return;
      }
      if (move === 'always' || (move === 'new' && !held)) jump(match, text);
      else setCurrentKey(match.key);
    },
    [jump, matchesFor, view]
  );
  const setQuery = useCallback(
    (next: string) => {
      setQueryState(next);
      select(next, composing.current ? 'never' : 'new');
    },
    [select]
  );
  const composition = useCallback(
    (phase: 'start' | 'end', text: string) => {
      composing.current = phase === 'start';
      // The committed text is searched as one keystroke is: the reader is taken to its match once.
      if (phase === 'end') select(text, 'always');
    },
    [select]
  );
  const step = useCallback(
    (direction: 1 | -1) => {
      const match = stepMatch(matches, currentRef.current, direction, view());
      if (match) jump(match, query);
    },
    [jump, matches, query, view]
  );
  // With no current match among the rows (a first one streaming in for a query that had none, the current one rewound
  // away), the nearest the reader's view becomes current where it is.
  useLayoutEffect(() => {
    if (currentIndex >= 0 || matches.length === 0 || composing.current) return;
    const match = stepMatch(matches, null, 1, view());
    if (match) setCurrentKey(match.key);
  }, [currentIndex, matches, view]);
  const openFind = useCallback(() => {
    const active = document.activeElement as HTMLElement | null;
    if (!barRef.current?.contains(active)) returnFocus.current = active;
    setOpen(true);
    setFocusNonce((nonce) => nonce + 1);
  }, []);
  const close = useCallback(() => {
    pendingCenterRef.current = null;
    setOpen(false);
    composing.current = false;
    // A dock panel's scope holds the match's place only while its find is open; a pane keeps its reader's.
    releaseReaderScope(readerPane);
    const back = returnFocus.current;
    returnFocus.current = null;
    if (back?.isConnected && typeof back.focus === 'function') back.focus({ preventScroll: true });
  }, [readerPane]);
  const closeRef = useRef(close);
  closeRef.current = close;

  // The open bar owns Esc for its pane while the reader works in it: focus in the bar, or on the page after a control
  // of the bar went away under it (the scope line's button once the history is whole). It is taken before any card
  // of the conversation hears it (window capture runs ahead of the document's).
  useEffect(() => {
    if (!searching) return undefined;
    const inBar = (node: EventTarget | null): boolean =>
      node instanceof Node && Boolean(barRef.current?.contains(node));
    let engaged = inBar(document.activeElement);
    const note = (event: Event) => {
      engaged = inBar(event.target);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || isImeKey(event)) return;
      if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return;
      const focus = document.activeElement;
      if (!inBar(focus) && !((!focus || focus === document.body) && engaged)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      closeRef.current();
    };
    window.addEventListener('keydown', onKey, true);
    document.addEventListener('focusin', note, true);
    document.addEventListener('pointerdown', note, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      document.removeEventListener('focusin', note, true);
      document.removeEventListener('pointerdown', note, true);
    };
  }, [searching]);

  const pauseFollowRef = useRef(pauseFollow);
  pauseFollowRef.current = pauseFollow;

  const root = viewport.current;
  const painterRef = useRef<ReturnType<typeof createFindPainter> | null>(null);
  const paintedQueryRef = useRef<string | null>(null);
  const centerFrameRef = useRef(0);
  const tryCenterRef = useRef<() => void>(() => {});
  const currentMatchPositionRef = useRef<string | undefined>(undefined);
  currentMatchPositionRef.current = currentIndex >= 0 ? matches[currentIndex]?.position : undefined;

  // Keep the painter and MutationObserver alive across stepping/query changes.
  useLayoutEffect(() => {
    if (!searching || !root) {
      pendingCenterRef.current = null;
      painterRef.current = null;
      paintedQueryRef.current = null;
      return undefined;
    }
    const painter = createFindPainter(root);
    painterRef.current = painter;
    paintedQueryRef.current = null;
    const cancelCenter = (): void => {
      pendingCenterRef.current = null;
      if (centerFrameRef.current) {
        window.cancelAnimationFrame(centerFrameRef.current);
        centerFrameRef.current = 0;
      }
    };
    const observer = new MutationObserver((records) => {
      painter.update(records);
      tryCenterRef.current();
    });
    observer.observe(root, { childList: true, subtree: true, characterData: true });
    root.addEventListener('wheel', cancelCenter, { passive: true });
    root.addEventListener('pointerdown', cancelCenter, { passive: true });
    root.addEventListener('touchstart', cancelCenter, { passive: true });
    return () => {
      if (centerFrameRef.current) {
        window.cancelAnimationFrame(centerFrameRef.current);
        centerFrameRef.current = 0;
      }
      root.removeEventListener('wheel', cancelCenter);
      root.removeEventListener('pointerdown', cancelCenter);
      root.removeEventListener('touchstart', cancelCenter);
      observer.disconnect();
      painter.clear();
      painterRef.current = null;
      paintedQueryRef.current = null;
    };
  }, [searching, root]);
  // Paint on query change, swap active highlight on key change, and center the active match when ready.
  useLayoutEffect(() => {
    const painter = painterRef.current;
    if (!searching || !root || !painter) return;
    const activeKey = currentKey ?? '';
    const activePending = pendingCenterRef.current;
    if (activePending && (activePending.key !== activeKey || activePending.nonce !== jumpNonce)) {
      pendingCenterRef.current = null;
    }
    if (centerFrameRef.current) {
      window.cancelAnimationFrame(centerFrameRef.current);
      centerFrameRef.current = 0;
    }
    const CENTER_TIMEOUT_MS = 2_500;
    const retryCenter = (): void => {
      if (!pendingCenterRef.current) return;
      if (!centerFrameRef.current) {
        centerFrameRef.current = window.requestAnimationFrame(() => {
          centerFrameRef.current = 0;
          tryCenterRef.current();
        });
      }
    };
    const tryCenter = (): void => {
      const pending = pendingCenterRef.current;
      if (!pending || pending.key !== activeKey || pending.nonce !== jumpNonce) return;
      // Do not burn the readiness budget while TranscriptList is still landing the target row.
      if (readerPane && pendingReaderPlace(readerPane, sessionKey)) {
        pending.readySince = null;
        retryCenter();
        return;
      }
      const now = Date.now();
      if (pending.readySince === null) pending.readySince = now;
      const currentRow = Array.from(root.querySelectorAll<HTMLElement>('.transcript-virtual-row')).find(
        (el) => el.dataset.timelineKey === pending.key
      );
      const targetRect = painter.currentTargetRect();
      const viewRect = root.getBoundingClientRect();
      const usableHeight = viewRect.height > 0 ? Math.max(0, viewRect.height - transcriptDockInset(root)) : 0;
      const viewCenter = viewRect.top + usableHeight * 0.5;
      const delta = targetRect ? targetRect.top + targetRect.height * 0.5 - viewCenter : 0;
      const maxTop = Math.max(0, root.scrollHeight - root.clientHeight);
      const clamped = targetRect ? root.scrollTop + delta > maxTop + 1 || root.scrollTop + delta < -1 : false;
      const hasPending = Boolean(root.querySelector(BODY_PENDING));
      const layoutSettling =
        !pending.liveEnd &&
        (Boolean(currentRow?.querySelector(BODY_PENDING)) ||
          (hasPending && (clamped || (Boolean(readerPane) && owedReaderPlace(readerPane, sessionKey)))));
      if (!targetRect || viewRect.height <= 0 || layoutSettling) {
        if (now - pending.readySince < CENTER_TIMEOUT_MS) {
          retryCenter();
          return;
        }
        if (!targetRect || viewRect.height <= 0) {
          pendingCenterRef.current = null;
          return;
        }
      }
      pendingCenterRef.current = null;
      if (readerPane) settleOwedReaderPlace(readerPane, sessionKey);
      const prevTop = root.scrollTop;
      const nextTop = Math.max(0, Math.min(prevTop + delta, maxTop));
      const move = Math.abs(delta) > 4 && Math.abs(nextTop - prevTop) >= 1;
      const landedTop = move ? nextTop : prevTop;
      const shouldPauseFollow = pending.liveEnd && (landedTop < prevTop || landedTop < maxTop - 1);
      if (move) {
        ownScrollWrites(root, () => {
          root.scrollTop = nextTop;
        });
      }
      if (shouldPauseFollow) pauseFollowRef.current();
    };
    tryCenterRef.current = tryCenter;
    if (paintedQueryRef.current !== query) {
      const prevAnchor = painter.currentAnchor();
      paintedQueryRef.current = query;
      painter.paint(query, activeKey);
      const nextAnchor = painter.currentAnchor();
      if (
        !composing.current &&
        query !== '' &&
        activeKey !== '' &&
        prevAnchor !== null &&
        nextAnchor !== null &&
        prevAnchor.key === activeKey &&
        nextAnchor.key === activeKey &&
        (prevAnchor.kind !== nextAnchor.kind ||
          prevAnchor.startContainer !== nextAnchor.startContainer ||
          prevAnchor.startOffset !== nextAnchor.startOffset)
      ) {
        pendingCenterRef.current = {
          key: activeKey,
          liveEnd: currentMatchPositionRef.current === undefined,
          nonce: jumpNonce,
          readySince: null,
        };
      }
    } else {
      painter.setCurrentKey(activeKey);
    }
    tryCenter();
  }, [searching, query, currentKey, jumpNonce, readerPane, sessionKey, root]);
  useLayoutEffect(
    () => () => {
      pendingCenterRef.current = null;
    },
    []
  );
  const toggleRef = useRef(() => {});
  toggleRef.current = () => (open ? close() : openFind());
  useLayoutEffect(() => {
    if (!offered || !pane) return undefined;
    return offerConversationFind(pane, { open, toggle: () => toggleRef.current() });
  }, [offered, pane, open]);

  return {
    open,
    query,
    matches,
    currentIndex,
    focusNonce,
    inputRef,
    barRef,
    older,
    openFind,
    close,
    setQuery,
    composition,
    step,
  };
}

type ConversationFind = ReturnType<typeof useConversationFind>;

/** The find bar over a conversation: at its top right, or docked full width under the header on a phone. */
export function ConversationFindBar({ find, docked = false }: { find: ConversationFind; docked?: boolean }) {
  const { inputRef, barRef, query, matches, older } = find;
  // biome-ignore lint/correctness/useExhaustiveDependencies: each Ctrl+F (a new nonce) refocuses the field.
  useLayoutEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [find.focusNonce]);
  const total = matches.length;
  const none = Boolean(query) && total === 0;
  const current = find.currentIndex + 1;
  let count = '';
  if (none) count = t('No matching messages');
  else if (query) count = t('{{current}}/{{total}} messages', { current, total });
  const label = t('Find in conversation');
  return (
    <div ref={barRef} className="conversation-find-anchor" data-docked={docked ? 'true' : undefined}>
      {/* biome-ignore lint/a11y/useSemanticElements: a div keeps the overlay's flex row the stylesheet lays out */}
      <div className={`terminal-find conversation-find${none ? ' is-none' : ''}`} role="search" aria-label={label}>
        <input
          ref={inputRef}
          className="terminal-find-input conversation-find-input"
          type="text"
          placeholder={t('Find')}
          aria-label={label}
          spellCheck={false}
          value={query}
          onChange={(event) => find.setQuery(event.currentTarget.value)}
          onCompositionStart={(event) => find.composition('start', event.currentTarget.value)}
          onCompositionEnd={(event) => find.composition('end', event.currentTarget.value)}
          onKeyDown={(event) => {
            // An IME's own Enter (its commit arrives as keyCode 229 once isComposing has cleared) steps nothing.
            if (event.key !== 'Enter' || isImeKey(event.nativeEvent)) return;
            event.preventDefault();
            find.step(event.shiftKey ? -1 : 1);
          }}
        />
        <span className="terminal-find-count conversation-find-count" aria-live="polite">
          {docked && total > 0 ? (
            <>
              <span aria-hidden="true">{`${current}/${total}`}</span>
              <span className="sr-only">{count}</span>
            </>
          ) : (
            count
          )}
        </span>
        {!docked && <span className="terminal-find-separator" aria-hidden="true" />}
        <button
          type="button"
          className="terminal-find-button"
          aria-label={t('Previous match')}
          data-tooltip={t('Previous match (Shift+Enter)')}
          disabled={total === 0}
          onClick={() => find.step(-1)}
        >
          <ChevronUp size={16} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="terminal-find-button"
          aria-label={t('Next match')}
          data-tooltip={t('Next match (Enter)')}
          disabled={total === 0}
          onClick={() => find.step(1)}
        >
          <ChevronDown size={16} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="terminal-find-button"
          aria-label={t('Close')}
          data-tooltip={t('Close')}
          onClick={find.close}
        >
          <X size={16} aria-hidden="true" />
        </button>
      </div>
      {older && (
        <div className="conversation-find-scope">
          {t('Searching the loaded conversation')}
          {' · '}
          <button
            type="button"
            disabled={older.reading}
            // The field keeps focus: the button goes disabled, then away, under a pointer's press.
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              older.load();
              inputRef.current?.focus({ preventScroll: true });
            }}
          >
            {t('Load earlier history')}
          </button>
        </div>
      )}
    </div>
  );
}

export function ConversationFindHost({
  docked,
  openNonce,
  onQueryChange,
  ...options
}: Parameters<typeof useConversationFind>[0] & {
  docked: boolean;
  openNonce: number;
  onQueryChange: (query: string) => void;
}) {
  const find = useConversationFind(options);
  const openFindRef = useRef(find.openFind);
  openFindRef.current = find.openFind;
  const lastNonceRef = useRef(0);
  useLayoutEffect(() => {
    if (openNonce > lastNonceRef.current) {
      lastNonceRef.current = openNonce;
      openFindRef.current();
    }
  }, [openNonce]);
  const activeQuery = find.open ? find.query : '';
  useEffect(() => {
    onQueryChange(activeQuery);
  }, [activeQuery, onQueryChange]);
  return find.open ? <ConversationFindBar find={find} docked={docked} /> : null;
}
