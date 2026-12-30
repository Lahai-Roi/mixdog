// Follow at the end of a running turn, in a real browser: it holds through everything the page does to the transcript
// (text streaming, tool rows growing and folding, rows leaving the top of the window, the pane's width and height
// changing, at fractional display scales too) and lets go only when the reader scrolls; a click on the text does not,
// and a selection holds it, writing no end under the selected text; a selection that collapses above the end leaves
// the view there with follow off. Off the end, a long paste the reader folds or unfolds stays under the pointer.
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from './test-support/cached-build.mjs';
import { pageAssets } from './test-support/page-assets.mjs';
import { pageHearsReplyStyle } from './test-support/reply-style.mjs';
import { installVirtualClock, VIRTUAL_CLOCK_ARGS, wheelUnderVirtualClock } from './test-support/virtual-clock.mjs';
import puppeteer from 'puppeteer-core';
import { openWarmPage } from './test-support/warm-pages.mjs';
import { launchPuppeteerBrowser } from './test-support/browser-launch.mjs';

const HARNESS = `
  import { useRef, useSyncExternalStore } from 'react';
  import { createRoot } from 'react-dom/client';
  import { flushSync } from 'react-dom';
  import { TurnChangesContext } from './TurnChangesCard';
  import { TranscriptList } from './TranscriptList';
  import { resetTurnChangesCache } from './turn-changes-model';
  import { resetTurnPreviews, runningTurnKeyOf } from './turn-preview-model';
  import { trailingTurnRuns, useConversationLinkSurfaces } from './use-conversation-link-surfaces';
  import { useConversationRowRenderer } from './use-conversation-row-renderer';
  import { useTranscriptRows } from './use-conversation-rows';
  import { useTranscriptFollow } from './use-transcript-follow';
  import { SteerContext } from './steer-actions';
  import { registerSentAttachments } from './attachment-menu';
  import { ConversationFindQueryContext } from './conversation-find-hint';
  import { setScrollJumpLogEnabled } from './transcript-scroll-jump-log';

  const releases = [];
  const diagnostics = [];
  window.mixdogDesktop = {
    invokeCapability: async () => ({ value: null }),
    perfLog(line) { if (line.startsWith('transcript-follow-release')) releases.push(line); },
    rendererDiagnostic(record) { diagnostics.push(record); },
  };
  const steer = { actions: { sendNow() {}, cancel() {}, retry() {} }, draft: { current: null }, canSendNow: true };
  const noop = () => {};
  let state = { items: [], busy: false };
  const listeners = new Set();
  const store = {
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    get: () => state,
  };
  const root = createRoot(document.getElementById('root'));
  const pane = { follow: null };

  function Shell({ sessionId }) {
    const { items, busy, liveItem = null, activityAt = 0, query = '' } = useSyncExternalStore(store.subscribe, store.get);
    const viewport = useRef(null), content = useRef(null);
    const scrollToEndRef = useRef(noop), setAnchorBottomRef = useRef(noop);
    const follow = useTranscriptFollow({ viewport, content, sessionKey: sessionId, scrollToEndRef, setAnchorBottomRef });
    pane.follow = follow;
    const { transcriptRows, settledTurnKeys, turnPastEnd, pastLastEnd } = useTranscriptRows({
      identity: sessionId, sessionKey: sessionId, settledItems: items, settledRowItems: items, failedTurnKeys: [],
      precomputedTurnKeys: null, pendingItems: [], steerItems: [], liveItem, busy, commandBusy: false,
      commandActivityVisible: activityAt > 0, commandActivityStartedAt: activityAt, optimisticActivityStartedAt: 0,
    });
    const links = useConversationLinkSurfaces({}, {
      turnChangesSessionId: sessionId, turnChangesBusy: busy,
      turnChangesRunning: trailingTurnRuns(busy, 0, pastLastEnd),
      runningTurnKey: trailingTurnRuns(busy, 0, turnPastEnd)
        ? runningTurnKeyOf(items, settledTurnKeys, settledTurnKeys.at(-1) ?? '') : '',
    });
    const { renderTranscriptRow } = useConversationRowRenderer({
      snapshot: { sessionId, busy }, disclosureScope: sessionId, readOnly: false,
      transitioning: false, onOpenSettings: noop, settledItems: items, settledTurnKeys, optimisticActivityStartedAt: 0,
      submit: async () => true, questionCard: null, agentMode: false,
    });
    return <SteerContext.Provider value={steer}><TurnChangesContext.Provider value={links.turnChangesSurface}>
      <ConversationFindQueryContext.Provider value={query}>
      <section className="conversation"><div className="transcript-shell">
        <div className="transcript" ref={viewport} role="log" tabIndex={0} onScroll={follow.handleScroll}
          onWheel={follow.handleWheel} onPointerDown={follow.handlePointerDown}
          onPointerUp={follow.handlePointerUp} onPointerCancel={follow.handlePointerUp}
          onKeyDown={follow.handleKeyDown}>
          <div className="thread">
            <TranscriptList sessionKey={sessionId} rows={transcriptRows} viewport={viewport} content={content}
              shouldAnchorBottom={follow.following}
              scrollToEndRef={scrollToEndRef} setAnchorBottomRef={setAnchorBottomRef}
              markProgrammaticScroll={follow.markProgrammaticScroll} hasScrollGesture={follow.hasScrollGesture}
              hasTouchScroll={follow.holdsScrollCorrections} touchHoldsCorrections={follow.touchHoldsCorrections}
              onSelectionAutoScroll={follow.handleSelectionAutoScroll} onSelectionHold={follow.handleSelectionHold}
              onFollowYield={follow.pause}
              renderRow={renderTranscriptRow} />
          </div>
        </div>
      </div></section>
    </ConversationFindQueryContext.Provider></TurnChangesContext.Provider></SteerContext.Provider>;
  }

  const frame = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const sample = () => {
    const view = document.querySelector('.transcript');
    const selection = document.getSelection();
    const viewRect = view.getBoundingClientRect();
    let visibleRow = null;
    for (const row of view.querySelectorAll('.transcript-virtual-row')) {
      const box = row.getBoundingClientRect();
      if (box.bottom > viewRect.top + 4 && box.top < viewRect.bottom - 4) {
        visibleRow = { key: row.dataset.timelineKey, top: Math.round(box.top - viewRect.top) };
        break;
      }
    }
    return {
      following: pane.follow.following && pane.follow.followingRef.current,
      // Follow not let go of by the reader, though a held selection may keep the end unwritten meanwhile.
      armed: pane.follow.followingRef.current,
      jump: pane.follow.showJump,
      gap: Math.round(view.scrollHeight - view.clientHeight - view.scrollTop),
      scrollTop: Math.round(view.scrollTop),
      scrollHeight: Math.round(view.scrollHeight),
      visibleRow,
      releases: releases.slice(),
      // Where the selected text stands in the window, or null with nothing selected.
      selected: selection && !selection.isCollapsed ? selection.getRangeAt(0).getBoundingClientRect().top : null,
    };
  };
  // The last paste's "Show more"/"Show less" control: where it, its row and the row under it stand in the view.
  const pasteState = () => {
    const view = document.querySelector('.transcript');
    const control = [...view.querySelectorAll('.message-pasted-toggle')].at(-1);
    const row = control.closest('.transcript-virtual-row');
    const next = row.nextElementSibling?.matches('.transcript-virtual-row') ? row.nextElementSibling : null;
    const viewTop = view.getBoundingClientRect().top;
    const box = control.getBoundingClientRect();
    return {
      label: control.textContent,
      x: box.left + box.width / 2,
      y: box.top + box.height / 2,
      top: box.top - viewTop,
      bottom: box.bottom - viewTop,
      rowBottom: row.getBoundingClientRect().bottom - viewTop,
      next: next ? next.getBoundingClientRect().top - viewTop : null,
      pasted: control.previousElementSibling.getBoundingClientRect().height,
      viewHeight: view.clientHeight,
      exactTop: view.scrollTop,
      firstRow: view.querySelector('.transcript-virtual-row').getBoundingClientRect().top - viewTop,
      // A wheel or touch scroll in progress holds the list's corrections off the offset.
      holding: pane.follow.holdsScrollCorrections(),
      ...sample(),
    };
  };
  const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));
  let watchedClick;
  // Every frame of a change until it settles: follow, and how far the end is.
  const watch = async (count) => {
    const out = [];
    for (let at = 0; at < count; at += 1) { await frame(); out.push(sample()); }
    return out;
  };
  window.fixture = {
    mount(next) {
      resetTurnChangesCache();
      resetTurnPreviews();
      state = next;
      flushSync(() => root.render(<Shell sessionId="s1" />));
      return watch(30);
    },
    step(next, count = 20) {
      state = next;
      for (const listener of listeners) listener();
      return watch(count);
    },
    // The page around the transcript changes: the pane's width, the reserve beside the reading column, its height.
    layout({ width, reserve, height }, count = 20) {
      const host = document.getElementById('root');
      if (width !== undefined) host.style.width = width + 'px';
      if (height !== undefined) host.style.height = height + 'px';
      if (reserve !== undefined) document.querySelector('.transcript').style.paddingRight = reserve + 'px';
      return watch(count);
    },
    // The reader clicks the last header matching \`selector\`: where it stands in the view, before and every frame after.
    async toggle(selector, count = 40, which = -1) {
      const view = document.querySelector('.transcript');
      const header = [...view.querySelectorAll(selector)].at(which);
      const top = () => Math.round(header.getBoundingClientRect().top - view.getBoundingClientRect().top);
      const before = top();
      header.click();
      const frames = [];
      for (let at = 0; at < count; at += 1) {
        await frame();
        frames.push({ top: header.isConnected ? top() : null, ...sample() });
      }
      return { before, frames };
    },
    resume() {
      pane.follow.resume();
      return watch(20);
    },
    sample,
    // The text the message \`id\` sent for its paste \`token\`.
    paste(id, token, text) {
      registerSentAttachments(id, [{ token, kind: 'text', name: 'Pasted text', mimeType: 'text/plain', data: text, paste: true }]);
    },
    pasteState,
    // The reader scrolls the paste's control \`top\` px under the view's top, its row's bottom \`rowBottom\` px under it,
    // or the view \`gap\` px above the end.
    async placePaste({ top, rowBottom, gap }) {
      const view = document.querySelector('.transcript');
      const state = pasteState();
      if (gap !== undefined) view.scrollTop = view.scrollHeight - view.clientHeight - gap;
      else view.scrollTop += top !== undefined ? state.top - top : state.rowBottom - rowBottom;
      await watch(6);
      return pasteState();
    },
    // Where the paste stands as the next click's dispatch ends, before anything paints, then every frame after.
    // Armed in its own call, so the listener stands before the click is sent; clicked() then waits for the frames.
    watchClick(count = 30) {
      watchedClick = new Promise((resolve) => {
        document.addEventListener('click', async () => {
          const frames = [pasteState()];
          for (let at = 0; at < count; at += 1) { await nextFrame(); frames.push(pasteState()); }
          resolve(frames);
        }, { once: true });
      });
    },
    // Whether \`done\` came to hold within \`count\` frames of the page's time.
    async until(done, count) {
      for (let at = 0; !done(); at += 1) {
        if (at === count) return false;
        await nextFrame();
      }
      return true;
    },
    clicked: () => watchedClick,
    // The scroll-jump log switched on or off (the settings switch), and the jump records it wrote since the last read.
    jumpLog(on) { setScrollJumpLogEnabled(on); return watch(2); },
  };
`;

