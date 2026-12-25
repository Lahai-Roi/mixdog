// An agent's `agent.json` stores its pick as `avatar: { kind: 'mascot', species,
// accessory, expression, color }` (an older `variant` reads as its mapped look),
// or its own images per motion state as `avatar: { kind: 'custom', states: { idle,
// typing?, message? } }`.
import { MASCOT_SPRITES } from './agent-avatar-sprites.mjs';

export {
  AGENT_AVATAR_COLORS,
  AGENT_AVATAR_DIR,
  AGENT_AVATAR_IMAGE_FILE,
  AGENT_AVATAR_IMAGE_MAX_BYTES,
  AGENT_AVATAR_IMAGE_MAX_SIDE,
  AGENT_AVATAR_STATE_FILE,
  AGENT_AVATAR_STATES,
  agentAvatar,
  agentAvatarImageProblem,
  agentAvatarStatePath,
  avatarImageInfo,
  avatarPosterFile,
  customAvatarStateFile,
  defaultAgentAvatar,
  MASCOT_ACCESSORIES,
  MASCOT_EXPRESSIONS,
  MASCOT_SPECIES,
  mascotFromVariant,
  mascotLook,
  MIXY_AVATAR,
  normalizeAgentAvatar,
} from './agent-avatar-model.mjs';

/** The fixed inks a sprite letter names; B, D, L and E depend on the look. */
export const MASCOT_INKS = Object.freeze({
  K: '#141414',
  G: '#f2c94c',
  R: '#e5534b',
  O: '#f59a42',
  W: '#f4f4f4',
  C: '#3fc1c9',
  M: '#8a8a90',
  S: '#2a2b30',
  P: '#ef8fb4',
  N: '#f06a5f',
  n: '#c4544c',
  r: '#b94039',
  F: '#ef6fb0',
  f: '#b8497f',
});

/** `hex` with every channel scaled by `k`. */
export function shadeHex(hex, k) {
  const n = Number.parseInt(hex.slice(1), 16);
  const channel = (shift) =>
    Math.round(((n >> shift) & 255) * k)
      .toString(16)
      .padStart(2, '0');
  return `#${channel(16)}${channel(8)}${channel(0)}`;
}

/** `hex` mixed `k` of the way to white. */
function liftHex(hex, k) {
  const n = Number.parseInt(hex.slice(1), 16);
  const channel = (shift) => {
    const value = (n >> shift) & 255;
    return Math.round(value + (255 - value) * k)
      .toString(16)
      .padStart(2, '0');
  };
  return `#${channel(16)}${channel(8)}${channel(0)}`;
}

function layerCells(rows, color, eye) {
  if (!rows) return [];
  const ink = (key) => {
    if (key === 'B') return color;
    if (key === 'D') return shadeHex(color, 0.7);
    if (key === 'L') return liftHex(color, 0.35);
    return MASCOT_INKS[key === 'E' ? eye : key];
  };
  const cells = [];
  rows.forEach((row, y) => {
    for (let x = 0; x < row.length; x += 1) if (row[x] !== '.') cells.push({ x, y, fill: ink(row[x]) });
  });
  return cells;
}

/** A look's cells by part, in paint order — the groups the renderer draws
 *  (tail, legs, then the bobbing body with its ears, marks, eyes and
 *  accessory). `blink` is the closed eyes an idle blink shows. Null for an
 *  unknown species. */
export function mascotParts(avatar) {
  const species = MASCOT_SPRITES.species[avatar.species];
  if (!species) return null;
  const paint = (rows) => layerCells(rows, avatar.color, species.eye);
  return {
    tail: paint(species.tail && MASCOT_SPRITES.tails[species.tail]),
    legs: paint(MASCOT_SPRITES.legs[species.legs]),
    body: paint(MASCOT_SPRITES.body),
    ear: paint(species.ears),
    marks: paint(species.marks),
    eyes: paint(MASCOT_SPRITES.eyes[avatar.expression]),
    blink: paint(MASCOT_SPRITES.eyes.sleepy),
    accessory: paint(MASCOT_SPRITES.accessories[avatar.accessory]),
  };
}

/** The look as one still frame: each cell's final fill. [] when unknown. */
export function mascotCells(avatar) {
  const parts = mascotParts(avatar);
  if (!parts) return [];
  const cells = new Map();
  for (const part of ['tail', 'legs', 'body', 'ear', 'marks', 'eyes', 'accessory']) {
    for (const cell of parts[part]) cells.set(`${cell.y},${cell.x}`, cell);
  }
  return [...cells.values()];
}

/** Cells as one SVG path per fill, each row's run one rectangle. */
export function cellPaths(cells) {
  const byFill = new Map();
  for (const { x, y, fill } of cells) {
    const rows = byFill.get(fill) ?? new Map();
    byFill.set(fill, rows);
    rows.set(y, [...(rows.get(y) ?? []), x]);
  }
  return [...byFill].map(([fill, rows]) => {
    let d = '';
    for (const [y, xs] of [...rows].sort(([a], [b]) => a - b)) {
      const sorted = [...new Set(xs)].sort((a, b) => a - b);
      for (let i = 0; i < sorted.length; ) {
        let j = i;
        while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) j += 1;
        const run = j - i + 1;
        d += `M${sorted[i]} ${y}h${run}v1h-${run}z`;
        i = j + 1;
      }
    }
    return { fill, d };
  });
}
