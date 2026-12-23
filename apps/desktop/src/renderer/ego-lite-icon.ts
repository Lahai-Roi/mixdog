import { createLucideIcon } from 'lucide-react';

/** Ego Lite's own mark in this app's line weight: a disc, the ellipse behind it, and the sliver beside them. */
export const EgoLiteIcon = createLucideIcon('EgoLite', [
  ['circle', { cx: '7.5', cy: '12', r: '6.5', key: 'disc' }],
  ['path', { d: 'M11.83 7.15a4 6.5 0 1 1 0 9.7', key: 'ellipse' }],
  ['path', { d: 'M22.5 6.5v11', key: 'sliver' }],
]);
