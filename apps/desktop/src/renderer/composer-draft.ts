import { foldAttachmentTokens } from './composer-attachment-restore';
import type { ParkedPayload, ParkedPayloadStore } from './composer-parked-payloads';
import type { ComposerAttachment } from './composer-support';
import type { PendingPromptItem } from './conversation-prompt-items';
import { withoutIslandGitRequests } from './island-git-request-text';
import { isRemoteContentSurface } from './remote-conversation-privacy';
import { enforceRendererCacheBudget, registerBudgetedCache } from './renderer-cache-budget';
import { forgetReplyQuotes } from './reply-quotes';
import type { DesktopPromptContent, DesktopSubmitOptions } from '../shared/contract';
import { sha256Hex } from '../shared/sha256';
import { transcriptRowNamespace } from './transcript-virtual-cache';
import { holdsKeptInput, holdsUnsentInput } from './unsent-input';
import type { VisualizeFeedback } from './visualize-feedback-store';

let submissionSequence = 0;
let recoverySequence = 0;

type ComposerSubmissionRecovery = {
  id: string;
  scope: string;
  /** The conversation the prompt was typed in: a pane's drafts and the session one of them became share `scope`, and a
   *  draft shown again has a new one. */
  identity?: string;
  text: string;
  attachments: ComposerAttachment[];
  /** The message as it may have landed: a resend of it unchanged keeps its id. */
  submission?: SubmissionRetry;
  /** What the send took from beside the editor, which a refusal puts back there. */
  beside?: { quotes: readonly string[]; feedback: VisualizeFeedback; skill: string };
  /** Sent again for a conversation that came from another window: a composer's own call of before it left is not its
   *  answer. */
  resumed?: true;
};

/** A message that went out under `id` and came back: how it stands in the draft (`text`, and `chips` attachments), and
 *  the key a resend of it unchanged works out. */
export type SubmissionRetry = { id: string; text: string; chips: number; key: string | Promise<string> };

/** What was handed to the core of a submission it has not answered yet. */
type SubmittedMessage = {
  prompt: PendingPromptItem;
  content: DesktopPromptContent;
  options: DesktopSubmitOptions & { id: string };
};

export type SendingSubmission = Omit<ComposerSubmissionRecovery, 'scope' | 'resumed'> & SubmittedMessage;
type StoredComposerSubmissionRecovery = ComposerSubmissionRecovery & {
  sessionId?: string;
  rejected: boolean;
  sequence: number;
  sending?: SubmittedMessage & { result: Promise<unknown> };
  /** A session's message as its "Not sent" bubble shows it, with what sends it again: known from its send on. */
  unsent?: PendingPromptItem;
  /** The bubble shows, and holds the message until it is sent again or taken back. */
  failed?: boolean;
  /** An editor or the transcript has the message: a send that fails after that brings it back no more. */
  released?: boolean;
};

type UnsentRetry = NonNullable<PendingPromptItem['retry']>;
type PromptPart = Exclude<UnsentRetry['content'], string>[number];
/** A picture or file of a stored message: `payload` names its bytes in the parked-payload store, when they are there. */
type StoredPart = PromptPart & { payload?: string };

/** A message in storage whose send had not succeeded: a session's comes back as its "Not sent" bubble; a New task's, and
 *  one that waited to come back (`returned`), in the draft. Storage names the payloads of its pictures and files. */
type StoredSend = {
  id: string;
  text: string;
  at?: number;
  images?: PendingPromptItem['images'];
  retry?: UnsentRetry;
  key?: string;
  attachments?: ComposerAttachment[];
  returned?: boolean;
};

// The messages the drafts in storage name, of those this window holds.
const storedSends = new Set<string>();
// Those it only read there: one that storage names no more was settled by another window.
const readSends = new Set<string>();

// The session each promoted draft scope became: what is parked for the draft from then on is that session's.
const draftOwners = new Map<string, string>();

function composerOwner(scope: string): string {
  return draftOwners.get(scope) ?? scope;
}

/** A composer opens the draft `scope` for typing: a draft that became a session under the same id is not this one. */
export function openDraftScope(scope: string): void {
  draftOwners.delete(scope);
  promotedDraftSessions.delete(scope);
}

/** The conversation a prompt typed under `identity` belongs to; without one, the recovery scope stands for it. */
function recoveryOwner(scope: string, identity = ''): string {
  return identity ? composerOwner(identity) : scope;
}

// By conversation, the messages back in its draft that went out before.
const submissionRetries = new Map<string, SubmissionRetry[]>();

function keepSubmissionRetry(owner: string, retry: SubmissionRetry): void {
  // Until its key is known, and for good when it cannot be worked out, the message matches no send.
  const kept: SubmissionRetry = { ...retry, key: typeof retry.key === 'string' ? retry.key : '' };
  if (typeof retry.key !== 'string') {
    void retry.key.then(
      (key) => {
        kept.key = key;
      },
      () => undefined
    );
  }
  submissionRetries.set(owner, [...(submissionRetries.get(owner) ?? []), kept]);
}

/** The draft of the conversation shown now: a message no longer in it gives up its id, so the same words typed later are a
 *  message of their own. */
export function keepSubmissionIdsIn(
  scope: string,
  identity: string | undefined,
  draft: { text: string; chips: number }
): void {
  const owner = recoveryOwner(scope, identity);
  const retries = submissionRetries.get(owner);
  if (!retries) return;
  const kept = retries.filter((retry) => draft.text.includes(retry.text) && draft.chips >= retry.chips);
  if (kept.length) submissionRetries.set(owner, kept);
  else submissionRetries.delete(owner);
}

/** The message last back in this conversation's draft, for the window the conversation moves to. */
export function heldSubmissionId(scope: string, identity: string | undefined): { key: string; id: string } | null {
  const retry = submissionRetries.get(recoveryOwner(scope, identity))?.at(-1);
  return retry && typeof retry.key === 'string' && retry.key ? { key: retry.key, id: retry.id } : null;
}

/** The draft of the conversation came from another window, `retry` being the message in it that went out before. */
export function adoptSubmissionId(
  scope: string,
  identity: string | undefined,
  retry: { key: string; id: string },
  draft: { text: string; chips: number }
): void {
  keepSubmissionRetry(recoveryOwner(scope, identity), { ...retry, ...draft });
}

/** The id the message of `key` went out under in this conversation before. The send that takes it spends it: failing, it
 *  brings the id back with its prompt. */
export function takeSubmissionId(scope: string, identity: string | undefined, key: string): string | undefined {
  const owner = recoveryOwner(scope, identity);
  const retries = submissionRetries.get(owner);
  const match = retries?.find((retry) => retry.key === key);
  if (!retries || !match) return undefined;
  if (retries.length === 1) submissionRetries.delete(owner);
  else
    submissionRetries.set(
      owner,
      retries.filter((retry) => retry !== match)
    );
  return match.id;
}

const composerSubmissionRecoveries = new Map<string, StoredComposerSubmissionRecovery>();
const settledListeners = new Set<(identity: string, refused: boolean) => void>();

/** Tells of each prompt or command that settles, with the conversation it was typed in: refused, it waits to come back. */
export function subscribeComposerSettled(listener: (identity: string, refused: boolean) => void): () => void {
  settledListeners.add(listener);
  return () => settledListeners.delete(listener);
}

function tellSettled(identity: string, refused: boolean): void {
  for (const listener of settledListeners) listener(identity, refused);
}

// Payloads of chips nobody shows go to disk once written there; null keeps them in memory (the remote surface). The
// composer module installs this window's store.
let parkedPayloads: ParkedPayloadStore | null = null;

