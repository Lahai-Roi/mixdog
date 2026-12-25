// Boot-time phone protocol adapters: keeps startup adapters eager while loading
// feature-only adapters (files, scm, attachments, review, worktree, capabilities)
// on first call so cold start does not parse unused RPC schemas.
import { projectSummaries } from '../shared/project-summaries';
import { DESKTOP_WORKTREE_CAPABILITIES } from '../shared/contract-worktree';
import { adapter as browserAdapter } from './remote-protocol-browser';
import { adapter as chatAdapter } from './remote-protocol-chat';
import { adapter as notificationsAdapter } from './remote-protocol-notifications';
import { adapter as pageIdentityAdapter } from './remote-protocol-page-identity';
import { adapter as screenAdapter } from './remote-protocol-screen';
import { adapter as settingsAdapter } from './remote-protocol-settings';
import { adapter as terminalAdapter } from './remote-protocol-terminal';
import type { VisualizeHostState } from '../shared/visualize';
import { lazyCalls, lazyCapabilities, lazyModule, rpc } from './remote-rpc-helpers';
import type { PhoneProtocolAdapter } from './remote-shim-protocol';
import { installVisualizeLane } from './remote-visualize-lane';

const LAZY_VISUALIZE_CALLS = [
  'visualizePaneInline',
  'visualizeCommand',
  'visualizePaneFile',
  'visualizePaneAssets',
  'visualizePaneRange',
  'visualizePanePages',
  'visualizeExport',
] as const;

type VisualizeModule = typeof import('./remote-protocol-visualize');

/** `loadModule`: tests pass one that fails. */
export function createLazyVisualizeAdapter(
  loadModule: () => Promise<VisualizeModule> = () => import('./remote-protocol-visualize')
): PhoneProtocolAdapter {
  const module = lazyModule(loadModule);
  return {
    group: 'visualize',
    calls: {
      visualizeState: async ([options], host) => {
        const states = await rpc(host, 'visualize/command', { action: 'state', input: {} });
        // No work to show: nothing to load its reader for.
        if (Array.isArray(states) && states.length === 0) return [];
        const { remoteVisualizeStates } = await module.load();
        return remoteVisualizeStates(states as VisualizeHostState[], options);
      },
      ...lazyCalls(module.load, LAZY_VISUALIZE_CALLS),
    },
    install: (host) =>
      installVisualizeLane(host, {
        peek: () => module.peek()?.createVisualizeEventReader ?? null,
        load: async () => (await module.load()).createVisualizeEventReader,
      }),
  };
}

const LAZY_ATTACHMENT_CALLS = [
  'resolveLocalPaths',
  'readLocalFile',
  'readAttachmentThumbnail',
  'attachmentOpen',
  'projectRecovery',
] as const;

const LAZY_FILE_CALLS = [
  'addProject',
  'renameProject',
  'removeProject',
  'listHostDirectories',
  'listProjectDir',
  'readProjectFile',
  'statProjectFile',
  'writeProjectFile',
  'createProjectEntry',
  'renameProjectEntry',
  'moveProjectEntry',
  'copyProjectEntry',
  'trashProjectEntry',
  'fileDownloadAuthorize',
  'fileDownloadBegin',
  'fileDownloadRange',
  'fileDownloadFinish',
  'fileDownloadAbort',
  'readEditorSettings',
  'readEditorBackup',
  'writeEditorBackup',
  'deleteEditorBackup',
  'codeGraphQuery',
  'searchWorkspaceText',
  'replaceWorkspaceText',
  'searchProjectFiles',
  'lspDocument',
  'lspRequest',
  'lspApplyWorkspaceEdit',
  'previewProjectFile',
  'previewProjectPage',
  'previewProjectPageFiles',
  'previewProjectFileRange',
  'previewDocumentPages',
  'captureFileSnapshot',
  'localPageUrl',
] as const;

const LAZY_REVIEW_CAPABILITIES = [
  'getTurnReviewDiff',
  'getTurnReviewFilePatch',
  'getSessionReviewDiff',
  'getSessionReviewFilePatch',
  'getTurnChanges',
] as const;

const LAZY_SCM_CALLS = [
  'gitStatus',
  'gitDiff',
  'gitApplyPatch',
  'gitStage',
  'gitUnstage',
  'gitIgnore',
  'gitCommit',
  'gitCommitPaths',
  'gitAmend',
  'gitUndoLastCommit',
  'gitRevert',
  'gitReview',
  'gitReviewDiff',
  'gitReviewDiffs',
  'gitStash',
  'gitStashPop',
  'gitStashList',
  'gitStashApply',
  'gitStashDrop',
  'gitBranches',
  'gitRenameBranch',
  'gitDeleteBranch',
  'gitCreateTag',
  'gitDeleteTag',
  'gitPush',
  'gitFetch',
  'gitPull',
  'gitSync',
  'gitContinue',
  'gitAbortOperation',
  'gitLog',
  'gitShow',
  'gitShowDiff',
  'gitRequestContext',
  'gitShowFile',
  'gitResetToCommit',
  'gitRevertCommit',
  'gitCherryPickCommit',
  'gitGlobalConfig',
  'setGitGlobalConfig',
  'githubStarStatus',
  'starGithub',
  'gitCliStatus',
  'installGitCli',
  'libreOfficeStatus',
  'installLibreOffice',
  'githubCliStatus',
  'githubRequest',
  'installGithubCli',
  'githubCliLoginStart',
  'githubCliLoginStatus',
  'githubCliLoginOpenBrowser',
  'githubCliLoginCancel',
  'githubCliLogout',
  'githubCliAccount',
  'ghPrList',
  'ghPrDefaultBranch',
  'ghPrCreate',
  'ghPrView',
  'ghPrCheckout',
  'ghPrMerge',
  'ghPrDiff',
] as const;

export function bootPhoneAdapters(): PhoneProtocolAdapter[] {
  return [
    {
      group: 'attachments',
      calls: lazyCalls(() => import('./remote-protocol-attachments'), LAZY_ATTACHMENT_CALLS),
    },
    browserAdapter,
    {
      group: 'capabilities',
      calls: lazyCalls(() => import('./remote-protocol-capabilities'), ['invokeCapability']),
    },
    chatAdapter,
    {
      group: 'files',
      calls: {
        listProjects: async (_params, host) => projectSummaries(await rpc(host, 'project/list', {})),
        ...lazyCalls(() => import('./remote-protocol-files'), LAZY_FILE_CALLS),
      },
    },
    notificationsAdapter,
    pageIdentityAdapter,
    {
      group: 'review',
      capabilities: lazyCapabilities(() => import('./remote-protocol-review'), LAZY_REVIEW_CAPABILITIES),
    },
    {
      group: 'scm',
      calls: lazyCalls(() => import('./remote-protocol-scm'), LAZY_SCM_CALLS),
    },
    screenAdapter,
    settingsAdapter,
    terminalAdapter,
    createLazyVisualizeAdapter(),
    {
      group: 'worktree',
      capabilities: lazyCapabilities(() => import('./remote-protocol-worktree'), DESKTOP_WORKTREE_CAPABILITIES),
    },
  ];
}