async function buildAssets() {
  const resolveDir = fileURLToPath(new URL('.', import.meta.url));
  const loader = { '.woff': 'dataurl', '.woff2': 'dataurl', '.ttf': 'dataurl', '.svg': 'dataurl' };
  const [bundle, styles] = await Promise.all([
    build({
      stdin: { resolveDir, loader: 'tsx', contents: HARNESS },
      outfile: 'transcript-follow-hold.js',
      bundle: true,
      write: false,
      format: 'iife',
      jsx: 'automatic',
      logLevel: 'error',
      define: { 'process.env.NODE_ENV': '"production"', 'import.meta.url': '"http://localhost/renderer/"' },
      loader,
      plugins: [
        {
          name: 'stubs',
          setup(builder) {
            builder.onResolve({ filter: /\?worker$/ }, (args) => ({ path: args.path, namespace: 'worker-stub' }));
            builder.onLoad({ filter: /.*/, namespace: 'worker-stub' }, () => ({
              contents: 'export default class {};',
              loader: 'js',
            }));
            builder.onResolve({ filter: /.*/ }, (args) =>
              args.kind === 'dynamic-import' && !/^\.\/(markdown-ast|MarkdownBody)$/.test(args.path)
                ? { path: args.path, external: true }
                : null
            );
          },
        },
      ],
    }),
    build({
      stdin: {
        resolveDir,
        loader: 'css',
        contents:
          '@import "./font-faces.css"; @import "./ui/tokens.css"; @import "./styles.css"; @import "./desktop.css";',
      },
      outfile: 'transcript-follow-hold.css',
      bundle: true,
      write: false,
      loader,
    }),
  ]);
  const script = bundle.outputFiles.find((file) => file.path.endsWith('.js')).text;
  const css = [styles.outputFiles[0], ...bundle.outputFiles.filter((file) => file.path.endsWith('.css'))]
    .map((file) => file.text)
    .join('\n');
  return pageAssets(script, css);
}