export function setParkedPayloadStore(store: ParkedPayloadStore | null): void {
  parkedPayloads = store;
}

// A stored payload is its draft's for as long as the draft exists: reading it back into a chip keeps it, so a
// descriptor anywhere (a parked scope, a history seed, a refused command, a refused submission) can always be read
// again. It goes only at its draft's owner events: sent and acknowledged, discarded, or its session deleted.
// The ids this window stored and has not deleted.
const storedPayloads = new Set<string>();
const payloadReads = new Map<string, Promise<string>>();

/** The owner event of these chips' draft (sent and acknowledged, discarded, its session deleted): their stored
 *  payloads are deleted. */
export function discardParkedPayloads(chips: readonly ComposerAttachment[]): void {
  for (const chip of chips) {
    const id = chip.parked?.id;
    if (id && storedPayloads.delete(id)) void parkedPayloads?.remove(id).catch(() => undefined);
  }
}

/** The owner event "draft replaced": the chips of `previous` that `next` no longer carries are discarded. Every path
 *  that drops a draft's descriptors for others (a scope parking new chips, a resent submission, a history seed left
 *  behind, a draft swapped for another) goes through it. */
export function discardReplacedPayloads(
  previous: readonly ComposerAttachment[],
  next: readonly ComposerAttachment[]
): void {
  const kept = new Set(next.map((chip) => chip.parked?.id).filter(Boolean));
  discardParkedPayloads(previous.filter((chip) => !kept.has(chip.parked?.id)));
}

async function writeParkedPayload(store: ParkedPayloadStore, chip: ComposerAttachment): Promise<ParkedPayload> {
  const preview = await store.preview(chip);
  const id = await store.write(chip.data);
  return { id, length: chip.data.length, preview };
}

function descriptorOf(chip: ComposerAttachment, parked: ParkedPayload): ComposerAttachment {
  // The digest keeps the data it was computed for; the chip works it out again once read back.
  const { contentDigest: _digest, ...rest } = chip;
  return { ...rest, data: '', parked };
}

/** The chip's stored copy, confirmed present in the store now; else (never stored, or lost to a store cleared or
 *  evicted outside this window) a new copy written. */
async function storedCopy(store: ParkedPayloadStore, chip: ComposerAttachment): Promise<ParkedPayload> {
  const known = chip.parked;
  if (known && storedPayloads.has(known.id)) {
    if (await store.has(known.id)) return known;
    storedPayloads.delete(known.id);
  }
  return writeParkedPayload(store, chip);
}

/** Swaps each chip of `chips` that holds its payload for its descriptor once the store has confirmed, in this park, that
 *  the payload is stored, while `chips` is still held (`held`) and the chip unchanged. A failed write or check leaves the
 *  payload where it is. `stored`: the chip once its payload is stored. */
function parkPayloads(
  chips: ComposerAttachment[],
  held: () => boolean,
  swapped: () => void = () => {},
  stored: typeof descriptorOf = descriptorOf
): void {
  const store = parkedPayloads;
  if (!store) return;
  chips.forEach((chip, index) => {
    if (!chip.data) return;
    void storedCopy(store, chip).then(
      (parked) => {
        if (held() && chips[index] === chip) {
          storedPayloads.add(parked.id);
          chips[index] = stored(chip, parked);
          swapped();
        } else if (parked !== chip.parked) {
          // No chip ever named this copy: the chip left before its write landed, and holds its bytes.
          void store.remove(parked.id).catch(() => undefined);
        }
      },
      () => undefined
    );
  });
}

/** The payloads of a message going out are stored while it is held, so it can come back whole on another page. One of
 *  texts alone needs none: storage takes them with it, but on the remote surface, which keeps no attachment. */
function storeSendPayloads(id: string): void {
  const attachments = composerSubmissionRecoveries.get(id)?.attachments ?? [];
  if (!attachments.some((chip) => chip.kind !== 'text')) return;
  parkPayloads(
    attachments,
    () => composerSubmissionRecoveries.get(id)?.attachments === attachments,
    () => {
      if (pageHidden() || storedSends.has(id)) persistComposerDrafts();
    },
    (chip, parked) =>
      composerSubmissionRecoveries.get(id)?.rejected ? descriptorOf(chip, parked) : { ...chip, parked }
  );
}

/** The payload of a parked chip, read back from the store; one read serves every caller while it runs. */
export function readParkedPayload(id: string): Promise<string> {
  let read = payloadReads.get(id);
  if (!read) {
    read = parkedPayloads ? parkedPayloads.read(id) : Promise.reject(new Error('No parked attachment store.'));
    payloadReads.set(id, read);
    void read.then(
      () => payloadReads.delete(id),
      () => payloadReads.delete(id)
    );
  }
  return read;
}

/** Payload characters parked chips keep in memory: those not written to the store (yet). */
export function parkedPayloadChars(): number {
  let total = 0;
  const count = (chips: readonly ComposerAttachment[]) => {
    for (const chip of chips) total += chip.data.length;
  };
  for (const chips of composerAttachmentsByScope.values()) count(chips);
  for (const recovery of composerSubmissionRecoveries.values()) if (recovery.rejected) count(recovery.attachments);
  return total;
}

export function retainComposerSubmissionRecovery(recovery: ComposerSubmissionRecovery, sessionId?: string): void {
  const identity = composerOwner(recovery.identity ?? '');
  if (forgottenComposerScopes.has(identity || (sessionId ?? ''))) {
    discardParkedPayloads(recovery.attachments);
    return;
  }
  readSends.delete(recovery.id);
  const previous = composerSubmissionRecoveries.get(recovery.id);
  composerSubmissionRecoveries.set(recovery.id, {
    ...recovery,
    identity,
    sessionId,
    attachments: [...recovery.attachments],
    rejected: false,
    sequence: ++recoverySequence,
  });
  if (previous) discardReplacedPayloads(previous.attachments, recovery.attachments);
  settleSubmissionKey(recovery.id);
}

/** Storage names a message by its key once that is worked out. */
function settleSubmissionKey(id: string): void {
  const key = composerSubmissionRecoveries.get(id)?.submission?.key;
  if (!key || typeof key === 'string') return;
  void key.then(
    (known) => {
      const recovery = composerSubmissionRecoveries.get(id);
      if (recovery?.submission?.key === key) recovery.submission = { ...recovery.submission, key: known };
    },
    () => undefined
  );
}

export function trackSendingPrompt(message: SubmittedMessage, result: Promise<unknown>): void {
  const recovery = composerSubmissionRecoveries.get(message.options.id);
  if (recovery?.sessionId) recovery.sending = { ...message, result };
}

/** The sends a pane shows until the core answers them; one behind a running turn stands in the core's queue. */
export function sendingPromptsFor(sessionId: string) {
  return [...composerSubmissionRecoveries.values()].flatMap((entry) =>
    entry.sessionId === sessionId && entry.sending && !entry.sending.prompt.queuedBehindTurn ? [entry.sending] : []
  );
}

/** A session's message goes out, `unsent` its bubble should it not arrive. True when it goes out again from that bubble:
 *  the sender then settles it, no composer does. */
export function noteUnsentPrompt(unsent: PendingPromptItem): boolean {
  const id = String(unsent.id);
  const recovery = composerSubmissionRecoveries.get(id);
  if (!recovery) return false;
  const again = recovery.failed === true;
  readSends.delete(id);
  recovery.unsent = unsent;
  recovery.failed = false;
  storeSendPayloads(id);
  return again;
}

