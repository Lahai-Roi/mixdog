import { useCallback, useLayoutEffect, useMemo, useReducer, useRef } from 'react';
import {
  CarriedFacts,
  carriedFirsts,
  carriedFrom,
  carriedState,
  keptFrom,
  noteCarried,
  sharedPrefix,
} from './list-carry';
import { groupSteps, type TranscriptRowModel } from './transcript-rows';
import { flattenedToolActivityItems } from './transcript-tool-core';
import { beginsTurn, keysBehind, noteFoldedAs, wholeRows } from './turn-fold';

const NONE: ReadonlySet<unknown> = new Set();
const NONE_FOLDED: ReadonlySet<Key> = new Set();
const NO_LEAVING: Leaving = new Map();

type Key = TranscriptRowModel['key'];
/** A row leaving, and the rows it stood under, nearest first, down to one that stays. */
type LeavingRow = { row: TranscriptRowModel; under: readonly Key[] };
type Leaving = ReadonlyMap<unknown, LeavingRow>;
/** `drawn`: the rows with the leaving ones among them, the first of which stands at `leavingFrom`. */
type Drawn = { drawn: readonly TranscriptRowModel[]; leavingFrom: number };
type Committed = Drawn & { rows: readonly TranscriptRowModel[]; sessionKey: string; leaving: Leaving };

/** Each key's first place among the rows, kept separate for `rows`, `wholeRows`, and `drawn` so one never evicts another. */
const rowPlaces = carriedFirsts((row: TranscriptRowModel) => row.key);
const wholeRowPlaces = carriedFirsts((row: TranscriptRowModel) => row.key);
const drawnPlaces = carriedFirsts((row: TranscriptRowModel) => row.key);

/** The calls and thoughts a row shows, by the id of the row each stands for. */
const callIds = (row: TranscriptRowModel): string[] =>
  row._tag === 'ToolActivity'
    ? flattenedToolActivityItems(groupSteps(row)).map((call) => String(call.rowId ?? call.id))
    : [];

/** The calls the rows show. */
const callsShown = carriedState<TranscriptRowModel, CarriedFacts<string, true>>({
  make: () => new CarriedFacts(),
  rewind: (calls, from) => calls.rewind(from),
  read(calls, rows, from) {
    for (let at = from; at < rows.length; at += 1) {
      const row = rows[at] as TranscriptRowModel;
      if (row._tag !== 'ToolActivity') continue;
      for (const id of callIds(row)) if (!calls.has(id)) calls.set(at, id, true);
    }
  },
});

/** A tool row that goes with what it held: the model started it and withdrew it before any was committed. One whose
 *  calls and thoughts the rows still show only changed its row. */
function withdrawn(row: TranscriptRowModel, shown: CarriedFacts<string, true>): boolean {
  if (row._tag !== 'ToolActivity') return false;
  const steps = flattenedToolActivityItems(groupSteps(row));
  if (!steps.every((step) => step.provisional === true || step.streaming === true)) return false;
  return !callIds(row).some((id) => shown.has(id));
}

/** What stands behind the lines among the rows from `from` on that are shut. */
function shutBehind(rows: readonly TranscriptRowModel[], from: number): ReadonlySet<Key> {
  const keys = new Set<Key>();
  for (let at = from; at < rows.length; at += 1) {
    const row = rows[at] as TranscriptRowModel;
    if (row._tag === 'TurnWork' && !row.open) for (const key of keysBehind(row)) keys.add(key);
  }
  return keys;
}

/** The rows of the last turn among those of `before` from `from` on that folded away as it goes on: its words and its
 *  line, and the gap over a turn that left nothing. What the conversation no longer holds (a rewind) is gone, not folded,
 *  but for calls the model withdrew (`shown`). A gap new among `rows` from `from` on stands where that one stood: easing
 *  shut beside it, it would take the rows over both up and back down. */
function foldedAway(
  before: readonly TranscriptRowModel[],
  rows: readonly TranscriptRowModel[],
  from: number,
  shown: CarriedFacts<string, true>,
  keys: ReadonlyMap<Key, number>
): ReadonlySet<Key> {
  if (wholeRows(before) === before || wholeRows(rows) === rows) return NONE_FOLDED;
  let gapped = false;
  let tailKeys: Set<Key> | undefined;
  for (let at = from; at < rows.length && !gapped; at += 1) {
    if (!beginsTurn(rows, at)) continue;
    const key = (rows[at] as TranscriptRowModel).key;
    if ((keys.get(key) ?? from) < from) continue;
    if (!tailKeys) {
      tailKeys = new Set();
      for (let i = from; i < before.length; i += 1) tailKeys.add((before[i] as TranscriptRowModel).key);
    }
    gapped = !tailKeys.has(key);
  }
  const folded = new Set<Key>();
  const whole = wholeRowPlaces(wholeRows(rows));
  for (let at = before.length - 1; at >= from; at -= 1) {
    const row = before[at] as TranscriptRowModel;
    if (row._tag === 'UserMessage' && !row.item.steer) break;
    const held = row._tag === 'TurnWork' ? row.rows : [row];
    if (!held.some((own) => whole.has(own.key) || withdrawn(own, shown))) continue;
    if (row._tag === 'AssistantPart' || row._tag === 'TurnWork' || (!gapped && beginsTurn(before, at)))
      folded.add(row.key);
  }
  return folded;
}