let assets;
let launched;
/** Input that must land while a motion or a gesture runs is sent with the page's clock held. */
async function openPage(t, { scale = 1 } = {}) {
  assets ??= buildAssets();
  launched ??= launchPuppeteerBrowser(puppeteer, {
    ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }),
    headless: true,
    args: VIRTUAL_CLOCK_ARGS,
  });
  const [installAssets, browser] = await Promise.all([assets, launched]);
  const { page, close } = await openWarmPage(browser);
  await pageHearsReplyStyle(page);
  t.after(close);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.setViewport({ width: 1200, height: 800, deviceScaleFactor: scale });
  await page.setContent('<!doctype html><html><head></head><body><div id="root"></div></body></html>');
  await installVirtualClock(page);
  await installAssets(
    page,
    '#root { position: fixed; left: 0; top: 0; width: 1200px; height: 800px; display: flex; container-type: size; }'
  );
  return { page, errors };
}

test.after(async () => (await launched)?.close());

const body = (n) =>
  `Reply paragraph ${n} with enough words to wrap across a couple of lines, so the rows above have real, uneven heights.`;
const words = (count) => Array.from({ length: count }, (_, at) => `word${at}`).join(' ');
const history = Array.from({ length: 16 }, (_, index) =>
  index % 2
    ? { kind: 'assistant', id: `h${index}`, text: `${body(index)}\n\n${body(index + 100)}`, at: 100 + index }
    : { kind: 'user', id: `h${index}`, text: `Earlier prompt ${index}`, at: 100 + index }
);
const prompt = { kind: 'user', id: 'u1', text: 'Change the files', checkpointId: 'cp', at: 1_000 };
const reply = (id, count, at, streaming = false) => ({
  kind: 'assistant',
  id,
  text: words(count),
  at,
  ...(streaming ? { streaming } : {}),
});
const tool = (id, name, at, done = true) => ({
  kind: 'tool',
  id,
  callId: id,
  name,
  args: name === 'grep' ? { pattern: `p${id}` } : { path: `src/${id}.ts` },
  at,
  ...(done ? { result: 'ok' } : { status: 'running' }),
});
const tools = (prefix, count, at, runningLast = false) =>
  Array.from({ length: count }, (_, index) =>
    tool(`${prefix}${index}`, index % 2 ? 'read' : 'grep', at + index, !(runningLast && index === count - 1))
  );
