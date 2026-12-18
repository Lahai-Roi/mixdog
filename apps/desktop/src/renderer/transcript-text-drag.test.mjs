import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import { installTestDom } from './test-support/test-dom.mjs';

function dispatchDragStart(window, target) {
  const event = new window.Event('dragstart', { bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
}

test('onDragStartCapture allows selected text (including link text) and blocks unselected elements', async () => {
  const { restore, document, window } = installTestDom(null, {
    html: '<!doctype html><html><body><div id="root"></div></body></html>',
    jsdom: { url: 'https://mixdog.test/' },
    expose: ['Element', 'HTMLElement', 'Node', 'Event', 'Range'],
  });
  try {
    const { createRoot } = await import('react-dom/client');
    const { allowSelectedTextDragStart } = await import('./conversation-support.tsx');
    const root = createRoot(document.getElementById('root'));
    try {
      await act(async () => {
        root.render(
          React.createElement(
            'div',
            { className: 'transcript', onDragStartCapture: allowSelectedTextDragStart },
            React.createElement(
              'div',
              { className: 'message-body' },
              React.createElement('p', { id: 'p1' }, 'hello world'),
              React.createElement(
                'p',
                { id: 'p2' },
                React.createElement('a', { id: 'link', href: 'https://example.com' }, 'link text'),
                React.createElement('img', { id: 'img', src: 'x.png', alt: '' })
              ),
              React.createElement('textarea', { id: 'edit', defaultValue: 'inside' })
            )
          )
        );
      });

      const p1 = document.getElementById('p1');
      const p1Text = p1.firstChild;
      const link = document.getElementById('link');
      const linkText = link.firstChild;
      const img = document.getElementById('img');
      const edit = document.getElementById('edit');
      const selection = window.getSelection();

      // No selection: dragging text, link, or image is blocked.
      selection.removeAllRanges();
      for (const target of [p1, link, img]) {
        assert.equal(dispatchDragStart(window, target).defaultPrevented, true);
      }

      // Editable controls inside the transcript keep native drag.
      assert.equal(dispatchDragStart(window, edit).defaultPrevented, false);

      // Selected text inside transcript: dragging selected text or its containing element is allowed.
      const range = document.createRange();
      range.setStart(p1Text, 0);
      range.setEnd(p1Text, 5);
      selection.removeAllRanges();
      selection.addRange(range);
      assert.equal(dispatchDragStart(window, p1Text).defaultPrevented, false);
      assert.equal(dispatchDragStart(window, p1).defaultPrevented, false);

      // Unrelated link/image outside the selection stays blocked.
      assert.equal(dispatchDragStart(window, link).defaultPrevented, true);
      assert.equal(dispatchDragStart(window, img).defaultPrevented, true);

      // Selected text inside a link is allowed to drag.
      const linkRange = document.createRange();
      linkRange.setStart(linkText, 0);
      linkRange.setEnd(linkText, 4);
      selection.removeAllRanges();
      selection.addRange(linkRange);
      assert.equal(dispatchDragStart(window, linkText).defaultPrevented, false);
      assert.equal(dispatchDragStart(window, link).defaultPrevented, false);

      // Selecting across p1 and p2 still blocks dragging the img element directly.
      const wideRange = document.createRange();
      wideRange.setStart(p1Text, 0);
      wideRange.setEndAfter(img);
      selection.removeAllRanges();
      selection.addRange(wideRange);
      assert.equal(dispatchDragStart(window, img).defaultPrevented, true);
    } finally {
      await act(async () => root.unmount());
    }
  } finally {
    restore();
  }
});

test('ReplySelectionMenu handles native drag, prevented drag, and side-chat input drag cleanly', async () => {
  const { restore, document, window } = installTestDom(null, {
    html: '<!doctype html><html><body><div id="root"></div></body></html>',
    jsdom: { url: 'https://mixdog.test/' },
    expose: ['Element', 'HTMLElement', 'Node', 'Event', 'Range'],
  });
  try {
    const { createRoot } = await import('react-dom/client');
    const { allowSelectedTextDragStart } = await import('./conversation-support.tsx');
    const { ReplySelectionMenu } = await import('./ReplySelectionMenu.tsx');
    const rootEl = document.getElementById('root');
    const viewportRef = { current: null };

    const rect = { left: 10, top: 20, right: 120, bottom: 40, width: 110, height: 20 };
    const origGetClientRects = window.Range.prototype.getClientRects;
    window.Range.prototype.getClientRects = () => [rect];
    const origViewportRect = window.HTMLElement.prototype.getBoundingClientRect;
    window.HTMLElement.prototype.getBoundingClientRect = () => ({
      left: 0,
      top: 0,
      right: 500,
      bottom: 500,
      width: 500,
      height: 500,
    });

    const root = createRoot(rootEl);
    try {
      await act(async () => {
        root.render(
          React.createElement(
            'div',
            {
              className: 'transcript',
              onDragStartCapture: allowSelectedTextDragStart,
              ref: (el) => {
                viewportRef.current = el;
              },
            },
            React.createElement(
              'div',
              { className: 'message assistant' },
              React.createElement(
                'div',
                { className: 'message-body' },
                React.createElement('p', { id: 'reply-p' }, 'draggable reply text'),
                React.createElement('img', { id: 'reply-img', src: 'x.png', alt: '' })
              )
            ),
            React.createElement(ReplySelectionMenu, { viewport: viewportRef, sessionId: 's1', sideChat: true })
          )
        );
      });

      const replyP = document.getElementById('reply-p');
      const textNode = replyP.firstChild;
      const img = document.getElementById('reply-img');
      const selection = window.getSelection();

      // 1. A prevented drag on an unselected image does NOT leave nativeDrag stuck for keyboard selections.
      selection.removeAllRanges();
      await act(async () => {
        const prevented = dispatchDragStart(window, img);
        assert.equal(prevented.defaultPrevented, true);
      });

      const range1 = document.createRange();
      range1.setStart(textNode, 0);
      range1.setEnd(textNode, 9);
      selection.removeAllRanges();
      selection.addRange(range1);
      await act(async () => {
        document.dispatchEvent(new window.Event('selectionchange'));
      });
      assert.ok(document.querySelector('.reply-selection-menu'), 'keyboard selection still opens menu after prevented drag');

      // 2. Allowed native drag of selected text hides the menu across pointercancel/dragstart and stays hidden on dragend.
      await act(async () => {
        const down = new window.Event('pointerdown', { bubbles: true });
        Object.defineProperty(down, 'pointerType', { value: 'mouse' });
        replyP.dispatchEvent(down);
        replyP.dispatchEvent(new window.Event('pointercancel', { bubbles: true }));
        const allowed = dispatchDragStart(window, textNode);
        assert.equal(allowed.defaultPrevented, false);
        document.dispatchEvent(new window.Event('selectionchange'));
      });
      assert.equal(document.querySelector('.reply-selection-menu'), null, 'menu stays hidden during native drag');

      await act(async () => {
        document.dispatchEvent(new window.Event('dragend', { bubbles: true }));
      });
      assert.equal(document.querySelector('.reply-selection-menu'), null, 'menu does not pop back on dragend');

      // 3. Selecting a brand-new range opens the menu again.
      const range2 = document.createRange();
      range2.setStart(textNode, 10);
      range2.setEnd(textNode, 15);
      selection.removeAllRanges();
      selection.addRange(range2);
      await act(async () => {
        document.dispatchEvent(new window.Event('selectionchange'));
      });
      const menuEl = document.querySelector('.reply-selection-menu');
      assert.ok(menuEl, 'menu opens on a fresh selection after dragend');

      // 4. Opening side-chat input and dragging text inside it does NOT dismiss the side-chat input.
      const buttons = [...menuEl.querySelectorAll('button')];
      const sideChatBtn = buttons[1];
      assert.ok(sideChatBtn, 'side-chat button present');
      await act(async () => {
        sideChatBtn.click();
      });
      const input = document.querySelector('.reply-selection-menu input');
      assert.ok(input, 'side-chat input mounted');
      await act(async () => {
        dispatchDragStart(window, input);
      });
      assert.ok(document.querySelector('.reply-selection-menu input'), 'side-chat input stays mounted when dragging inside it');
    } finally {
      window.Range.prototype.getClientRects = origGetClientRects;
      window.HTMLElement.prototype.getBoundingClientRect = origViewportRect;
      await act(async () => root.unmount());
    }
  } finally {
    restore();
  }
});

test('attachTranscriptSelectionDrag skips selection-drag for plain press inside live selection but keeps Shift+drag', async () => {
  const { restore, document, window } = installTestDom(null, {
    html: '<!doctype html><html><body><div class="transcript-shell"><div class="transcript"><div class="transcript-virtual-row" data-index="0"><p id="p1">selected phrase</p></div></div></div></body></html>',
    jsdom: { url: 'https://mixdog.test/' },
    expose: ['Element', 'HTMLElement', 'Node', 'Event', 'Range'],
  });
  try {
    const { attachTranscriptSelectionDrag } = await import('./transcript-selection-drag.ts');
    const transcript = document.querySelector('.transcript');
    const row = transcript.querySelector('.transcript-virtual-row');
    const p1 = document.getElementById('p1');
    const textNode = p1.firstChild;
    const origGetClientRects = window.Range.prototype.getClientRects;
    const origRaf = window.requestAnimationFrame;
    const origCaf = window.cancelAnimationFrame;
    const frames = [];
    window.requestAnimationFrame = (cb) => {
      frames.push(cb);
      return frames.length;
    };
    window.cancelAnimationFrame = () => {};
    const flushFrames = () => {
      while (frames.length > 0) frames.shift()(0);
    };
    window.Range.prototype.getClientRects = () => [{ left: 20, top: 20, right: 140, bottom: 40, width: 120, height: 20 }];
    transcript.getBoundingClientRect = () => ({ left: 0, top: 0, right: 400, bottom: 300, width: 400, height: 300 });
    Object.defineProperty(transcript, 'clientWidth', { value: 400, configurable: true });
    Object.defineProperty(transcript, 'clientHeight', { value: 300, configurable: true });
    row.getBoundingClientRect = () => ({ left: 10, top: 10, right: 390, bottom: 50, width: 380, height: 40 });
    const detach = attachTranscriptSelectionDrag({
      root: transcript,
      rowKeyAt: (index) => (index === 0 ? 'row-0' : undefined),
      setPin: () => {},
      onAutoScroll: () => {},
    });
    try {
      const range = document.createRange();
      range.setStart(textNode, 0);
      range.setEnd(textNode, 8);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      document.dispatchEvent(new window.Event('selectionchange'));

      let extended = false;
      selection.extend = () => {
        extended = true;
      };

      // Plain press inside the live selection + move beyond slop: stays out of selection-drag mode.
      const down = new window.Event('pointerdown', { bubbles: true });
      Object.defineProperty(down, 'button', { value: 0 });
      Object.defineProperty(down, 'pointerType', { value: 'mouse' });
      Object.defineProperty(down, 'clientX', { value: 50 });
      Object.defineProperty(down, 'clientY', { value: 30 });
      p1.dispatchEvent(down);

      const move = new window.Event('pointermove', { bubbles: true });
      Object.defineProperty(move, 'buttons', { value: 1 });
      Object.defineProperty(move, 'clientX', { value: 50 });
      Object.defineProperty(move, 'clientY', { value: -40 });
      document.dispatchEvent(move);
      flushFrames();

      assert.equal(transcript.dataset.transcriptSelectionRoot, undefined, 'plain press inside live selection does not mark selection root');
      assert.equal(document.documentElement.dataset.transcriptSelecting, undefined, 'plain press inside live selection does not start selecting');
      assert.equal(extended, false, 'selection is not extended during native drag');

      // Shift+press inside the live selection + move beyond slop: DOES enter selection-drag mode.
      const shiftDown = new window.Event('pointerdown', { bubbles: true });
      Object.defineProperty(shiftDown, 'button', { value: 0 });
      Object.defineProperty(shiftDown, 'shiftKey', { value: true });
      Object.defineProperty(shiftDown, 'pointerType', { value: 'mouse' });
      Object.defineProperty(shiftDown, 'clientX', { value: 50 });
      Object.defineProperty(shiftDown, 'clientY', { value: 30 });
      p1.dispatchEvent(shiftDown);

      const shiftMove = new window.Event('pointermove', { bubbles: true });
      Object.defineProperty(shiftMove, 'buttons', { value: 1 });
      Object.defineProperty(shiftMove, 'clientX', { value: 50 });
      Object.defineProperty(shiftMove, 'clientY', { value: 80 });
      document.dispatchEvent(shiftMove);

      assert.equal(transcript.dataset.transcriptSelectionRoot, 'true', 'Shift+drag inside live selection arms selection-drag mode');
      assert.equal(document.documentElement.dataset.transcriptSelecting, 'true');

      // A non-prevented dragstart immediately cancels selection-drag mode.
      dispatchDragStart(window, p1);
      assert.equal(transcript.dataset.transcriptSelectionRoot, undefined, 'non-prevented dragstart cancels active selection-drag mode');
    } finally {
      window.requestAnimationFrame = origRaf;
      window.cancelAnimationFrame = origCaf;
      window.Range.prototype.getClientRects = origGetClientRects;
      detach();
    }
  } finally {
    restore();
  }
});