/** The message could not be sent into `sessionId`: its bubble holds it. */
export function keepUnsentPrompt(sessionId: string, unsent: PendingPromptItem): void {
  const id = String(unsent.id);
  const known = composerSubmissionRecoveries.get(id);
  if (known?.released) {
    endSubmission(id);
    return;
  }
  if (!known && forgottenComposerScopes.has(sessionId)) return;
  const recovery = known ?? {
    id,
    scope: sessionId,
    identity: sessionId,
    text: unsent.text,
    attachments: [],
    rejected: false,
    sequence: ++recoverySequence,
  };
  readSends.delete(id);
  composerSubmissionRecoveries.set(id, {
    ...recovery,
    sessionId: recovery.sessionId || sessionId,
    unsent,
    failed: true,
  });
  if (pageHidden()) persistComposerDrafts();
  tellSettled(recovery.identity ?? '', false);
}

/** The "Not sent" bubbles of a session, oldest first. */
export function unsentPromptsFor(sessionId: string): PendingPromptItem[] {
  loadPersistedDrafts();
  return [...composerSubmissionRecoveries.values()].flatMap((entry) =>
    entry.failed && entry.sessionId === sessionId && entry.unsent ? [entry.unsent] : []
  );
}

/** What sends a "Not sent" message again, its pictures and files read back when another page stored them. `whole`: all of
 *  its attachments are there; the tokens of texts that are not are out of its words. */
export async function unsentRetry(item: PendingPromptItem): Promise<(UnsentRetry & { whole: boolean }) | undefined> {
  const { retry } = item;
  if (!retry) return undefined;
  const lost = Object.values(retry.options?.pastedTexts ?? {}).filter(({ text }) => typeof text !== 'string');
  const ids = lost.map(({ id }) => id).join('|');
  const token = new RegExp(` ?\\[(?:Pasted text|File) #(?:${ids})(?:[ :][^\\]\\r\\n]*)?\\]`, 'g');
  const words = (text: string) => (lost.length ? text.replace(token, '').trim() : text);
  let whole = !lost.length;
  if (typeof retry.content === 'string') return { ...retry, content: words(retry.content), whole };
  const content = await Promise.all(
    retry.content.map(async (part: StoredPart): Promise<PromptPart> => {
      if (part.type === 'text') return { ...part, text: words(part.text) };
      if (part.data) return part;
      const { payload = '', ...rest } = part;
      const data = await readParkedPayload(payload).catch(() => '');
      if (!data) whole = false;
      const recovery = composerSubmissionRecoveries.get(String(item.id));
      if (recovery && data) {
        recovery.attachments = recovery.attachments.map((chip) =>
          chip.parked?.id === payload ? { ...chip, data } : chip
        );
      }
      return { ...rest, data };
    })
  );
  return { ...retry, content, whole };
}

/** An editor took the message back, or the transcript shows it: its bubble is gone. */
export function releaseUnsentPrompt(id: string): void {
  const recovery = composerSubmissionRecoveries.get(id);
  if (recovery?.failed) endSubmission(id);
  else if (recovery) recovery.released = true;
}

const pageHidden = (): boolean => typeof document !== 'undefined' && document.visibilityState === 'hidden';

/** Takes the sends of `sessionId` the core has not answered: the window the conversation moves to sends each again under its
 *  id, which the core runs once, and hears the answer. A message its bubble holds goes out again only from there. */
export function takeSendingSubmissions(sessionId: string): SendingSubmission[] {
  return [...composerSubmissionRecoveries.values()].flatMap(({ id, text, attachments, beside, sending, ...entry }) => {
    if (entry.sessionId !== sessionId || !sending || entry.failed || entry.released) return [];
    composerSubmissionRecoveries.delete(id);
    storedSends.delete(id);
    const { prompt, content, options } = sending;
    return [{ id, text, attachments, beside, prompt, content, options }];
  });
}

/** Whether a composer waits for the answer to this submission and takes it back when it is refused. */
export const submissionHasComposer = (id: string): boolean => composerSubmissionRecoveries.has(id);
/** A refused submission waits for its conversation to be shown again: its payloads go to the store meanwhile. */
export function rejectComposerSubmissionRecovery(id: string, returned?: SubmissionRetry | true): boolean {
  const recovery = composerSubmissionRecoveries.get(id);
  const resumed = returned === true;
  if (!recovery || recovery.rejected || Boolean(recovery.resumed) !== resumed) return false;
  if (recovery.released) {
    endSubmission(id);
    return false;
  }
  readSends.delete(id);
  delete recovery.sending;
  recovery.rejected = true;
  if (returned && returned !== true) recovery.submission = returned;
  settleSubmissionKey(id);
  // The page has gone to the background already, and may end there with no further event; or storage has the message as
  // one still being sent.
  if (pageHidden() || storedSends.has(id)) persistComposerDrafts();
  parkPayloads(recovery.attachments, () => composerSubmissionRecoveries.get(id) === recovery);
  tellSettled(recovery.identity ?? '', true);
  return true;
}

/** The submission was acknowledged (or a Stop took it, whose hand-back carries the content): its attachments' stored
 *  copies go. A message its "Not sent" bubble took over stays that bubble's. */
export function resolveComposerSubmissionRecovery(id: string): void {
  if (!composerSubmissionRecoveries.get(id)?.failed) endSubmission(id);
}

function endSubmission(id: string): void {
  const recovery = composerSubmissionRecoveries.get(id);
  composerSubmissionRecoveries.delete(id);
  if (!recovery) return;
  // Storage is rewritten now: a restart may come before any hide.
  if (storedSends.has(id)) persistComposerDrafts();
  discardParkedPayloads(recovery.attachments);
  tellSettled(recovery.identity ?? '', false);
}

/** Whether the prompt of `recovery` belongs to the composer showing `identity` under `scope`. */
function recoveryBelongsTo(recovery: ComposerSubmissionRecovery, scope: string, identity: string): boolean {
  if (recovery.identity && identity) return recovery.identity === composerOwner(identity);
  return recovery.scope === scope;
}

export function takeRejectedComposerSubmissionRecoveries(scope: string, identity = ''): ComposerSubmissionRecovery[] {
  const recoveries = takeRecoveries(
    (recovery) =>
      recoveryBelongsTo(recovery, scope, identity) &&
      !lentComposerScopes.has(recovery.identity || (recovery.sessionId ?? ''))
  );
  for (const recovery of recoveries) {
    // Storage goes on naming it with its conversation until that draft is stored, sent or cleared.
    if (storedSends.has(recovery.id) && recovery.identity) storedReturns.add(recovery.identity);
    if (recovery.submission) keepSubmissionRetry(recoveryOwner(scope, identity), recovery.submission);
  }
  return recoveries.map(withoutSendState);
}

/** The refused submissions of `sessionId` nobody has taken back yet, for the window the conversation moves to. */
export function takeRejectedSessionRecoveries(sessionId: string): ComposerSubmissionRecovery[] {
  const recoveries = takeRecoveries((recovery) => recovery.sessionId === sessionId || recovery.identity === sessionId);
  // What storage says of them is that window's from here on.
  for (const { id } of recoveries) storedSends.delete(id);
  return recoveries.map(withoutSendState);
}

const withoutSendState = ({
  id,
  scope,
  text,
  attachments,
}: ComposerSubmissionRecovery): ComposerSubmissionRecovery => ({
  id,
  scope,
  text,
  attachments: [...attachments],
});

