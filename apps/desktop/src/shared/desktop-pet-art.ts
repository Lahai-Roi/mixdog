// The bot's drawn art, shared by the pet window (which draws it) and main
// (which stands it on the composer and keeps the island clear of it).
import { agentAvatar, mascotCells } from './core-src/runtime/shared/agent-avatar.mjs';
import type { DesktopPetFace, DesktopPetMember, DesktopPetMotion } from './desktop-pet';

export interface PetPictureImage {
  url: string;
  poster: string;
}

export type PetPictureImages = Readonly<Record<string, PetPictureImage>>;

/** The look a face has: its mascot pick or its custom picture (the pet
 *  window reads the picture through main: DesktopPetBridge.avatarImage). */
export function petMemberAvatar(member: DesktopPetMember) {
  return agentAvatar(member.id, member.avatar);
}

/** What the pet window draws while a picture is not read (or cannot be):
 *  the agent's own mascot look. */
export function petFallbackAvatar(member: DesktopPetMember) {
  const avatar = petMemberAvatar(member);
  return avatar.kind === 'custom' ? agentAvatar(member.id, null) : avatar;
}

/** All readable state images from getAgentAvatarImage's answer, keyed by file
 *  name; null when the required idle image is absent or invalid. */
export function petPictureStates(
  avatar: { states: { idle: string; typing?: string; message?: string } },
  answer: unknown
): PetPictureImages | null {
  const files = Object.values(avatar.states).filter((file): file is string => typeof file === 'string' && file !== '');
  const states = (answer as { states?: Record<string, { file?: unknown; url?: unknown; poster?: unknown }> } | null)
    ?.states;
  const found: Record<string, PetPictureImage> = {};
  for (const entry of Object.values(states ?? {})) {
    const file = typeof entry?.file === 'string' ? entry.file : '';
    if (!files.includes(file) || typeof entry?.url !== 'string' || !entry.url.startsWith('data:image/')) continue;
    found[file] = {
      url: entry.url,
      poster: typeof entry.poster === 'string' && entry.poster.startsWith('data:image/png;') ? entry.poster : '',
    };
  }
  return found[avatar.states.idle] ? found : null;
}

/** The image data URL for `state`: animated `url` while moving, or still first
 *  frame (`poster || url`) when paused/reduced; missing states fall back to idle. */
export function petPictureForState(
  avatar: { states: { idle: string; typing?: string; message?: string } },
  images: PetPictureImages,
  state: DesktopPetMotion,
  stillOnly: boolean
): string {
  const file = avatar.states[state] ?? avatar.states.idle;
  const image = images[file] ?? images[avatar.states.idle];
  if (!image) return '';
  return stillOnly ? image.poster || image.url : image.url;
}

/** The custom picture's still idle frame from getAgentAvatarImage's answer
 *  (its first frame for a moving one), as a data URL; '' when it holds none
 *  for `avatar`'s idle file. */
export function petPictureSource(avatar: { states: { idle: string } }, answer: unknown): string {
  const states = petPictureStates(avatar, answer);
  return states ? petPictureForState(avatar, states, 'idle', true) : '';
}

/** The one bot's drawn cells on the mascot's 16x12 grid (one sixteenth of
 *  the sprite box each, the svg filling the box's width); [] for a room's
 *  stack or a picture. `fallback`: the mascot drawn in a picture's place. */
export function petMascotCells(face: DesktopPetFace | undefined, fallback = false): { x: number; y: number }[] {
  const member = face && !face.room ? face.members[0] : undefined;
  if (!member) return [];
  const avatar = fallback ? petFallbackAvatar(member) : petMemberAvatar(member);
  return avatar.kind === 'mascot' ? mascotCells(avatar) : [];
}