const running = (head, items, extra = {}) => ({
  items: [...head, prompt, ...items],
  busy: true,
  activityAt: 1_000,
  ...extra,
});

/** The states of a long turn: text paragraphs between tool groups that grow and re-summarise, the window letting go of
 *  the oldest rows as the turn goes on. */
function turn() {
  const states = [];
  const done = [];
  let head = history;
  for (let round = 0; round < 4; round += 1) {
    const at = 2_000 + round * 100;
    for (const count of [10, 40, 90])
      states.push(running(head, done, { liveItem: reply(`r${round}`, count, at, true) }));
    done.push(reply(`r${round}`, 90, at));
    for (let count = 1; count <= 5; count += 1)
      states.push(running(head, [...done, ...tools(`t${round}-`, count, at + 10, true)]));
    done.push(...tools(`t${round}-`, 5, at + 10));
    states.push(running(head, done));
    // The window slides: the oldest exchange leaves its top.
    head = head.slice(2);
    states.push(running(head, done));
  }
  return states;
}

async function mountedAtEnd(t, options) {
  const { page, errors } = await openPage(t, options);
  const mounted = await page.evaluate((s) => window.fixture.mount(s), running(history, [reply('r', 20, 1_100, true)]));
  assert.ok(mounted.at(-1).following, 'mounted at the end, following');
  return { page, errors };
}

/** `released`: the releases traced before these samples. */
function assertHeld(samples, label, released = []) {
  for (const [at, sample] of samples.entries()) {
    assert.deepEqual(sample.releases, released, `${label} frame ${at}: follow was released`);
    assert.ok(sample.following, `${label} frame ${at}: not following`);
  }
  assert.ok(Math.abs(samples.at(-1).gap) <= 1, `${label}: the end is ${samples.at(-1).gap}px below the viewport`);
}