function takeRecoveries(
  taken: (recovery: StoredComposerSubmissionRecovery) => boolean
): StoredComposerSubmissionRecovery[] {
  const recoveries = [...composerSubmissionRecoveries.values()]
    .filter((recovery) => recovery.rejected && taken(recovery))
    .sort((left, right) => left.sequence - right.sequence);
  for (const { id } of recoveries) composerSubmissionRecoveries.delete(id);
  return recoveries;
}

/** A composer identity that belongs to a freshly opened New Task pane.
 *  Pressing New task mints a distinct draft identity, and a fresh draft
 *  ALWAYS opens clean, never carrying the previous pane's text and
 *  attachments. */
export function composerScopeOpensFreshDraft(nextScope: string): boolean {
  return nextScope.startsWith('draft:');
}

/** In-flight text per composer identity. Switching tabs swaps the identity
 *  scope on ONE mounted composer, so the text typed in a tab is parked here
 *  and handed back when that tab is shown again. Empty text drops the entry. */
const composerDraftsByScope = new Map<string, string>();

const PERSISTED_DRAFTS_KEY = 'mixdog.composer-drafts';
const PERSISTED_DRAFTS_LIMIT = 50;
let persistedDraftsLoaded = false;
/** The key is every window's. One writes the drafts parked in it and takes away those it dropped; the ones it only read
 *  stay as the window that holds them left them. */
const parkedDraftScopes = new Set<string>();
const droppedDraftScopes = new Set<string>();
/** Conversations that stand in another window, each with the reading of its chips' payloads for that window: their unsent
 *  content is that window's, and nothing of it is kept, stored or sent here until it comes back. */
const lentComposerScopes = new Map<string, Promise<unknown>>();

type StoredDraft = { scope: string; text: string; sends: StoredSend[] };

/** What storage holds, by conversation: its text and its messages not sent. Nothing when storage cannot be read. */
function storedDrafts(): StoredDraft[] {
  try {
    const stored: unknown = JSON.parse(globalThis.localStorage?.getItem(PERSISTED_DRAFTS_KEY) ?? '[]');
    if (!Array.isArray(stored)) return [];
    return stored.flatMap((entry) => {
      if (!Array.isArray(entry) || typeof entry[0] !== 'string' || typeof entry[1] !== 'string') return [];
      const sends: StoredSend[] = Array.isArray(entry[2]) ? entry[2] : [];
      const named = sends.filter((send) => typeof send?.id === 'string' && typeof send.text === 'string');
      return [{ scope: entry[0], text: entry[1], sends: named }];
    });
  } catch {
    return [];
  }
}

function loadPersistedDrafts(): void {
  if (persistedDraftsLoaded) return;
  persistedDraftsLoaded = true;
  for (const { scope, text, sends } of storedDrafts()) {
    if (text && !composerDraftsByScope.has(scope)) composerDraftsByScope.set(scope, text);
    for (const send of sends) loadStoredSend(scope, send);
  }
}

/** The payloads the messages in storage name: they outlive the page that stored them. */
export function storedPayloadIds(): Set<string> {
  const chips = storedDrafts().flatMap(({ sends }) => sends.flatMap(({ attachments = [] }) => attachments));
  return new Set(chips.flatMap((chip) => chip.parked?.id ?? []));
}

/** The chip as storage holds it. One whose payload is not stored keeps its name alone; a text its text, on the desktop. */
function storedChip(chip: ComposerAttachment): ComposerAttachment {
  const { contentDigest: _digest, pendingOriginal: _original, pendingPageCount: _pages, parked, ...rest } = chip;
  if (parked && storedPayloads.has(parked.id)) {
    const { meta } = parked.preview;
    return { ...rest, data: '', parked: { ...parked, preview: { meta, chars: meta.length } } };
  }
  return chip.kind === 'text' && !isRemoteContentSurface() ? rest : { ...rest, data: '' };
}

/** A stored chip of the message `id`: its payload is this page's now. One that has none reads as a payload lost. */
function loadStoredChip(id: string, chip: ComposerAttachment): ComposerAttachment {
  if (chip.parked) storedPayloads.add(chip.parked.id);
  if (chip.parked || chip.data) return chip;
  return { ...chip, parked: { id: `unstored/${id}/${chip.id}`, length: 0, preview: { meta: '', chars: 0 } } };
}

/** A message this page's predecessor was sending when it went: it may have arrived, so it keeps its id. */
function loadStoredSend(scope: string, send: StoredSend): void {
  const { id, text, at = 0, images, retry, key, returned } = send;
  if (composerSubmissionRecoveries.has(id)) return;
  const attachments = (send.attachments ?? []).map((chip) => loadStoredChip(id, chip));
  const recovery = { id, scope, identity: scope, text, attachments, sequence: ++recoverySequence };
  storedSends.add(id);
  readSends.add(id);
  if (returned || composerScopeOpensFreshDraft(scope)) {
    composerSubmissionRecoveries.set(id, {
      ...recovery,
      rejected: true,
      ...(key ? { submission: { id, text: storedWords(recovery), chips: attachments.length, key } } : {}),
    });
    return;
  }
  composerSubmissionRecoveries.set(id, {
    ...recovery,
    rejected: false,
    sessionId: scope,
    failed: true,
    unsent: {
      id,
      kind: 'user',
      text,
      typed: true,
      pending: true,
      accepted: false,
      submittedAt: at,
      at,
      queuedBehindTurn: true,
      steer: 'failed',
      ...(images ? { images } : {}),
      ...(retry ? { retry } : {}),
    },
  });
}

// Conversations whose stored text holds a prompt that waited for them.
const storedReturns = new Set<string>();

/** The words of a prompt without its attachments' tokens, as its draft shows them. */
function storedWords({ text, attachments }: ComposerSubmissionRecovery): string {
  return attachments.length ? foldAttachmentTokens(text, attachments).text : text;
}

/** What a prompt is known by when it is sent again unchanged; '' until that is worked out. */
function sendKey({ submission }: ComposerSubmissionRecovery): string {
  return typeof submission?.key === 'string' ? submission.key : '';
}

/** Whether storage holds the prompt as a message that comes back to its draft: one with attachments, and a New task's. A
 *  text waiting for its session is stored with that session's text. */
function storedForDraft(recovery: StoredComposerSubmissionRecovery): boolean {
  const { identity = '', submission, rejected, attachments } = recovery;
  const newTask = composerScopeOpensFreshDraft(identity);
  if (!rejected) return newTask && Boolean(submission);
  return Boolean(identity) && (attachments.length > 0 || (newTask && Boolean(sendKey(recovery))));
}

/** The pasted texts and text files of a message as storage holds them: the remote surface keeps none of their content. */
function storedOptions(options: UnsentRetry['options']): UnsentRetry['options'] {
  if (!options?.pastedTexts || !isRemoteContentSurface()) return options;
  const named = Object.entries(options.pastedTexts).map(([key, { text: _text, ...rest }]) => [key, rest]);
  return { ...options, pastedTexts: Object.fromEntries(named) };
}

/** The pictures and files of `retry` by the payloads the message's chips have stored. */
function storedRetry(retry: UnsentRetry, attachments: readonly ComposerAttachment[]): UnsentRetry {
  const options = storedOptions(retry.options);
  if (typeof retry.content === 'string') return { ...retry, options };
  const content = retry.content.map((part: StoredPart): StoredPart => {
    if (part.type === 'text' || !part.data) return part;
    const chip = attachments.find(({ data, parked }) => data === part.data && parked && storedPayloads.has(parked.id));
    return { ...part, data: '', ...(chip?.parked ? { payload: chip.parked.id } : {}) };
  });
  return { content, options };
}

