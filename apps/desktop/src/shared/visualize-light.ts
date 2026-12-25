import { fileExtension } from './file-extension';
import { documentPreviewFormatForPath, filePreviewTypeForPath } from './file-preview';

export type VisualizePaneKind = 'html' | 'document' | 'pdf' | 'image' | 'audio' | 'video' | 'inline';

/** The pane kind a file renders as, or '' when visualize cannot show it. */
export function visualizeKindForPath(path: string): Exclude<VisualizePaneKind, 'inline'> | '' {
  const extension = fileExtension(path);
  if (extension === 'html' || extension === 'htm') return 'html';
  if (documentPreviewFormatForPath(path)) return 'document';
  return filePreviewTypeForPath(path)?.kind ?? '';
}

/** What `open` can render straight from `input.content`, with no file. */
export const VISUALIZE_INLINE_KINDS = ['mermaid', 'svg', 'chart', 'html', 'markdown'] as const;
export type VisualizeInlineKind = (typeof VISUALIZE_INLINE_KINDS)[number];

/** The push lane a remote client registers to receive visualize changes. */
export const REMOTE_VISUALIZE_LANE = 'visualize';

/** Page (window) event the visualize store raises whenever a session's panel
 *  comes on or leaves the screen; `detail`: every session whose panel is on
 *  screen. A paired device's shim reports it to the desktop. */
export const VISUALIZE_PANELS_EVENT = 'mixdog:visualize-panels';

/** A remote export's id names its render (`{tabId, format, pane?}` after this prefix). */
export const VISUALIZE_EXPORT_ID_PREFIX = 'visualize-export:';
