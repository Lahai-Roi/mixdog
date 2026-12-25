import type { ComponentProps } from 'react';
import type { AgentAvatar as AgentAvatarComponent } from './agent-avatar';
import { deferredModule, useDeferredModule } from './deferred-module';

const agentAvatarModule = deferredModule(() => import('./agent-avatar'));

export function AgentAvatar(props: ComponentProps<typeof AgentAvatarComponent>) {
  const mod = useDeferredModule(agentAvatarModule, { retry: true });
  if (!mod) return null;
  const Impl = mod.AgentAvatar;
  return <Impl {...props} />;
}