/** Whether storage holds all of a "Not sent" message without the parked-payload store. */
function storedWhole({ content, options }: UnsentRetry): boolean {
  return typeof content === 'string' && !(isRemoteContentSurface() && Object.keys(options?.pastedTexts ?? {}).length);
}

/** The messages being sent and those that could not be, by the conversation they come back to. */
function sendsToStore(): Map<string, StoredSend[]> {
  const sends = new Map<string, StoredSend[]>();
  const stored = new Set(storedDrafts().flatMap((entry) => entry.sends.map(({ id }) => id)));
  for (const recovery of composerSubmissionRecoveries.values()) {
    const { id, identity = '', sessionId, text, unsent, attachments, rejected, released } = recovery;
    if (released || (readSends.has(id) && !stored.has(id))) continue;
    let scope = '';
    let send: StoredSend | undefined;
    if (storedForDraft(recovery)) {
      const key = sendKey(recovery);
      scope = identity;
      send = { id, text, attachments: attachments.map(storedChip), ...(key ? { key } : {}), returned: true };
    } else if (unsent?.retry && sessionId && !rejected) {
      scope = sessionId;
      // Pasted texts ride in the options; pictures and files are parts of the content.
      const { submittedAt: at, images } = unsent;
      const chips = attachments.filter((chip) => chip.kind !== 'text').map(storedChip);
      const retry = storedRetry(unsent.retry, attachments);
      send = { id, at, text: unsent.text, ...(images ? { images } : {}), retry, attachments: chips };
    }
    if (send && (send.text.trim() || send.images?.length || send.attachments?.length)) {
      sends.set(scope, [...(sends.get(scope) ?? []), send]);
    }
  }
  return sends;
}

function storeDrafts(drafts: readonly StoredDraft[]): void {
  const entries = drafts
    .slice(-PERSISTED_DRAFTS_LIMIT)
    .map(({ scope, text, sends }) => (sends.length ? [scope, text, sends] : [scope, text]));
  globalThis.localStorage.setItem(PERSISTED_DRAFTS_KEY, JSON.stringify(entries));
}

/** The text of a conversation whose window was closed: it stays lent until the conversation is opened again, and an app that
 *  ends before that has it in storage alone. */
export function storeLentDraft(scope: string, text: string): void {
  if (forgottenComposerScopes.has(scope)) return;
  const stored = storedDrafts();
  const sends = stored.find((entry) => entry.scope === scope)?.sends ?? [];
  const own = text.trim() || sends.length ? [{ scope, text: text.trim() ? text : '', sends }] : [];
  try {
    storeDrafts([...stored.filter((entry) => entry.scope !== scope), ...own]);
  } catch {
    /* storage full or blocked: it waits for as long as this window does */
  }
}

/** Writes this window's say into storage, newest last, bounded: its parked and dropped drafts, the texts of the prompts
 *  waiting to come back in front of theirs, and `sends`. What another window stored stays as it left it. The drafts that
 *  could not be stored are counted. */
function writePersistedDrafts(sends: ReadonlyMap<string, StoredSend[]>): number {
  const named = new Set([...sends.values()].flatMap((messages) => messages.map(({ id }) => id)));
  const returns = new Map<string, string[]>();
  for (const recovery of composerSubmissionRecoveries.values()) {
    const { rejected, identity } = recovery;
    if (!rejected || !identity || named.has(recovery.id)) continue;
    const shown = storedWords(recovery);
    if (shown.trim()) returns.set(identity, [...(returns.get(identity) ?? []), shown]);
  }
  const stored = new Map(storedDrafts().map((entry) => [entry.scope, entry]));
  const ownSend = ({ id }: StoredSend) => storedSends.has(id) || composerSubmissionRecoveries.has(id);
  const ownText = new Set([...parkedDraftScopes, ...droppedDraftScopes, ...storedReturns, ...returns.keys()]);
  const written = new Set([...composerDraftsByScope.keys()].filter((scope) => ownText.has(scope)));
  for (const scope of ownText) written.add(scope);
  for (const { scope, sends: held } of stored.values()) if (held.some(ownSend)) written.add(scope);
  for (const scope of [...returns.keys(), ...sends.keys()]) {
    written.delete(scope);
    written.add(scope);
  }
  const drafts = [...written].flatMap((scope): StoredDraft[] => {
    const other = stored.get(scope);
    const typed = ownText.has(scope) ? composerDraftsByScope.get(scope) : other?.text;
    const text = [...(returns.get(scope) ?? []), typed].filter(Boolean).join('\n');
    const messages = [...(other?.sends.filter((send) => !ownSend(send)) ?? []), ...(sends.get(scope) ?? [])];
    return text || messages.length ? [{ scope, text, sends: messages }] : [];
  });
  try {
    storeDrafts([...[...stored.values()].filter(({ scope }) => !written.has(scope)), ...drafts]);
    droppedDraftScopes.clear();
    storedReturns.clear();
    for (const scope of returns.keys()) storedReturns.add(scope);
    storedSends.clear();
    for (const id of named) storedSends.add(id);
    return 0;
  } catch {
    /* storage full or blocked: the in-memory stash still serves tab switches */
    return drafts.length;
  }
}

/** Writes this window's parked drafts to storage, with its messages not sent yet. False when some text could not be stored. */
export function persistComposerDrafts(): boolean {
  loadPersistedDrafts();
  const sends = sendsToStore();
  const lost = writePersistedDrafts(sends);
  // A long paste on its way must not take the drafts with it.
  if (lost && sends.size) writePersistedDrafts(new Map());
  return lost === 0;
}

/** The conversation leaves for another window with its unsent content; `read` settles once its chips' payloads are read. */
export function lendComposerScope(scope: string, read: Promise<unknown> = Promise.resolve()): void {
  loadPersistedDrafts();
  lentComposerScopes.set(scope, read);
  composerDraftsByScope.delete(scope);
  parkedDraftScopes.delete(scope);
  droppedDraftScopes.delete(scope);
  storedReturns.delete(scope);
  discardParkedPayloads(dropParkedAttachments(scope) ?? []);
  dropParkedTags(scope);
}

/** `superseded`: the draft came back, and what a window stored of it before no longer stands. */
export function reclaimComposerScope(scope: string, superseded: boolean): void {
  loadPersistedDrafts();
  lentComposerScopes.delete(scope);
  if (!superseded) return;
  composerDraftsByScope.delete(scope);
  noteDraftDropped(scope);
}

export function composerScopeLent(scope: string): boolean {
  return lentComposerScopes.has(scope);
}

/** Scopes whose text changed in this window: what storage says of them later is older. */
const touchedDraftScopes = new Set<string>();
const lateDraftListeners = new Set<(scope: string, text: string) => void>();

/** Hears a draft that reached storage after this window had read it. */
export function subscribeLateDrafts(listener: (scope: string, text: string) => void): () => void {
  lateDraftListeners.add(listener);
  return () => lateDraftListeners.delete(listener);
}

export function noteDraftTyped(scope: string): void {
  touchedDraftScopes.add(composerOwner(scope));
}

function adoptLateDrafts(event: StorageEvent): void {
  if (event.key !== PERSISTED_DRAFTS_KEY || !persistedDraftsLoaded) return;
  for (const { scope, text } of storedDrafts()) {
    if (!text || composerDraftsByScope.has(scope) || touchedDraftScopes.has(scope)) continue;
    if (lentComposerScopes.has(scope) || forgottenComposerScopes.has(scope)) continue;
    composerDraftsByScope.set(scope, text);
    for (const listener of lateDraftListeners) listener(scope, text);
  }
}