test('follow holds through a long turn: streaming, tool groups growing and folding, the window sliding', async (t) => {
  const { page, errors } = await mountedAtEnd(t);
  for (const [index, state] of turn().entries()) {
    assertHeld(await page.evaluate((s) => window.fixture.step(s), state), `state ${index}`);
  }
  assert.deepEqual(errors, []);
});

test('a selection inside the reply that is still streaming holds follow: the selected words stay put as more stream in, and the jump control says the end is not kept', async (t) => {
  const { page, errors } = await mountedAtEnd(t);
  // The reply streams a second paragraph under a first one it has written.
  const streaming = (count) =>
    running(history, [
      { kind: 'assistant', id: 'r', text: `${body(1)}\n\n${words(count)}`, at: 1_100, streaming: true },
    ]);
  await page.evaluate((s) => window.fixture.step(s), streaming(40));
  // What is sent is written out: all of it revealed. The row grows, and follow moves the text up, until then: a point
  // read earlier would no longer be on the first paragraph.
  await page.waitForFunction(
    (written, last) => {
      const row = [...document.querySelectorAll('.transcript-virtual-row-content[data-tag="AssistantPart"]')].at(-1);
      const first = row?.querySelector('[data-md-unit="p@0"]');
      return first?.textContent === written && row.textContent.endsWith(last);
    },
    { timeout: 10_000, polling: 100 },
    body(1),
    'word39'
  );
  await page.evaluate(() => window.fixture.layout({}, 4));
  // The first words of the streaming reply's first paragraph, in the last row.
  const text = await page.evaluate(() => {
    const row = [...document.querySelectorAll('.transcript-virtual-row-content[data-tag="AssistantPart"]')].at(-1);
    const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT, {
      acceptNode: (node) =>
        /Reply paragraph/.test(node.textContent) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP,
    });
    const range = document.createRange();
    range.selectNodeContents(walker.nextNode());
    const line = range.getClientRects()[0];
    return { x: line.left + 4, y: line.top + line.height / 2 };
  });
  await page.mouse.move(text.x, text.y);
  await page.mouse.down();
  await page.mouse.move(text.x + 160, text.y, { steps: 6 });
  await page.mouse.up();
  const selectedAt = (await page.evaluate(() => window.fixture.sample())).selected;
  assert.notEqual(selectedAt, null, 'the drag selected text of the streaming reply');
  for (const count of [60, 90, 120, 160, 200]) {
    for (const [at, sample] of (await page.evaluate((s) => window.fixture.step(s), streaming(count))).entries()) {
      assert.deepEqual(sample.releases, [], `${count} words, frame ${at}: a selection released follow`);
      assert.ok(sample.armed, `${count} words, frame ${at}: follow was let go of`);
      assert.ok(!sample.following, `${count} words, frame ${at}: follow claims the end is kept under the selection`);
      assert.equal(sample.selected, selectedAt, `${count} words, frame ${at}: the selected words moved`);
    }
  }
  const held = await page.evaluate(() => window.fixture.sample());
  assert.ok(held.gap > 1, 'the reply grew below the held view');
  assert.equal(held.jump, true, 'the jump control shows while the end is not kept');
  await page.evaluate(() => document.getSelection().removeAllRanges());
  // The collapse moves nothing: the view stays above the end with follow off, and the jump control stays.
  const after = await page.evaluate((s) => window.fixture.step(s), streaming(220));
  for (const [at, sample] of after.entries()) {
    assert.equal(sample.scrollTop, held.scrollTop, `after the collapse, frame ${at}: the view moved`);
    assert.ok(!sample.armed && !sample.following, `after the collapse, frame ${at}: follow is on above the end`);
  }
  assert.equal(after.at(-1).jump, true, 'the jump control stays');
  // The reader comes back to the end: follow is taken up again.
  await page.evaluate(() => {
    const view = document.querySelector('.transcript');
    view.scrollTop = view.scrollHeight;
  });
  assertHeld(
    await page.evaluate((s) => window.fixture.step(s), streaming(240)),
    'back at the end',
    after.at(-1).releases
  );
  assert.deepEqual(errors, []);
});

