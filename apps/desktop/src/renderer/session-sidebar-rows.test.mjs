import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act, useCallback, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { installTestDom } from './test-support/test-dom.mjs';

test('S3: sidebar rows share one window keydown listener and one ResizeObserver, F2 rename works, and typing a rename does not re-render other rows', async (t) => {
  let resizeObserverCount = 0;
  const observedTargets = new Set();
  let lastResizeCallback = null;
  class CountingResizeObserver {
    constructor(cb) {
      resizeObserverCount += 1;
      lastResizeCallback = cb;
    }
    observe(el) {
      observedTargets.add(el);
    }
    unobserve(el) {
      observedTargets.delete(el);
    }
    disconnect() {
      observedTargets.clear();
    }
  }

  const { window, restore } = installTestDom(null, {
    jsdom: { url: 'https://mixdog.test/' },
    expose: ['HTMLElement', 'Element', 'Node', 'Event', 'KeyboardEvent'],
    globals: { ResizeObserver: CountingResizeObserver },
  });
  let keydownListeners = 0;
  const origAdd = window.addEventListener.bind(window);
  const origRemove = window.removeEventListener.bind(window);
  window.addEventListener = (type, listener, options) => {
    if (type === 'keydown') keydownListeners += 1;
    return origAdd(type, listener, options);
  };
  window.removeEventListener = (type, listener, options) => {
    if (type === 'keydown') keydownListeners -= 1;
    return origRemove(type, listener, options);
  };

  let root = null;
  t.after(async () => {
    if (root) await act(async () => root.unmount());
    restore();
  });

  const { createRowReorderCache, renderSessionRow } = await import('./session-sidebar-render.tsx');

  const titleReads = new Map();
  const sessions = Array.from({ length: 15 }, (_, index) => {
    const id = `sess-${index}`;
    return {
      id,
      updatedAt: 1000 + index,
      get title() {
        titleReads.set(id, (titleReads.get(id) ?? 0) + 1);
        return `Session ${index}`;
      },
    };
  });

  let renameStartedFor = '';
  const noop = () => {};
  const noopAsync = async () => {};
  const reorderCache = createRowReorderCache();
  const workingSessionIds = new Set();
  const selection = { kind: 'session', id: 'sess-0' };
  const sessionReorder = { getReorderProps: () => ({}) };
  const attentionOf = () => '';

  let setDraftExternal = null;
  function Harness() {
    const [editingRowKey, setEditingRowKey] = useState('');
    const [sessionTitleDraft, setSessionTitleDraft] = useState('');
    const [confirmingSessionId, setConfirmingSessionId] = useState('');
    const [deletingSessionId, setDeletingSessionId] = useState('');
    const openSessionEditor = useCallback((session) => {
      renameStartedFor = session.id;
      setEditingRowKey(session.id);
      setSessionTitleDraft(session.title);
    }, []);
    const closeSessionEditor = useCallback(() => {
      setEditingRowKey('');
      setSessionTitleDraft('');
    }, []);
    const commitSessionEditor = useCallback(() => {
      setEditingRowKey('');
    }, []);
    setDraftExternal = setSessionTitleDraft;

    const ctx = {
      selection,
      workingSessionIds,
      attentionOf,
      editor: {
        editingRowKey,
        sessionTitleDraft,
        setSessionTitleDraft,
        sessionTitleInvalid: false,
        confirmingSessionId,
        setConfirmingSessionId,
        deletingSessionId,
        setDeletingSessionId,
        openSessionEditor,
        closeSessionEditor,
        commitSessionEditor,
      },
      sessionReorder,
      requestPrefetch: noop,
      onResumeSession: noop,
      onDeleteSession: noopAsync,
      requestDelete: noop,
      onArchiveSession: noopAsync,
      onFavoriteSession: noopAsync,
      openSessionMenu: noop,
      onToggleFork: noop,
      setDraggedSession: noop,
      setSessionDropKey: noop,
      rowReorders: reorderCache,
    };
    return React.createElement(
      'div',
      null,
      sessions.map((session) => renderSessionRow(session, undefined, ctx))
    );
  }

  const host = document.getElementById('root');
  root = createRoot(host);
  await act(async () => root.render(React.createElement(Harness)));

  // 1) Shared window keydown listener and shared ResizeObserver across 15 rows.
  assert.equal(keydownListeners, 1, `expected 1 shared window keydown listener for 15 rows, got ${keydownListeners}`);
  assert.equal(resizeObserverCount, 1, `expected 1 shared ResizeObserver for 15 rows, got ${resizeObserverCount}`);
  assert.equal(observedTargets.size, 15, 'all 15 title elements are observed by the shared observer');

  // Verify shared ResizeObserver still updates data-overflow on resize.
  const firstTitle = host.querySelector('.session-row-copy b');
  Object.defineProperty(firstTitle, 'scrollWidth', { configurable: true, value: 200 });
  Object.defineProperty(firstTitle, 'clientWidth', { configurable: true, value: 100 });
  await act(async () => lastResizeCallback?.([{ target: firstTitle }]));
  assert.equal(firstTitle.getAttribute('data-overflow'), 'true');

  // 2) F2 in composer textarea still starts rename for that session.
  const form = document.createElement('form');
  form.className = 'composer';
  form.dataset.composerSessionId = 'sess-3';
  const textarea = document.createElement('textarea');
  form.append(textarea);
  document.body.append(form);
  t.after(() => form.remove());
  await act(async () => {
    textarea.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'F2', bubbles: true, cancelable: true }));
  });
  assert.equal(renameStartedFor, 'sess-3', 'F2 in composer starts rename for sess-3');

  // 3) Typing 5 characters during rename must not re-render the other 14 rows.
  titleReads.clear();
  for (const draft of ['A', 'AB', 'ABC', 'ABCD', 'ABCDE']) {
    await act(async () => setDraftExternal(draft));
  }
  const input3 = host.querySelectorAll('.session-title-input')[3];
  assert.equal(input3.value, 'ABCDE');
  const otherRowReads = [...titleReads.entries()].filter(([id]) => id !== 'sess-3');
  assert.equal(
    otherRowReads.length,
    0,
    `non-editing rows re-rendered during rename: ${JSON.stringify(otherRowReads)}`
  );
  assert.ok((titleReads.get('sess-3') ?? 0) >= 5, 'the edited row rendered for each keystroke');
});
