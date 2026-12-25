import { AgentAvatar } from './agent-avatar';
import type { AvatarMotionState } from './avatar-motion';
import type { RoomMemberLabel } from './agent-room-parts';

export function RoomMemberFaceImpl({
  member,
  className = '',
  state,
  independent,
}: {
  member: RoomMemberLabel;
  className?: string;
  state?: AvatarMotionState;
  independent?: boolean;
}) {
  return (
    <span className={`agent-room-face ${className}`.trim()}>
      <AgentAvatar agentId={member.id} avatar={member.avatar} state={state} independent={independent} />
    </span>
  );
}