test('a wheel up by the reader still releases follow while the turn streams', async (t) => {
  const { page, errors } = await mountedAtEnd(t);
  await page.evaluate((s) => window.fixture.step(s), turn()[1]);
  await page.mouse.move(600, 300);
  await wheelUnderVirtualClock(page, -240);
  const after = await page.evaluate((s) => window.fixture.step(s), turn()[2]);
  assert.equal(after.at(-1).following, false, 'the wheel let go of the end');
  assert.ok(after.at(-1).gap > 100, 'and the end stays below the viewport');
  assert.deepEqual(errors, []);
});

const PASTE = '[Pasted text #1 +200 lines]';
const pasteText = Array.from({ length: 200 }, (_, at) => `pasted log line ${at}`).join('\n');
const pasteMessage = { kind: 'user', id: 'u-paste', text: `Read this log\n${PASTE}`, at: 1_000 };

/** Mounted with `items` settled and a paste sent, then scrolled off the end by the reader; `query`: the open find bar's. */
async function readingPaste(t, items, { layout, query = '' } = {}) {
  const { page, errors } = await openPage(t);
  await page.evaluate((token, text) => window.fixture.paste('u-paste', token, text), PASTE, pasteText);
  const mounted = await page.evaluate((s) => window.fixture.mount(s), { items, busy: false, query });
  assert.ok(mounted.at(-1).following, 'mounted at the end, following');
  if (layout) await page.evaluate((l) => window.fixture.layout(l), layout);
  await page.mouse.move(600, 150);
  await wheelUnderVirtualClock(page, -240);
  // The reader leaves the end, and the wheel's scroll goes quiet before they go on.
  const quiet = await page.evaluate(() =>
    window.fixture.until(() => {
      const state = window.fixture.pasteState();
      return !state.armed && !state.holding;
    }, 120)
  );
  assert.ok(quiet, 'the wheel let go of the end, and its hold ended');
  return { page, errors };
}

/** The reader clicks the paste's control while it reads `label`: where the paste stood, and every frame after. */
async function clickPaste(page, label) {
  const before = await page.evaluate(() => window.fixture.pasteState());
  assert.equal(before.label, label);
  assert.ok(before.top >= 0 && before.bottom <= before.viewHeight, `the control is in view at ${before.top}`);
  await page.evaluate(() => window.fixture.watchClick());
  await page.mouse.click(before.x, before.y);
  const frames = await page.evaluate(() => window.fixture.clicked());
  assert.notEqual(frames.at(-1).label, label, 'the click toggled the paste');
  return { before, frames, change: frames.at(-1).pasted - before.pasted };
}

test('a paste folded over the room a shorter reply left under the reader puts them at the end, and it is followed', async (t) => {
  const { page, errors } = await readingPaste(t, [...history, pasteMessage, reply('r0', 200, 1_100)]);
  /** What stands empty under the last row. */
  const under = () =>
    page.evaluate(() => {
      const space = document.querySelector('.transcript-virtual-space');
      const last = [...space.querySelectorAll('.transcript-virtual-row')].at(-1);
      return Math.round(space.getBoundingClientRect().bottom - last.getBoundingClientRect().bottom);
    });
  const rest = await under();
  await page.evaluate(() => window.fixture.placePaste({ gap: 60 }));
  await clickPaste(page, 'Show more');
  await page.evaluate(() => window.fixture.placePaste({ gap: 60 }));
  const shorter = [...history, pasteMessage, reply('r0', 30, 1_100)];
  const over = (await page.evaluate((s) => window.fixture.step(s), { items: shorter, busy: false })).at(-1);
  assert.ok(
    !over.armed && over.jump,
    'the reply is shorter by more than lay under the view: the reader is off its end'
  );
  assert.ok((await under()) > rest + 20, 'over room');
  await clickPaste(page, 'Show less');
  const view = await page.evaluate(() => window.fixture.sample());
  assert.deepEqual([view.following, view.gap, view.jump, await under()], [true, 0, false, rest]);
  assert.deepEqual(errors, []);
});