if (typeof window !== 'undefined') {
  // A mounted composer stores its text as the page goes; text parked by one since closed goes with none mounted.
  window.addEventListener('pagehide', persistComposerDrafts);
  // A page that replaces another can start before the one that goes has stored its drafts. Once this page has been left
  // itself, what comes is another open page's.
  window.addEventListener('storage', adoptLateDrafts);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') window.removeEventListener('storage', adoptLateDrafts);
  });
}

const forgottenComposerScopes = new Set<string>();
const FORGOTTEN_SCOPES_LIMIT = 500;

export function stashComposerDraft(identityScope: string, text: string): void {
  const scope = composerOwner(identityScope);
  loadPersistedDrafts();
  if (lentComposerScopes.has(scope)) return;
  const held = composerDraftsByScope.delete(scope);
  if (!forgottenComposerScopes.has(scope) && text.trim()) {
    composerDraftsByScope.set(scope, text);
    parkedDraftScopes.add(scope);
    droppedDraftScopes.delete(scope);
  } else if (held) noteDraftDropped(scope);
}

function noteDraftDropped(scope: string): void {
  parkedDraftScopes.delete(scope);
  droppedDraftScopes.add(scope);
  touchedDraftScopes.add(scope);
}

/** A composer opens with it. One lent to a window that ended without giving it back is read from storage again, where
 *  that window left it. */
export function stashedComposerDraft(scope: string): string {
  loadPersistedDrafts();
  const owner = composerOwner(scope);
  if (lentComposerScopes.delete(owner)) {
    const stored = storedDrafts().find((entry) => entry.scope === owner);
    if (stored?.text) composerDraftsByScope.set(owner, stored.text);
    for (const send of stored?.sends ?? []) loadStoredSend(owner, send);
  }
  return composerDraftsByScope.get(owner) ?? '';
}

/** Text that was sent or cleared, or that the composer took along when its draft
 *  became a session, stays parked nowhere. Storage is rewritten now: a restart may come before any hide. */
export function dropComposerDraft(identityScope: string): void {
  const scope = composerOwner(identityScope);
  loadPersistedDrafts();
  const storedReturn = storedReturns.delete(scope);
  if (!composerDraftsByScope.delete(scope) && !storedReturn) return;
  noteDraftDropped(scope);
  persistComposerDrafts();
}

const composerAttachmentsByScope = new Map<string, ComposerAttachment[]>();
const composerAttachmentCharsByScope = new Map<string, number>();
let parkedAttachmentChars = 0;

function measureComposerAttachments(scope: string, attachments: readonly ComposerAttachment[]): number {
  let total = scope.length;
  for (const attachment of attachments) {
    const parked = attachment.parked;
    total +=
      attachment.data.length +
      attachment.name.length +
      attachment.mimeType.length +
      (attachment.token?.length ?? 0) +
      (attachment.metadataText?.length ?? 0) +
      (attachment.sourcePath?.length ?? 0) +
      (attachment.originalRef?.length ?? 0) +
      (attachment.originalMimeType?.length ?? 0) +
      (parked ? parked.id.length + parked.preview.chars : 0);
  }
  return total;
}

function measureParkedAttachments(scope: string, attachments: readonly ComposerAttachment[]): void {
  const chars = measureComposerAttachments(scope, attachments);
  parkedAttachmentChars += chars - (composerAttachmentCharsByScope.get(scope) ?? 0);
  composerAttachmentCharsByScope.set(scope, chars);
}

function dropParkedAttachments(scope: string): ComposerAttachment[] | undefined {
  const parked = composerAttachmentsByScope.get(scope);
  const chars = composerAttachmentCharsByScope.get(scope) ?? 0;
  composerAttachmentCharsByScope.delete(scope);
  parkedAttachmentChars -= chars;
  composerAttachmentsByScope.delete(scope);
  return parked;
}

// Never trimmed: an unsent chip is the user's input. Its payload leaves memory by being written to the store.
registerBudgetedCache({
  name: 'composer-parked-attachments',
  chars: () => parkedAttachmentChars,
  pinned: () => parkedAttachmentChars,
  trim: () => {},
});

export function stashComposerAttachments(identityScope: string, attachments: readonly ComposerAttachment[]): void {
  const scope = composerOwner(identityScope);
  const lending = lentComposerScopes.get(scope);
  if (lending) {
    void lending.then(() => discardParkedPayloads(attachments));
    return;
  }
  const previous = dropParkedAttachments(scope) ?? [];
  if (forgottenComposerScopes.has(scope)) {
    discardParkedPayloads(attachments);
  } else if (attachments.length) {
    const copy = [...attachments];
    composerAttachmentsByScope.set(scope, copy);
    parkPayloads(
      copy,
      () => composerAttachmentsByScope.get(scope) === copy,
      () => measureParkedAttachments(scope, copy)
    );
    measureParkedAttachments(scope, copy);
    enforceRendererCacheBudget();
  }
  // Chips the scope parked before that it no longer parks are gone from the draft.
  discardReplacedPayloads(previous, forgottenComposerScopes.has(scope) ? [] : attachments);
}

/** Hands the parked chips back once; the live composer owns them again. A chip whose payload is in the store comes back
 *  as its descriptor (`parked`, empty `data`), and the composer reads the payload back. */
export function takeStashedComposerAttachments(scope: string): ComposerAttachment[] {
  return [...(dropParkedAttachments(composerOwner(scope)) ?? [])];
}

/** Room members tagged with `@` per composer identity, parked the same way
 *  so returning to an agent room keeps who answers the unsent message. */
const composerTagsByScope = new Map<string, string[]>();
const composerTagCharsByScope = new Map<string, number>();
let parkedTagChars = 0;

function measureComposerTags(scope: string, memberIds: readonly string[]): number {
  let total = scope.length;
  for (const id of memberIds) total += id.length;
  return total;
}

function dropParkedTags(scope: string): void {
  const chars = composerTagCharsByScope.get(scope) ?? 0;
  composerTagCharsByScope.delete(scope);
  parkedTagChars -= chars;
  composerTagsByScope.delete(scope);
}

registerBudgetedCache({
  name: 'composer-parked-tags',
  chars: () => parkedTagChars,
  pinned: () => parkedTagChars,
  trim: () => {},
});

export function stashComposerTags(identityScope: string, memberIds: readonly string[]): void {
  const scope = composerOwner(identityScope);
  dropParkedTags(scope);
  if (!memberIds.length || forgottenComposerScopes.has(scope) || lentComposerScopes.has(scope)) return;
  const copy = [...memberIds];
  const chars = measureComposerTags(scope, copy);
  composerTagsByScope.set(scope, copy);
  composerTagCharsByScope.set(scope, chars);
  parkedTagChars += chars;
  enforceRendererCacheBudget();
}

/** The prompt hand-backs each session's composer applied, by session id, one id per source because their lifetimes differ:
 *  `offer` is the session state's offer last seen as applied (the state's one current offer, all it can replay on a revisit
 *  or reconnect; the next offer replaces it), `reply` the id last applied from a Stop reply (the next reply replaces it).
 *  An id equal to either was applied. The session's deletion drops both (forgetComposerScope). */
export const appliedPromptRestores = new Map<string, { offer?: string; reply?: string }>();
const appliedPromptRestoreSubmissionIds = new WeakMap<
  typeof appliedPromptRestores,
  Map<string, { offer?: string[]; reply?: string[] }>