/** What the reader shut a turn's line over (`shut`), what folded away under the followed end (`folded`), a queued or steering prompt the turn takes away, the gap it stood
 *  under, a withdrawn tool row, or the working band's room or the rest of it with no row come for it (`followed`): it
 *  eases shut where it stood instead of leaving in one step. */
function leavesEased(
  previous: readonly TranscriptRowModel[],
  at: number,
  shown: CarriedFacts<string, true>,
  gone: (key: Key) => boolean,
  followed: boolean,
  shut: () => ReadonlySet<Key>,
  folded: ReadonlySet<Key>
): boolean {
  const row = previous[at];
  if (row && 'inside' in row && row.inside) return shut().has(row.key);
  if (row && folded.has(row.key)) return true;
  if (row?._tag === 'UserMessage') return Boolean(row.item.steer);
  if (row?._tag === 'BandRest' || row?._tag === 'Thinking') return !followed;
  if (row && withdrawn(row, shown)) return true;
  const next = previous[at + 1];
  return row?._tag === 'TurnGap' && next?._tag === 'UserMessage' && Boolean(next.item.steer) && gone(next.key);
}

/** First place of a gone `key` in `drawn`: since `!keys.has(key)`, it cannot appear in the prefix shared with `rows`. */
function placeInDrawn(
  drawn: readonly TranscriptRowModel[],
  previous: readonly TranscriptRowModel[],
  kept: number,
  at: number,
  key: Key
): number {
  if (drawn === previous) {
    for (let i = kept; i < at; i += 1) if (previous[i]?.key === key) return i;
    return at;
  }
  const common = carriedFrom(drawn, (prior) => prior === previous)?.kept ?? 0;
  const start = Math.min(kept, common);
  if (drawn.length - start <= 64) {
    for (let i = start; i < drawn.length; i += 1) if (drawn[i]?.key === key) return i;
    return 0;
  }
  return drawnPlaces(drawn).get(key) ?? 0;
}

/** The rows leaving once `previous` gives way to `rows`: those still leaving that have not come back, and each eased
 *  row `rows` no longer has. The rows both lists begin with stay, and are not read. `drawn`: `previous` with those
 *  leaving among them. */
export function nextLeaving(
  previous: readonly TranscriptRowModel[],
  rows: readonly TranscriptRowModel[],
  leaving: Leaving,
  following: boolean,
  drawn = previous
) {
  const keys = rowPlaces(rows);
  const calls = callsShown(rows);
  const goneKey = (key: Key) => !keys.has(key);
  const kept = keptFrom(rows, previous);
  const last = rows.at(-1);
  // A row new at the end takes the band's height over, or the rest of it (transcript-list-arrivals.ts), that of one already
  // leaving too.
  let followed = rows.length > kept;
  if (followed && last) {
    for (let i = kept; i < previous.length; i += 1) {
      if (previous[i]?.key === last.key) {
        followed = false;
        break;
      }
    }
  }
  const next = new Map<unknown, LeavingRow>();
  if (leaving.size > 0) {
    for (const [key, entry] of leaving) {
      if (!keys.has(key as Key) && !(followed && (entry.row._tag === 'BandRest' || entry.row._tag === 'Thinking')))
        next.set(key, entry);
    }
  }
  let shut: ReadonlySet<Key> | undefined;
  const getShut = () => (shut ??= shutBehind(rows, kept));
  let folded: ReadonlySet<Key> | undefined;
  for (let at = kept; at < previous.length; at += 1) {
    const row = previous[at] as TranscriptRowModel;
    if (keys.has(row.key)) continue;
    folded ??= following ? foldedAway(previous, rows, kept, calls, keys) : NONE_FOLDED;
    if (!leavesEased(previous, at, calls, goneKey, followed, getShut, folded)) continue;
    const under: Key[] = [];
    for (let above = placeInDrawn(drawn, previous, kept, at, row.key) - 1; above >= 0; above -= 1) {
      const key = drawn[above]?.key as Key;
      under.push(key);
      if (keys.has(key)) break;
    }
    next.set(row.key, { row, under });
  }
  return next;
}

