import { clicksItsRef } from '../reply-ref-recovery';
import type { ResolvedBrowserTarget } from '../target-resolve';
import type { BrowserActionContext } from './types';

/** `actions` names, in the order of `resolved`, the action each target is for. */
export function adoptResolvedTargets(
  context: Pick<BrowserActionContext, 'guest' | 'services' | 'refRecovery' | 'effectBaseline'>,
  resolved: ResolvedBrowserTarget[],
  actions: unknown[]
): void {
  const fresh = context.services.state.peek(context.guest)?.refSet;
  context.refRecovery.source = fresh;
  context.effectBaseline.current = fresh;
  for (const [index, entry] of resolved.entries()) {
    context.refRecovery.resolvedTargets.push(`${entry.description} -> ${entry.ref}`);
    if (clicksItsRef(actions[index])) context.refRecovery.clicked.add(entry.ref);
  }
}

export async function dragRefs(context: BrowserActionContext): Promise<{ source?: string; destination?: string }> {
  const { guest, command, signal, services } = context;
  if (command.target === undefined || command.target === null) {
    return {
      source: command.ref ? String(command.ref) : undefined,
      destination: command.targetRef ? String(command.targetRef) : undefined,
    };
  }
  const resolved = await services.targets.resolveTargetRefs(guest, [command.target, command.dropTarget], signal);
  adoptResolvedTargets(context, resolved, [context.action, context.action]);
  return { source: resolved[0].ref, destination: resolved[1].ref };
}

export async function actionRef(context: BrowserActionContext): Promise<string | undefined> {
  const { guest, command, signal, services } = context;
  if (command.ref) return String(command.ref);
  if (command.target === undefined || command.target === null) return undefined;
  const resolved = await services.targets.resolveTargetRefs(guest, [command.target], signal);
  adoptResolvedTargets(context, resolved, [context.action]);
  return resolved[0].ref;
}
