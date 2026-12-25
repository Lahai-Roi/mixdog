import { deferredModule, useDeferredModule } from './deferred-module';
import { undoCutOf, useMessageUndo, useSessionUndo } from './message-undo-context';

const messageUndoBandModule = deferredModule(() => import('./MessageUndoBand'));

export function LazyMessageUndoBand() {
  const undo = useMessageUndo();
  const local = useSessionUndo(undo?.sessionId ?? '');
  const active = Boolean(undo?.sessionId && (undo.pending || undo.locked || local.failure || local.offer));
  const mod = useDeferredModule(messageUndoBandModule, { retry: true, load: active });
  if (!active || !mod) return null;
  const Component = mod.MessageUndoBand;
  return <Component />;
}

export function LazyMessageUndoMarker() {
  const pending = useMessageUndo()?.pending;
  const active = Boolean(pending?.receipt && undoCutOf(pending));
  const mod = useDeferredModule(messageUndoBandModule, { retry: true, load: active });
  if (!active || !mod) return null;
  const Component = mod.MessageUndoMarker;
  return <Component />;
}