/** `rows` with each leaving row in the place it stood. */
function withLeaving(rows: readonly TranscriptRowModel[], leaving: Leaving): Drawn {
  if (leaving.size === 0) return { drawn: rows, leavingFrom: rows.length };
  const places = rowPlaces(rows);
  const out = [...rows];
  /** Where the leaving rows were put in, in order: a row at or below such a place stands one lower. */
  const put: { key: Key; at: number }[] = [];
  const placeOf = (key: Key): number | undefined => {
    const own = put.findIndex((entry) => entry.key === key);
    let at = own < 0 ? places.get(key) : put[own]?.at;
    for (let index = own + 1; at !== undefined && index < put.length; index += 1) {
      if (at >= (put[index] as { at: number }).at) at += 1;
    }
    return at;
  };
  const putAt = (at: number, row: TranscriptRowModel) => {
    out.splice(at, 0, row);
    put.push({ key: row.key, at });
  };
  for (const { row, under } of leaving.values()) {
    if (under.length === 0) {
      putAt(0, row);
      continue;
    }
    // One with no row it stood under left drawn is not drawn: the list lets it go (it is in `leaving`, unmounted).
    for (const above of under) {
      const at = placeOf(above);
      if (at === undefined) continue;
      putAt(at + 1, row);
      break;
    }
  }
  const leavingFrom = Math.min(out.length, ...put.map(({ at }) => at));
  noteFoldedAs(out, rows);
  noteCarried(out, rows, leavingFrom);
  return { drawn: out, leavingFrom };
}

/** Notes what `next` left in place of the rows drawn before, for what is read of them to be read on from. */
function noteDrawn(next: Committed, held: Committed): void {
  if (next.sessionKey !== held.sessionKey || (next.leaving.size === 0 && held.leaving.size === 0)) return;
  const alike = Math.min(keptFrom(next.rows, held.rows), next.leavingFrom, held.leavingFrom);
  noteCarried(next.drawn, held.drawn, sharedPrefix(next.drawn, held.drawn, alike));
}

/** The rows to draw: `rows`, with each row that leaves eased (`leavesEased`) kept where it stood until its seat
 *  has eased shut (`leave` then lets it go). `leaving`: their keys, which the rows around them no longer stand against.
 *  Another session's rows keep none. */
export function useLeavingRows(rows: readonly TranscriptRowModel[], sessionKey: string, following: boolean) {
  // What the last commit showed: a render reads what leaves from it, so one that is not committed changes nothing.
  const committed = useRef<Committed>({ rows, sessionKey, leaving: NO_LEAVING, drawn: rows, leavingFrom: rows.length });
  /** The rows let go, as they were leaving: a row that leaves again under the same key is another. */
  const letGo = useRef(new WeakSet<LeavingRow>());
  const followingRef = useRef(following);
  followingRef.current = following;
  const [released, release] = useReducer((count: number) => count + 1, 0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `released` tells that a leaving row was let go
  const drawn = useMemo(() => {
    // Read of every list drawn, so the next is read on from it.
    rowPlaces(rows);
    callsShown(rows);
    const whole = wholeRows(rows);
    if (whole !== rows) wholeRowPlaces(whole);
    const held = committed.current;
    const passed =
      held.sessionKey !== sessionKey
        ? NO_LEAVING
        : held.rows === rows
          ? held.leaving
          : nextLeaving(held.rows, rows, held.leaving, followingRef.current, held.drawn);
    let leaving: Leaving;
    if (passed.size === 0) {
      leaving = NO_LEAVING;
    } else {
      const kept = new Map<unknown, LeavingRow>();
      for (const [key, entry] of passed) if (!letGo.current.has(entry)) kept.set(key, entry);
      leaving = kept.size === 0 ? NO_LEAVING : kept;
    }
    const state: Committed = { rows, sessionKey, leaving, ...withLeaving(rows, leaving) };
    noteDrawn(state, held);
    return { state, leaving: leaving.size === 0 ? NONE : new Set(leaving.keys()) };
  }, [rows, sessionKey, released]);
  const latest = useRef(drawn.state);
  latest.current = drawn.state;
  useLayoutEffect(() => {
    committed.current = drawn.state;
  });
  const leave = useCallback((key: unknown) => {
    let found = false;
    // A seat can go in the very commit that shows the rows its row leaves with.
    for (const { leaving } of [committed.current, latest.current]) {
      const entry = leaving.get(key);
      if (!entry || letGo.current.has(entry)) continue;
      letGo.current.add(entry);
      found = true;
    }
    if (found) release();
  }, []);
  return { rows: drawn.state.drawn, leaving: drawn.leaving, leave };
}