test('reading above a shrinking tail keeps the reader’s visible rows in place instead of clamping upward', async (t) => {
  const { page, errors } = await openPage(t);
  const tallTail = {
    kind: 'assistant',
    id: 'tail-shrink',
    text: Array.from({ length: 60 }, (_, i) => `Tail paragraph ${i} with enough words to take height.`).join('\n\n'),
    at: 2_000,
  };
  await page.evaluate((s) => window.fixture.mount(s), {
    items: [...history, tallTail],
    busy: true,
    liveItem: null,
  });
  await page.mouse.move(600, 150);
  // Wheel up so the last history row sits at the top of the viewport while the tall tail extends well below.
  await page.mouse.wheel({ deltaY: -2_200 });
  await page.waitForFunction(() => !window.fixture.sample().armed);
  await new Promise((resolve) => setTimeout(resolve, 350));
  const before = await page.evaluate(() => {
    const root = document.querySelector('.transcript');
    const viewRect = root.getBoundingClientRect();
    const rows = [...root.querySelectorAll('.transcript-virtual-row')];
    const target = rows.find((el) => {
      const box = el.getBoundingClientRect();
      return (
        !String(el.dataset.timelineKey ?? '').endsWith('tail-shrink') &&
        box.top >= viewRect.top + 10 &&
        box.bottom <= viewRect.bottom
      );
    });
    const tailEl = root.querySelector('.transcript-virtual-row[data-timeline-key$="tail-shrink"]');
    return {
      scrollTop: root.scrollTop,
      gap: root.scrollHeight - root.clientHeight - root.scrollTop,
      tailHeight: tailEl ? tailEl.getBoundingClientRect().height : 0,
      key: target?.dataset.timelineKey ?? '',
      top: target ? target.getBoundingClientRect().top : 0,
    };
  });
  assert.ok(before.scrollTop > 200, 'scrolled partway above the end');
  assert.ok(before.key, 'found a visible history row above the shrinking tail');
  assert.ok(before.tailHeight > 1_000, `expected tall tail (>1000px), got ${before.tailHeight}px`);
  // Shrink the tail below the viewport drastically while the reader is reading above.
  const shortTail = { ...tallTail, text: 'Done.' };
  await page.evaluate((s) => window.fixture.step(s, 15), {
    items: [...history, shortTail],
    busy: false,
    liveItem: null,
  });
  const after = await page.evaluate((key) => {
    const root = document.querySelector('.transcript');
    const target = root.querySelector(`.transcript-virtual-row[data-timeline-key="${key}"]`);
    const tailEl = root.querySelector('.transcript-virtual-row[data-timeline-key$="tail-shrink"]');
    return {
      scrollTop: root.scrollTop,
      scrollHeight: root.scrollHeight,
      clientHeight: root.clientHeight,
      tailHeight: tailEl ? tailEl.getBoundingClientRect().height : 0,
      top: target ? target.getBoundingClientRect().top : null,
      following: window.fixture.sample().armed,
    };
  }, before.key);
  assert.ok(
    before.tailHeight - after.tailHeight > before.gap + 100,
    `tail shrink (${before.tailHeight - after.tailHeight}px) must exceed initial gap (${before.gap}px) to exercise clamp prevention`
  );
  assert.equal(after.following, false, 'follow stays off');
  assert.ok(
    Math.abs(after.scrollTop - before.scrollTop) < 1,
    `scrollTop clamped upward from ${before.scrollTop} to ${after.scrollTop}`
  );
  assert.ok(
    after.top !== null && Math.abs(after.top - before.top) < 1,
    `visible row shifted from ${before.top} to ${after.top}`
  );
  // Reducing viewport height while the reading floor is active trims the floor so no artificial whitespace remains below.
  await page.evaluate(() => window.fixture.layout({ height: 320 }, 15));
  const resized = await page.evaluate(() => {
    const root = document.querySelector('.transcript');
    const space = root.querySelector('.transcript-virtual-space');
    const minHeight = space?.style.minHeight ? Number.parseFloat(space.style.minHeight) : 0;
    return {
      scrollTop: root.scrollTop,
      clientHeight: root.clientHeight,
      minHeight,
    };
  });
  assert.ok(
    resized.minHeight <= resized.scrollTop + resized.clientHeight + 2,
    `shrinking viewport height must trim reading floor minHeight (${resized.minHeight}) to <= scrollTop+clientHeight (${resized.scrollTop + resized.clientHeight})`
  );
  assert.deepEqual(errors, []);
});

