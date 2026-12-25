import type { ComponentProps } from 'react';
import type { AgentChatIntro, AgentChatTabFace } from './agent-chat-header';
import type {
  AgentBotFolded,
  AgentChatRow,
  AgentRoutineBody,
  AgentRoutineCard,
  AgentRoutineTrigger,
  AgentTypingRow,
} from './agent-chat-row';
import type { AgentHandoffBlock, AgentTaskLine, RoomHandoffQuestions } from './agent-task-line';
import { deferredModule, useDeferredModule } from './deferred-module';

export const agentChatHeaderModule = deferredModule(() => import('./agent-chat-header'));
export const agentChatRowModule = deferredModule(() => import('./agent-chat-row'));
export const agentTaskLineModule = deferredModule(() => import('./agent-task-line'));

export function preloadAgentChatModules(): void {
  void agentChatHeaderModule.load().catch(() => undefined);
  void agentChatRowModule.load().catch(() => undefined);
  void agentTaskLineModule.load().catch(() => undefined);
}

export function LazyAgentChatIntro(props: ComponentProps<typeof AgentChatIntro>) {
  const mod = useDeferredModule(agentChatHeaderModule, { retry: true });
  if (!mod) return null;
  const Component = mod.AgentChatIntro;
  return <Component {...props} />;
}

export function LazyAgentChatTabFace(props: ComponentProps<typeof AgentChatTabFace>) {
  const mod = useDeferredModule(agentChatHeaderModule, { retry: true });
  // The face's own box, so the title beside it stands where it will stay.
  if (!mod) return <span className="mx-chat-tab-face" />;
  const Component = mod.AgentChatTabFace;
  return <Component {...props} />;
}

export function LazyAgentTaskLine(props: ComponentProps<typeof AgentTaskLine>) {
  const mod = useDeferredModule(agentTaskLineModule, { retry: true });
  if (!mod) return null;
  const Component = mod.AgentTaskLine;
  return <Component {...props} />;
}

export function LazyAgentHandoffBlock(props: ComponentProps<typeof AgentHandoffBlock>) {
  const mod = useDeferredModule(agentTaskLineModule, { retry: true });
  if (!mod) return null;
  const Component = mod.AgentHandoffBlock;
  return <Component {...props} />;
}

export function LazyRoomHandoffQuestions(props: ComponentProps<typeof RoomHandoffQuestions>) {
  const mod = useDeferredModule(agentTaskLineModule, { retry: true });
  if (!mod) return null;
  const Component = mod.RoomHandoffQuestions;
  return <Component {...props} />;
}

export function LazyAgentChatRow(props: ComponentProps<typeof AgentChatRow>) {
  const mod = useDeferredModule(agentChatRowModule, { retry: true });
  if (!mod) return null;
  const Component = mod.AgentChatRow;
  return <Component {...props} />;
}

export function LazyAgentTypingRow(props: ComponentProps<typeof AgentTypingRow>) {
  const mod = useDeferredModule(agentChatRowModule, { retry: true });
  if (!mod) return null;
  const Component = mod.AgentTypingRow;
  return <Component {...props} />;
}

export function LazyAgentBotFolded(props: ComponentProps<typeof AgentBotFolded>) {
  const mod = useDeferredModule(agentChatRowModule, { retry: true });
  if (!mod) return null;
  const Component = mod.AgentBotFolded;
  return <Component {...props} />;
}

export function LazyAgentRoutineBody(props: ComponentProps<typeof AgentRoutineBody>) {
  const mod = useDeferredModule(agentChatRowModule, { retry: true });
  if (!mod) return null;
  const Component = mod.AgentRoutineBody;
  return <Component {...props} />;
}

export function LazyAgentRoutineCard(props: ComponentProps<typeof AgentRoutineCard>) {
  const mod = useDeferredModule(agentChatRowModule, { retry: true });
  if (!mod) return null;
  const Component = mod.AgentRoutineCard;
  return <Component {...props} />;
}

export function LazyAgentRoutineTrigger(props: ComponentProps<typeof AgentRoutineTrigger>) {
  const mod = useDeferredModule(agentChatRowModule, { retry: true });
  if (!mod) return null;
  const Component = mod.AgentRoutineTrigger;
  return <Component {...props} />;
}