>();

/** Records which local submission ids backed an applied restore so its dedup entry leaves once none of those ids remain in `ownSubmissionIds`. */
export function noteAppliedPromptRestoreIds(
  sessionId: string,
  slot: 'offer' | 'reply',
  ids: readonly string[],
  applied: typeof appliedPromptRestores = appliedPromptRestores
): void {
  if (!ids.length) return;
  let bySession = appliedPromptRestoreSubmissionIds.get(applied);
  if (!bySession) {
    bySession = new Map();
    appliedPromptRestoreSubmissionIds.set(applied, bySession);
  }
  const current = bySession.get(sessionId) ?? {};
  bySession.set(sessionId, { ...current, [slot]: [...ids] });
}

function pruneAppliedPromptRestores(): void {
  const bySession = appliedPromptRestoreSubmissionIds.get(appliedPromptRestores);
  if (!bySession?.size) return;
  for (const [sessionId, tracked] of [...bySession]) {
    const entry = appliedPromptRestores.get(sessionId);
    if (!entry) {
      bySession.delete(sessionId);
      continue;
    }
    const nextEntry = { ...entry };
    const nextTracked = { ...tracked };
    let changed = false;
    for (const slot of ['offer', 'reply'] as const) {
      if (!tracked[slot] || tracked[slot].some(wasSubmittedHere)) continue;
      delete nextEntry[slot];
      delete nextTracked[slot];
      changed = true;
    }
    if (!changed) continue;
    if (!nextEntry.offer && !nextEntry.reply) {
      appliedPromptRestores.delete(sessionId);
      bySession.delete(sessionId);
    } else {
      appliedPromptRestores.set(sessionId, nextEntry);
      if (!nextTracked.offer && !nextTracked.reply) bySession.delete(sessionId);
      else bySession.set(sessionId, nextTracked);
    }
  }
}

/** A conversation whose deletion the host CONFIRMED never comes back: drop
 *  everything parked for it. Call it only from the delete action — a session
 *  merely missing from a catalog push may reappear with its parked content. */
export function forgetComposerScope(scope: string): void {
  if (!scope) return;
  loadPersistedDrafts();
  const lent = lentComposerScopes.delete(scope);
  if (composerDraftsByScope.delete(scope) || lent) noteDraftDropped(scope);
  forgetReplyQuotes(scope);
  discardParkedPayloads(dropParkedAttachments(scope) ?? []);
  // A send can outlive both its session and the cached draft-to-transcript namespace.
  const recoveryScopes = new Set([scope, transcriptRowNamespace(scope)]);
  for (const [id, recovery] of composerSubmissionRecoveries) {
    const own = recovery.identity
      ? recovery.identity === scope
      : recovery.sessionId === scope || recoveryScopes.has(recovery.scope);
    if (own) endSubmission(id);
  }
  dropParkedTags(scope);
  appliedPromptRestores.delete(scope);
  submissionRetries.delete(scope);
  appliedPromptRestoreSubmissionIds.get(appliedPromptRestores)?.delete(scope);
  forgottenComposerScopes.add(scope);
  if (forgottenComposerScopes.size > FORGOTTEN_SCOPES_LIMIT) {
    forgottenComposerScopes.delete(forgottenComposerScopes.values().next().value as string);
  }
}

export function takeStashedComposerTags(identityScope: string): string[] {
  const scope = composerOwner(identityScope);
  const parked = composerTagsByScope.get(scope) ?? [];
  dropParkedTags(scope);
  return parked;
}

/** Mounted composers that hold text or attachments, by identity. With the
 *  stashes above it answers whether a New Task tab is still untouched. */
const composerScopesWithContent = new Set<string>();

export function noteComposerContent(scope: string, hasContent: boolean): void {
  if (hasContent) composerScopesWithContent.add(scope);
  else composerScopesWithContent.delete(scope);
}

export function composerScopeHasContent(scope: string): boolean {
  const owner = composerOwner(scope);
  // A New task still being sent has no session yet: its tab is the only way back to a prompt that fails.
  const sendingCounts = composerScopeOpensFreshDraft(scope);
  return (
    composerScopesWithContent.has(scope) ||
    (!lentComposerScopes.has(owner) && Boolean(stashedComposerDraft(scope).trim())) ||
    composerAttachmentsByScope.has(owner) ||
    [...composerSubmissionRecoveries.values()].some(
      (recovery) => recovery.identity === owner && (recovery.rejected || sendingCounts)
    )
  );
}

// The rest of a draft is in memory alone on the remote surface. The text of a prompt waiting to come back is stored as a
// parked draft's is, and a "Not sent" message with what sends it again.
holdsUnsentInput(
  () =>
    composerAttachmentsByScope.size > 0 ||
    composerTagsByScope.size > 0 ||
    [...composerSubmissionRecoveries.values()].some((recovery) =>
      recovery.failed
        ? !recovery.unsent?.retry || !storedWhole(recovery.unsent.retry)
        : !recovery.rejected || !recovery.identity || recovery.attachments.length > 0
    )
);
// Text is stored as the page goes, unless storage refuses it. A mounted composer's own is asked of that composer, as are
// the attachments that share its entry.
holdsUnsentInput(() => !persistComposerDrafts());
holdsKeptInput(() => composerScopesWithContent.size > 0);

export function composerDraftAfterScopeChange({
  currentDraft,
  liveDomDraft,
  typingLive,
  stashedDraft = '',
  sameConversation = false,
}: {
  currentDraft: string;
  liveDomDraft: string;
  typingLive: boolean;
  /** Text the target tab parked when the user left it; it wins because the
   *  user is RETURNING to that tab, not opening a new one. */
  stashedDraft?: string;
  /** The identity moved within one conversation: a New Task draft became its
   *  session. Any other move opens another conversation, which never shows
   *  the text of the one left, focused, typed live or loaded or not. */
  sameConversation?: boolean;
}): string {
  if (stashedDraft.trim()) return stashedDraft;
  if (!sameConversation) return '';
  return typingLive ? liveDomDraft : currentDraft;
}

const promotedDraftSessions = new Map<string, string>();
// The same record, kept for the side docks: the composer spends its own.
const draftSessions = new Map<string, string>();
const PROMOTED_DRAFT_LIMIT = 64;

function remember(record: Map<string, string>, scope: string, sessionId: string): void {
  record.delete(scope);
  record.set(scope, sessionId);
  if (record.size > PROMOTED_DRAFT_LIMIT) record.delete(record.keys().next().value as string);
}

export function noteDraftPromotion(draftId: string, sessionId: string): void {
  if (!sessionId) return;
  const scope = `draft:${draftId || 'default'}`;
  const text = stashedComposerDraft(scope);
  composerDraftsByScope.delete(scope);
  const attachments = takeStashedComposerAttachments(scope);
  const tags = takeStashedComposerTags(scope);
  remember(promotedDraftSessions, scope, sessionId);
  remember(draftSessions, scope, sessionId);
  remember(draftOwners, scope, sessionId);
  // A draft not shown now waits as its session's; a composer showing it takes its own content along instead.
  if (text) {
    noteDraftDropped(scope);
    stashComposerDraft(sessionId, text);
  }
  if (attachments.length) stashComposerAttachments(sessionId, attachments);
  if (tags.length) stashComposerTags(sessionId, tags);
  for (const recovery of composerSubmissionRecoveries.values()) {
    if (recovery.identity === scope) recovery.identity = sessionId;
  }
  const retries = submissionRetries.get(scope);
  if (retries) {
    submissionRetries.delete(scope);
    submissionRetries.set(sessionId, [...(submissionRetries.get(sessionId) ?? []), ...retries]);
  }
  const restores = appliedPromptRestores.get(scope);
  if (restores) {
    appliedPromptRestores.delete(scope);
    appliedPromptRestores.set(sessionId, { ...restores, ...appliedPromptRestores.get(sessionId) });
    const tracked = appliedPromptRestoreSubmissionIds.get(appliedPromptRestores);
    const ids = tracked?.get(scope);
    tracked?.delete(scope);
    if (ids) tracked?.set(sessionId, { ...ids, ...tracked.get(sessionId) });
  }
  // Once all of it is the session's: storage names the draft no more.
  if (text || storedReturns.has(scope)) persistComposerDrafts();
}

