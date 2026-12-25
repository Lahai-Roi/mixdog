import type { WebContents } from 'electron';

import type { BrowserCommand, BrowserCommandResult } from './host-types';
import { type BrowserRefSet, clickMayFollow, isBrowserStaleRefError, recoverBrowserRef } from './ref-recovery';
import type { BrowserReplyHost } from './reply';
import type { formatSnapshot } from './snapshot-format';

/** Refs a command may address, and which of them were transparently swapped
 *  for a fresh equivalent before dispatch. */
export interface BrowserRefRecoveryContext {
  source?: BrowserRefSet;
  replacements: Map<string, string>;
  attempted: Set<string>;
  notes: string[];
  /** Snapshot-free targets the host resolved to refs for this command. */
  resolvedTargets: string[];
  /** Refs this command clicks or drags, named by the caller or resolved from its targets. */
  clicked: Set<string>;
}

type RefRecoveryHost = Pick<BrowserReplyHost, 'state' | 'captureSnapshotPayload'>;

interface RefRecoveryReplies {
  dialogResult(guest: WebContents, dispatched?: boolean): BrowserCommandResult | null;
  reportSnapshot(
    guest: WebContents,
    payload: Parameters<typeof formatSnapshot>[0],
    briefAgainst?: BrowserRefSet
  ): string;
}

export function clicksItsRef(action: unknown): boolean {
  return /^(?:click|drag)$/i.test(String(action ?? '').trim());
}

function clickedRefs(command: BrowserCommand): Set<string> {
  const refs = new Set<string>();
  for (const step of [command, ...(Array.isArray(command.steps) ? command.steps : [])]) {
    if (!clicksItsRef(step?.action)) continue;
    if (step.ref) refs.add(String(step.ref));
    if ('targetRef' in step && step.targetRef) refs.add(String(step.targetRef));
  }
  return refs;
}

export function refRecoveryFor(
  state: BrowserReplyHost['state'],
  guest: WebContents,
  command: BrowserCommand
): BrowserRefRecoveryContext {
  return {
    source: state.peek(guest)?.refSet,
    replacements: new Map(),
    attempted: new Set(),
    notes: [],
    resolvedTargets: [],
    clicked: clickedRefs(command),
  };
}

export function decorateRecovery(
  result: BrowserCommandResult,
  context: BrowserRefRecoveryContext
): BrowserCommandResult {
  const prefix = [
    context.resolvedTargets.length && `Target resolved before input dispatch: ${context.resolvedTargets.join(', ')}`,
    context.notes.length &&
      `Automatic ref recovery before input dispatch (no action replay): ${context.notes.join(', ')}`,
  ].filter(Boolean);
  if (!prefix.length) return result;
  return {
    ...result,
    text: `${prefix.join('\n')}\n\n${result.text}`,
  };
}

/** Thrown when automatic stale-ref recovery stops definitively (navigation,
 *  blocking dialog, ambiguity, or missing target) rather than an ordinary read error. */
export class RefRecoveryStopError extends Error {}

export function createRefRecovery(host: RefRecoveryHost, replies: RefRecoveryReplies) {
  const { state, captureSnapshotPayload } = host;

  /** Recover a ref for a read-only operation or input preflight. Mutations and
   *  their post-dispatch verification must execute outside this callback. */
  async function withRefRecovery<T>(
    guest: WebContents,
    context: BrowserRefRecoveryContext,
    sourceRef: string,
    operation: (ref: string) => Promise<T>,
    signal?: AbortSignal
  ): Promise<T> {
    const source = context.source?.refs.get(sourceRef);
    if (!source) {
      throw new Error(`ref ${sourceRef} is not from the latest snapshot; take a fresh snapshot first`);
    }
    const effectiveRef = context.replacements.get(sourceRef) || sourceRef;
    try {
      return await operation(effectiveRef);
    } catch (error) {
      if (!isBrowserStaleRefError(error) || context.attempted.has(sourceRef)) throw error;
      context.attempted.add(sourceRef);
      if (guest.getURL() !== source.url) {
        throw new RefRecoveryStopError(
          `ref ${sourceRef} became stale after navigation; automatic recovery will not cross URLs`
        );
      }
      // Recovery runs before the gesture is dispatched.
      const dialog = replies.dialogResult(guest, false);
      if (dialog) throw new RefRecoveryStopError(dialog.text);
      const nodes = state.peek(guest)?.accessibilityRefs?.refs;
      const freshPayload = await captureSnapshotPayload(guest, { action: 'snapshot', maxElements: 500 }, signal);
      const { refSet: fresh, accessibilityRefs } = state.peek(guest) ?? {};
      if (!fresh) throw error;
      const origin = context.source;
      const earlier = new Map(context.replacements);
      context.replacements.clear();
      // The new snapshot retires every ref of the last one; only an element whose node is another was replaced.
      const sameNode = (ref: string, freshRef: string): boolean => {
        const was = nodes?.get(earlier.get(ref) ?? ref);
        const is = accessibilityRefs?.refs.get(freshRef);
        return Boolean(was && is && was.backendNodeId === is.backendNodeId && was.sessionId === is.sessionId);
      };
      const recover = (fingerprint: typeof source): ReturnType<typeof recoverBrowserRef> => {
        const recovered = recoverBrowserRef(fingerprint, fresh, origin);
        const { ref } = recovered;
        if (!ref || !context.clicked.has(fingerprint.ref) || clickMayFollow(fingerprint)) return recovered;
        if (sameNode(fingerprint.ref, ref)) return recovered;
        return {
          reason:
            `the page replaced this ${fingerprint.role}, and the one named the same now may belong to another item, so it was left alone; ` +
            'check the page below and use the new ref, or a target if the page keeps replacing it',
        };
      };
      const candidates: Array<[string, string]> = [];
      const targetCounts = new Map<string, number>();
      for (const [originalRef, fingerprint] of origin?.refs || []) {
        const recovered = recover(fingerprint);
        if (recovered.ref) {
          targetCounts.set(recovered.ref, (targetCounts.get(recovered.ref) || 0) + 1);
          candidates.push([originalRef, recovered.ref]);
        }
      }
      for (const [originalRef, targetRef] of candidates) {
        if (targetCounts.get(targetRef) === 1) {
          context.replacements.set(originalRef, targetRef);
        }
      }
      const recovered = recover(source);
      if (!recovered.ref) {
        throw new RefRecoveryStopError(
          `ref ${sourceRef} became stale; automatic recovery stopped because ${recovered.reason}.\n\n` +
            replies.reportSnapshot(guest, freshPayload)
        );
      }
      if (context.replacements.get(sourceRef) !== recovered.ref) {
        throw new RefRecoveryStopError(
          `ref ${sourceRef} became stale; automatic recovery stopped because multiple original refs mapped to the same fresh element.\n\n` +
            replies.reportSnapshot(guest, freshPayload)
        );
      }
      context.notes.push(`${sourceRef} -> ${recovered.ref}`);
      return await operation(recovered.ref);
    }
  }

  return { withRefRecovery };
}
