import type { DesktopLspStatusEvent } from '../shared/contract';
import type { EditorOutlineItem, EditorProblem } from './editor-language-store';

export interface ActiveEditorDocument {
  projectPath: string;
  relPath: string;
  uri: string;
  languageId: string;
}

export interface EditorLanguageSnapshot {
  revision: number;
  active: ActiveEditorDocument | null;
  activeLine: number;
  activeColumn: number;
  problems: readonly EditorProblem[];
  outline: readonly EditorOutlineItem[];
  statuses: readonly DesktopLspStatusEvent[];
}

export interface EditorCommandCapabilities {
  declaration: boolean;
  definition: boolean;
  typeDefinition: boolean;
  implementation: boolean;
  references: boolean;
  signatureHelp: boolean;
  rename: boolean;
  codeAction: boolean;
  formatting: boolean;
  rangeFormatting: boolean;
  callHierarchy: boolean;
}

export const EMPTY_COMMAND_CAPABILITIES: EditorCommandCapabilities = Object.freeze({
  declaration: false,
  definition: false,
  typeDefinition: false,
  implementation: false,
  references: false,
  signatureHelp: false,
  rename: false,
  codeAction: false,
  formatting: false,
  rangeFormatting: false,
  callHierarchy: false,
});

const EMPTY_SNAPSHOT: EditorLanguageSnapshot = Object.freeze({
  revision: 0,
  active: null,
  activeLine: 1,
  activeColumn: 1,
  problems: [],
  outline: [],
  statuses: [],
});

interface EditorLanguageBridgeImpl {
  getSnapshot(): EditorLanguageSnapshot;
  getCommandCapabilities(): EditorCommandCapabilities;
  subscribe(listener: () => void): () => void;
}

let impl: EditorLanguageBridgeImpl | null = null;
const pending = new Set<() => void>();
const wired = new Map<() => void, () => void>();

export function registerEditorLanguageBridge(next: EditorLanguageBridgeImpl): void {
  if (impl) return;
  impl = next;
  for (const listener of [...pending]) {
    pending.delete(listener);
    if (!wired.has(listener)) wired.set(listener, next.subscribe(listener));
    listener();
  }
}

export function subscribeEditorLanguageStore(listener: () => void): () => void {
  if (impl) return impl.subscribe(listener);
  pending.add(listener);
  return () => {
    pending.delete(listener);
    const off = wired.get(listener);
    if (off) {
      wired.delete(listener);
      off();
    }
  };
}

export function getEditorLanguageSnapshot(): EditorLanguageSnapshot {
  return impl ? impl.getSnapshot() : EMPTY_SNAPSHOT;
}

export function getEditorCommandCapabilities(): EditorCommandCapabilities {
  return impl ? impl.getCommandCapabilities() : EMPTY_COMMAND_CAPABILITIES;
}