/** The conversation whose prompt hand-backs a composer of `identityScope` records: its session, or the draft it still
 *  is. */
export function promptRestoreOwner(sessionId: string, identityScope: string): string {
  return sessionId || composerOwner(identityScope);
}

/** The session the draft `scope` (`draft:<id>`) became on its first message; '' for none. */
export function sessionOfPromotedDraft(scope: string): string {
  return draftSessions.get(scope) ?? '';
}

/** The promotions one pass over the side docks reads (draft scope to session). A promotion has landed once the
 *  draft's tab is gone and its session's tab stands (`tabbed`): it ends with this reading, so a draft opened later
 *  under the same scope is not that session's. */
export function takeLandedDraftPromotions(tabbed: (owner: string) => boolean): ReadonlyMap<string, string> {
  const read = new Map(draftSessions);
  for (const [scope, sessionId] of read) {
    if (!tabbed(scope) && tabbed(sessionId)) draftSessions.delete(scope);
  }
  return read;
}

/** Whether `nextScope` is the session `previousScope`'s draft became, until `takeDraftPromotion` spends that. */
export function isDraftPromotion(previousScope: string, nextScope: string): boolean {
  return promotedDraftSessions.get(previousScope) === nextScope;
}

/** Whether `nextScope` is the session `previousScope`'s draft became. The
 *  record is spent on the match, so a revisited draft cannot reuse it. */
export function takeDraftPromotion(previousScope: string, nextScope: string): boolean {
  if (!isDraftPromotion(previousScope, nextScope)) return false;
  promotedDraftSessions.delete(previousScope);
  return true;
}

/** Whether the chips on screen stay with the composer across a scope change.
 *  Like the in-flight text, chips parked by the target tab win and a fresh New
 *  Task opens clean. Unlike the text, focus is no signal: a tab switch from a
 *  focused composer must park them, so only the session a draft was promoted
 *  into (`promotingDraft`, see takeDraftPromotion) takes its chips along. */
export function composerAttachmentsCarryOver({
  freshDraft,
  promotingDraft,
  parkedCount,
}: {
  freshDraft: boolean;
  promotingDraft: boolean;
  parkedCount: number;
}): boolean {
  return parkedCount === 0 && !freshDraft && promotingDraft;
}

// Submissions THIS device minted. Another device cancelling a turn hands the
// prompt back through the session state; only the device that sent it applies it.
const ownSubmissionIds = new Set<string>();
const OWN_SUBMISSION_LIMIT = 128;

export function nextComposerSubmissionId(): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  const id = `desktop-submit-${uuid || `${Date.now()}-${++submissionSequence}`}`;
  ownSubmissionIds.add(id);
  if (ownSubmissionIds.size > OWN_SUBMISSION_LIMIT) {
    ownSubmissionIds.delete(ownSubmissionIds.values().next().value as string);
    pruneAppliedPromptRestores();
  }
  return id;
}

export function wasSubmittedHere(id: string): boolean {
  return ownSubmissionIds.has(id);
}

/** The ids minted here, for the window a conversation moves to: a prompt handed back is applied by who sent it. */
export function ownSubmissionIdsNow(): string[] {
  return [...ownSubmissionIds];
}

export function adoptSubmissionIds(ids: readonly string[]): void {
  for (const id of ids) ownSubmissionIds.add(id);
  while (ownSubmissionIds.size > OWN_SUBMISSION_LIMIT) {
    ownSubmissionIds.delete(ownSubmissionIds.values().next().value as string);
  }
}

/** Prompt text handed back to the composer of the device that sent it: it is
 *  placed beside whatever is already typed there, never replacing it. */
export function draftWithRestoredPrompt(current: string, restored: string): string {
  return [withoutIslandGitRequests(restored), current].filter(Boolean).join('\n');
}

/** The chip with the SHA-256 of its data started: the same chip when its
 *  digest is already for this data, so a digest is worked out once per chip
 *  (copies made by renumbering or folding keep it). */
export function withContentDigest(attachment: ComposerAttachment): ComposerAttachment {
  if (attachment.contentDigest?.of === attachment.data) return attachment;
  return { ...attachment, contentDigest: { of: attachment.data, sha256: sha256Hex(attachment.data) } };
}

function contentDigest(attachment: ComposerAttachment): Promise<string> {
  return attachment.contentDigest?.of === attachment.data
    ? attachment.contentDigest.sha256
    : sha256Hex(attachment.data);
}

/**
 * Identity of a send's content for "Send again": the same message resent
 * keeps its submission id, so a send that failed ambiguously (it may have
 * arrived) is never posted twice, and a changed one never takes the old id.
 * Chip ids are not part of it — a restored chip may be renumbered — so each
 * attachment token in the text stands as its place in the attachment list,
 * and each attachment as what it holds: its SHA-256 and length (awaited when
 * the chip's digest is still being worked out).
 */
export async function submissionRetryKey(
  texts: readonly string[],
  attachments: readonly ComposerAttachment[]
): Promise<string> {
  return retryKeyOf(texts, attachments, await Promise.all(attachments.map(contentDigest)));
}

/** `submissionRetryKey` of a send without attachments: it waits on no digest, so it is known at once. */
export function textRetryKey(texts: readonly string[]): string {
  return retryKeyOf(texts, [], []);
}

function retryKeyOf(
  texts: readonly string[],
  attachments: readonly ComposerAttachment[],
  digests: readonly string[]
): string {
  const places = new Map<string, number>();
  attachments.forEach((attachment, place) => {
    if (attachment.token && !places.has(attachment.token)) places.set(attachment.token, place);
  });
  const pattern = places.size
    ? new RegExp([...places.keys()].map((token) => token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g')
    : null;
  return JSON.stringify([
    pattern ? texts.map((text) => text.replace(pattern, (token) => `\u0000${places.get(token)}\u0000`)) : texts,
    attachments.map((attachment, place) => [
      attachment.kind,
      attachment.name,
      attachment.mimeType,
      attachment.source ?? '',
      attachment.metadataText ?? '',
      attachment.data.length,
      digests[place],
    ]),
  ]);
}

export function insertComposerToken(
  current: string,
  rawStart: number | undefined,
  rawEnd: number | undefined,
  token: string
): { next: string; caret: number } {
  const start = Math.max(0, Math.min(rawStart ?? current.length, current.length));
  const end = Math.max(start, Math.min(rawEnd ?? start, current.length));
  const before = current.slice(0, start);
  const after = current.slice(end);
  const leading = before && !/\s$/.test(before) ? ' ' : '';
  const trailing = ' ';
  const inserted = `${leading}${token}${trailing}`;
  return {
    next: `${before}${inserted}${after}`,
    caret: before.length + inserted.length,
  };
}
