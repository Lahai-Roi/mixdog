import type { DesktopNewTaskWorktree } from '../shared/contract';

type WorktreeDraftBridge = {
  sendDraftWithWorktreeIntent<T extends { accepted?: unknown; sessionId?: unknown }>(
    key: string,
    send: (worktree: DesktopNewTaskWorktree | undefined) => Promise<T>,
    confirm?: (message: string) => boolean
  ): Promise<T | null>;
  releaseWorktreeDraft(key: string): void;
};

let bridge: WorktreeDraftBridge | null = null;

export function registerWorktreeDraftBridge(impl: WorktreeDraftBridge): void {
  bridge = impl;
}

export async function sendDraftWithWorktreeIntent<T extends { accepted?: unknown; sessionId?: unknown }>(
  key: string,
  send: (worktree: DesktopNewTaskWorktree | undefined) => Promise<T>,
  confirm?: (message: string) => boolean
): Promise<T | null> {
  if (bridge) return bridge.sendDraftWithWorktreeIntent(key, send, confirm);
  return send(undefined);
}

export function releaseWorktreeDraft(key: string): void {
  bridge?.releaseWorktreeDraft(key);
}