test('reading mid-way through a tall row keeps the visible paragraph steady when an earlier block in the same row changes height', async (t) => {
  const { page, errors } = await openPage(t);
  const paragraphs = Array.from(
    { length: 40 },
    (_, i) => `Paragraph ${i}: steady content line for inner block anchoring in a tall assistant reply.`
  ).join('\n\n');
  const tallReply = { kind: 'assistant', id: 'tall-inner', text: paragraphs, at: 2_000 };
  await page.evaluate((s) => window.fixture.mount(s), {
    items: [...history.slice(0, 2), tallReply],
    busy: false,
    liveItem: null,
  });
  await page.mouse.move(600, 150);
  await page.mouse.wheel({ deltaY: -360 });
  await page.waitForFunction(() => !window.fixture.sample().armed);
  await new Promise((resolve) => setTimeout(resolve, 350));
  const before = await page.evaluate(() => {
    const root = document.querySelector('.transcript');
    const viewRect = root.getBoundingClientRect();
    const row = root.querySelector('.transcript-virtual-row[data-timeline-key$="tall-inner"]');
    if (!row) return null;
    const ps = [...row.querySelectorAll('p')];
    const above = ps.find((el) => el.getBoundingClientRect().bottom < viewRect.top - 40);
    const visible = ps.find(
      (el) => el.getBoundingClientRect().top >= viewRect.top + 8 && el.getBoundingClientRect().top < viewRect.top + 180
    );
    if (!above || !visible) return null;
    above.dataset.testAbove = '1';
    visible.dataset.testVisible = '1';
    return {
      text: visible.textContent,
      visibleTop: visible.getBoundingClientRect().top,
      separation: visible.getBoundingClientRect().top - above.getBoundingClientRect().top,
      scrollTop: root.scrollTop,
    };
  });
  assert.ok(before, 'found both an off-screen paragraph above and a visible paragraph inside the same tall-inner row');
  // Grow the off-screen paragraph above the viewport inside the SAME tall row by 240px.
  await page.evaluate(async () => {
    const above = document.querySelector('[data-test-above="1"]');
    above.style.marginBottom = '240px';
    for (let i = 0; i < 10; i += 1) await new Promise((resolve) => requestAnimationFrame(resolve));
  });
  const after = await page.evaluate(() => {
    const above = document.querySelector('[data-test-above="1"]');
    const visible = document.querySelector('[data-test-visible="1"]');
    const root = document.querySelector('.transcript');
    return {
      visibleTop: visible ? visible.getBoundingClientRect().top : null,
      separation: above && visible ? visible.getBoundingClientRect().top - above.getBoundingClientRect().top : 0,
      scrollTop: root.scrollTop,
    };
  });
  assert.ok(
    after.separation - before.separation >= 200,
    `paragraph separation inside tall-inner must grow by ~226px (got ${after.separation - before.separation}px)`
  );
  assert.ok(
    after.visibleTop !== null && Math.abs(after.visibleTop - before.visibleTop) <= 1.5,
    `visible paragraph drifted from ${before.visibleTop} to ${after.visibleTop} (scrollTop ${before.scrollTop} -> ${after.scrollTop})`
  );
  assert.deepEqual(errors, []);
});

test('collapsing a tall final row completely past the reader’s offset drops the reading floor so the viewport never stays blank', async (t) => {
  const { page, errors } = await openPage(t);
  const giantFinal = {
    kind: 'assistant',
    id: 'giant-final',
    text: Array.from({ length: 80 }, (_, i) => `Giant line ${i}: long final assistant content.`).join('\n\n'),
    at: 2_000,
  };
  await page.evaluate((s) => window.fixture.mount(s), {
    items: [...history.slice(0, 2), giantFinal],
    busy: true,
    liveItem: null,
  });
  await page.mouse.move(600, 150);
  await page.mouse.wheel({ deltaY: -220 });
  await page.waitForFunction(() => !window.fixture.sample().armed);
  await new Promise((resolve) => setTimeout(resolve, 350));
  // Replace the giant final row with a 1-line reply so natural content ends far above the previous scrollTop.
  await page.evaluate((s) => window.fixture.step(s, 15), {
    items: [...history.slice(0, 2), { ...giantFinal, text: 'Collapsed.' }],
    busy: false,
    liveItem: null,
  });
  const after = await page.evaluate(() => {
    const root = document.querySelector('.transcript');
    const viewRect = root.getBoundingClientRect();
    const visibleRows = [...root.querySelectorAll('.transcript-virtual-row')].filter((el) => {
      const box = el.getBoundingClientRect();
      return box.bottom > viewRect.top + 4 && box.top < viewRect.bottom - 4;
    });
    return { visibleCount: visibleRows.length, scrollTop: root.scrollTop };
  });
  assert.ok(after.visibleCount > 0, 'viewport must still show real rows rather than blank floor whitespace');
  assert.deepEqual(errors, []);
});
