import { createContext } from 'react';
import { showErrorToast } from './desktop-toasts';

/** The conversation that owns the pane's editor, Explorer and Review surfaces. */
export const DownloadSessionContext = createContext('');

async function loadDownloadModules() {
  return Promise.all([import('./file-download-panel'), import('./file-download-transfer')]);
}

/** Starts the download of file `relPath` of the project (or worktree) it is
 *  shown in, or says why it cannot run. A file `granted` from outside every
 *  project (`projectPath` is its folder) is asked for by the path the
 *  conversation showed: the host serves it only when this session references
 *  it. */
export async function startProjectFileDownload(
  sessionId: string,
  projectPath: string,
  relPath: string,
  { name, granted = false }: { name?: string; granted?: boolean } = {}
): Promise<void> {
  const rel = relPath.replace(/\\/g, '/').replace(/^\.?\//, '');
  const [
    { fileDownloadBlockedReason, startFileDownload },
    { defaultFileDownloadEnvironment, fileDownloadReasonMessage, fileDownloadSupport },
  ] = await loadDownloadModules();
  const blocked =
    fileDownloadBlockedReason(await fileDownloadSupport(defaultFileDownloadEnvironment())) ||
    (sessionId ? '' : fileDownloadReasonMessage('unavailable'));
  if (blocked || !projectPath || !rel) {
    showErrorToast(blocked || fileDownloadReasonMessage('unavailable'));
    return;
  }
  const label = name || rel.split('/').at(-1) || rel;
  if (granted) {
    const { explorerAbsolutePath } = await import('./explorer-tree-model');
    startFileDownload({ kind: 'session', sessionId, path: explorerAbsolutePath(projectPath, rel) }, label);
    return;
  }
  startFileDownload({ kind: 'project', sessionId, projectPath, relPath: rel }, label);
}

/** Starts the zip download of a folder the conversation references. */
export async function startFolderDownload(sessionId: string, path: string, name?: string): Promise<void> {
  const [
    { fileDownloadBlockedReason, startFileDownload },
    { defaultFileDownloadEnvironment, fileDownloadReasonMessage, fileDownloadSupport },
  ] = await loadDownloadModules();
  const blocked =
    fileDownloadBlockedReason(await fileDownloadSupport(defaultFileDownloadEnvironment())) ||
    (sessionId ? '' : fileDownloadReasonMessage('unavailable'));
  if (blocked || !path) {
    showErrorToast(blocked || fileDownloadReasonMessage('unavailable'));
    return;
  }
  const base =
    path
      .replace(/[\\/]+$/, '')
      .split(/[\\/]/)
      .at(-1) || 'folder';
  startFileDownload({ kind: 'folder', sessionId, path }, name || `${base}.zip`);
}
