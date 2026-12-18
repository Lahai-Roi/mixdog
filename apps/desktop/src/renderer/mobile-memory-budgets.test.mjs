import assert from 'node:assert/strict';
import test from 'node:test';
import { installTestDom } from './test-support/test-dom.mjs';

const PHONE_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36';

function setupSurface(
  t,
  {
    userAgent = PHONE_UA,
    platform = 'Linux armv8l',
    maxTouchPoints = 5,
    innerWidth = 412,
    coarsePointer = true,
    mobileTabsAttr = false,
  } = {}
) {
  const dom = installTestDom(t, {
    html: `<!doctype html><html${mobileTabsAttr ? ' data-mixdog-mobile-tabs' : ''}><body></body></html>`,
    expose: ['navigator', 'Event'],
    globals: { navigator: { userAgent, platform, maxTouchPoints } },
    actEnvironment: false,
  });
  Object.defineProperty(dom.window, 'innerWidth', { configurable: true, value: innerWidth });
  dom.window.matchMedia = (query) => ({
    matches: coarsePointer && query === '(pointer: coarse)',
    addEventListener() {},
    removeEventListener() {},
  });
  dom.window.mixdogRemoteServer = 'https://relay.mixdog.test';
  return dom;
}

function withSurface(options, fn) {
  const dom = setupSurface(null, options);
  try {
    return fn(dom);
  } finally {
    dom.restore();
  }
}

function setupMobileSurface(t) {
  return setupSurface(t, { mobileTabsAttr: true });
}

test('isMobileBudgetSurface detects phones, wide tablets, and native mobile apps while excluding Electron and desktop browsers', async () => {
  const { isMobileBudgetSurface } = await import('./mobile-surface.ts');

  // Electron desktop always returns false even if marker attribute exists.
  withSurface(
    {
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Electron/43.0.0 Chrome/134.0.0.0',
      platform: 'Win32',
      maxTouchPoints: 0,
      innerWidth: 1280,
      coarsePointer: false,
      mobileTabsAttr: true,
    },
    () => {
      assert.equal(isMobileBudgetSurface(), false);
    }
  );

  // Regular desktop browser & touch laptop (coarsePointer: false) return false.
  withSurface(
    {
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
      platform: 'Win32',
      maxTouchPoints: 10,
      innerWidth: 1440,
      coarsePointer: false,
    },
    () => {
      assert.equal(isMobileBudgetSurface(), false);
    }
  );

  // Wide iPad / iPadOS (1024px) returns true.
  withSurface(
    {
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15',
      platform: 'MacIntel',
      maxTouchPoints: 5,
      innerWidth: 1024,
      coarsePointer: true,
    },
    () => {
      assert.equal(isMobileBudgetSurface(), true);
    }
  );

  // Wide Android tablet (900px, no Mobile token) returns true.
  withSurface(
    {
      userAgent: 'Mozilla/5.0 (Linux; Android 14; SM-X710) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
      platform: 'Linux armv8l',
      maxTouchPoints: 5,
      innerWidth: 900,
      coarsePointer: true,
    },
    () => {
      assert.equal(isMobileBudgetSurface(), true);
    }
  );

  // Installed native mobile app (MixdogApp/1) returns true even on wide viewports.
  withSurface(
    {
      userAgent: 'Mozilla/5.0 MixdogApp/1.5.7 Chrome/131.0.0.0',
      platform: 'Linux armv8l',
      maxTouchPoints: 5,
      innerWidth: 1024,
      coarsePointer: true,
    },
    () => {
      assert.equal(isMobileBudgetSurface(), true);
    }
  );
});

test('dynamic cache limits on SessionLaneStore and SessionSnapshotCache respond to surface changes after construction', async (t) => {
  // Construct caches BEFORE setting mobile DOM so module/instance load doesn't freeze desktop limits.
  const [{ createSessionSnapshotCache }, { createSessionLaneStore }] = await Promise.all([
    import('./app-session-snapshots.ts'),
    import('./session-lane-store.ts'),
  ]);
  const snapshots = createSessionSnapshotCache({ registerBudget: false });
  const lanes = createSessionLaneStore({ decorator: { decorate: (s) => s, clear() {} } });
  t.after(() => {
    snapshots.dispose();
    lanes.clear();
  });

  setupMobileSurface(t);
  snapshots.remember({ sessionId: 'a', items: [] });
  snapshots.remember({ sessionId: 'b', items: [] });
  snapshots.remember({ sessionId: 'c', items: [] });
  assert.equal(snapshots.get('a'), null, 'snapshot cache enforces mobile cap 2 dynamically');
  assert.ok(snapshots.get('b'));
  assert.ok(snapshots.get('c'));

  for (let i = 0; i < 6; i += 1) {
    lanes.apply({ sessionId: `dyn-${i}`, snapshot: { sessionId: `dyn-${i}`, items: [] }, frameSource: 'live' });
  }
  assert.equal(lanes.stats().entries, 4, 'lane store enforces mobile cap 4 dynamically');
});

test('renderer cache budget and terminal scrollback scale down on mobile while keeping desktop defaults', async (t) => {
  const {
    MOBILE_RENDERER_CACHE_BUDGET_CHARS,
    RENDERER_CACHE_BUDGET_CHARS,
    enforceRendererCacheBudget,
    registerBudgetedCache,
    rendererCacheBudgetChars,
  } = await import('./renderer-cache-budget.ts');
  const {
    DEFAULT_TERMINAL_SCROLLBACK,
    MOBILE_DEFAULT_TERMINAL_SCROLLBACK,
    getTerminalScrollback,
    setTerminalScrollback,
  } = await import('./terminal-scrollback-preference.ts');

  assert.equal(rendererCacheBudgetChars(), RENDERER_CACHE_BUDGET_CHARS);

  setupMobileSurface(t);
  assert.equal(rendererCacheBudgetChars(), MOBILE_RENDERER_CACHE_BUDGET_CHARS);
  assert.equal(MOBILE_RENDERER_CACHE_BUDGET_CHARS, 6 * 1024 * 1024);

  let chars = 8 * 1024 * 1024;
  const unregister = registerBudgetedCache({
    name: 'mobile-budget-probe',
    chars: () => chars,
    trim: (target) => {
      chars = Math.min(chars, target);
    },
  });
  t.after(unregister);
  assert.equal(enforceRendererCacheBudget(), MOBILE_RENDERER_CACHE_BUDGET_CHARS);
  assert.equal(chars, MOBILE_RENDERER_CACHE_BUDGET_CHARS);

  // Scrollback defaults to 2,000 on mobile unless user saved an explicit value.
  assert.equal(DEFAULT_TERMINAL_SCROLLBACK, 10_000);
  assert.equal(MOBILE_DEFAULT_TERMINAL_SCROLLBACK, 2_000);
  assert.equal(getTerminalScrollback(), 2_000);
  assert.equal(setTerminalScrollback(50_000), true);
  assert.equal(getTerminalScrollback(), 50_000);
});

test('mobile scales down session lane cache, hidden row budget, snapshots, image previews, markdown ASTs, file blobs, and chat history', async (t) => {
  setupMobileSurface(t);
  const [
    { createSessionSnapshotCache },
    { createImagePreviewStore, memoryPreviewBackend, MOBILE_HOT_LIMIT },
    { createSessionLaneStore, hiddenSessionRowBudget, MOBILE_HIDDEN_SESSION_ROW_BUDGET },
    { parseStreamingMarkdownAst, readCachedStreamingMarkdownAst, MOBILE_HIDDEN_WORKER_RECLAIM_MS },
    { createChatHostApi },
    { createChatApi, foldTranscript },
    { createCapabilityLane },
    { coreErrorForWindow },
    { routeService },
    { createRemotePreviewApi },
  ] = await Promise.all([
    import('./app-session-snapshots.ts'),
    import('./image-preview-store.ts'),
    import('./session-lane-store.ts'),
    import('./markdown-worker-client.ts'),
    import('./remote-chat-host.ts'),
    import('./remote-protocol-chat.ts'),
    import('../main/protocol/capability-route.ts'),
    import('../main/protocol/core-error.ts'),
    import('../main/protocol/service-route.ts'),
    import('./remote-file-preview.ts'),
  ]);
  const { mergeToolRows, rowOf } = await import('../../../../packages/protocol-client/src/rows.ts');

  // 1. Session snapshots: max 2 entries on mobile.
  const snapshots = createSessionSnapshotCache({ registerBudget: false });
  t.after(() => snapshots.dispose());
  snapshots.remember({ sessionId: 's1', items: [] });
  snapshots.remember({ sessionId: 's2', items: [] });
  snapshots.remember({ sessionId: 's3', items: [] });
  assert.equal(snapshots.get('s1'), null);
  assert.ok(snapshots.get('s2'));
  assert.ok(snapshots.get('s3'));

  // 2. Image preview store: max 24 hot entries on mobile.
  const previews = createImagePreviewStore(memoryPreviewBackend());
  for (let i = 0; i < MOBILE_HOT_LIMIT + 3; i += 1) {
    await previews.put(`s|k-${i}`, 's', `data:image/webp;base64,${i}`);
  }
  assert.equal(previews.peek('s|k-0'), undefined);
  assert.equal(previews.peek('s|k-2'), undefined);
  assert.ok(previews.peek(`s|k-${MOBILE_HOT_LIMIT + 2}`));

  // 3. Session lane store: max 16 entries, 4 inactive lanes, 128 hidden row budget.
  assert.equal(hiddenSessionRowBudget(), MOBILE_HIDDEN_SESSION_ROW_BUDGET);
  assert.equal(MOBILE_HIDDEN_SESSION_ROW_BUDGET, 128);
  const lanes = createSessionLaneStore({ decorator: { decorate: (s) => s, clear() {} } });
  t.after(() => lanes.clear());
  for (let i = 0; i < 6; i += 1) {
    lanes.apply({ sessionId: `inactive-${i}`, snapshot: { sessionId: `inactive-${i}`, items: [] }, frameSource: 'live' });
  }
  assert.equal(lanes.stats().entries, 4, 'MAX_INACTIVE_LANES caps inactive lanes to 4 on mobile');
  assert.equal(lanes.get('inactive-0'), null);
  assert.ok(lanes.get('inactive-5'));

  // 4. Markdown AST cache: max 128 entries and 2s hidden worker reclaim.
  assert.equal(MOBILE_HIDDEN_WORKER_RECLAIM_MS, 2_000);
  const mdTexts = Array.from({ length: 130 }, (_, i) => `**mobile md ${i}**`);
  for (const text of mdTexts) await parseStreamingMarkdownAst(text);
  assert.equal(readCachedStreamingMarkdownAst(mdTexts[0]), null);
  assert.equal(readCachedStreamingMarkdownAst(mdTexts[1]), null);
  assert.ok(readCachedStreamingMarkdownAst(mdTexts[129]));

  // 5. Remote file preview blob cache: max 16 entries on mobile.
  const origCreate = globalThis.URL.createObjectURL;
  const origRevoke = globalThis.URL.revokeObjectURL;
  let seq = 0;
  globalThis.URL.createObjectURL = () => `blob:mobile/${++seq}`;
  globalThis.URL.revokeObjectURL = () => {};
  t.after(() => {
    globalThis.URL.createObjectURL = origCreate;
    globalThis.URL.revokeObjectURL = origRevoke;
  });
  const previewApi = createRemotePreviewApi(async (method, params) => {
    if (method === 'previewProjectFile') return { kind: 'video', mime: 'video/mp4', mtimeMs: 1, size: 4 };
    return { data: Buffer.from('test').toString('base64'), mime: 'video/mp4', offset: params[3], size: 4, mtimeMs: 1 };
  });
  for (let i = 0; i < 18; i += 1) {
    await previewApi.previewProjectFile('p', `file-${i}.mp4`);
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
  // file-0 was evicted past 16, so reading it again creates a new blob URL (#19).
  const refetched = await previewApi.previewProjectFile('p', 'file-0.mp4');
  assert.equal(refetched.url, 'blob:mobile/19');

  // 6. Remote chat host heldHistory: max 3 sessions / 150 rows on mobile.
  const raw = {
    call: async (method, params) => {
      if (method === 'thread/items/list') {
        const count = params.threadId === 'big' ? 320 : 5;
        return {
          data: Array.from({ length: count }, (_, idx) =>
            idx % 2 === 1
              ? {
                  type: 'toolCall',
                  id: `${params.threadId}-r${idx}`,
                  name: 'bash',
                  input: { command: 'echo hi' },
                  output: 'ok',
                  meta: { status: 'completed', at: 1 },
                }
              : {
                  type: 'userMessage',
                  id: `${params.threadId}-r${idx}`,
                  content: [{ type: 'text', text: 'hi' }],
                  meta: {},
                }
          ),
          hasOlder: false,
          hasNewer: false,
        };
      }
      if (method === 'thread/items/read') return { items: [] };
      return {};
    },
    resumeThread: async () => ({}),
    unsubscribeThread: async () => {},
    server: { connection: { device: 'phone' } },
  };
  let activeSession = 's1';
  const protocol = {
    call: (m, p) => raw.call(m, p),
    snapshot: () => ({ entries: [] }),
    noteUserInput() {},
    respond() {},
    pendingServerRequests: () => [],
  };
  const shared = {
    routeService,
    lane: createCapabilityLane({ protocol }),
    coreErrorForWindow,
    normalizedProviderModels: (r) => r,
    sessionStateOf: () => ({ items: [] }),
    whenFolded: (_id, resume) => resume().then(() => undefined),
    whenSettled: async () => undefined,
    approvalRequestId: (id) => id,
    transcript: foldTranscript(raw),
    foldRows: (items) => mergeToolRows(items.map((item) => rowOf(item)).filter(Boolean)),
  };
  const hostApi = createChatHostApi(raw, shared, createChatApi(raw, shared, {}), {
    remoteSession: () => ({ sessionId: activeSession }),
  });
  for (const id of ['s1', 's2', 's3', 's4']) {
    activeSession = id;
    await hostApi.readTranscriptHistory(id, { before: 'anchor', limit: 5 });
  }
  await hostApi.readTranscriptHistory('big', { before: 'anchor', limit: 320 });
  // 's1' and 's2' were evicted (only 3 sessions kept: s3, s4, big), and 'big' kept at most 150 rows.
  let reads = 0;
  raw.call = async (method, params) => {
    if (method === 'thread/items/read') reads += 1;
    return {
      items: [
        {
          type: 'toolCall',
          id: params?.itemIds?.[0] ?? 'x',
          name: 'bash',
          input: { command: 'echo hi' },
          output: 'ok',
          meta: { status: 'completed', at: 1 },
        },
      ],
    };
  };
  await hostApi.readTranscriptItem('s1', 's1-r1');
  assert.equal(reads, 1, 's1 was evicted past 3-session cap');
  await hostApi.readTranscriptItem('s2', 's2-r1');
  assert.equal(reads, 2, 's2 was evicted past 3-session cap');
  await hostApi.readTranscriptItem('s3', 's3-r1');
  assert.equal(reads, 2, 's3 stayed cached within 3-session cap');
  await hostApi.readTranscriptItem('big', 'big-r1');
  assert.equal(reads, 3, 'oldest row in big was evicted past 150-row cap');
  await hostApi.readTranscriptItem('big', 'big-r319');
  assert.equal(reads, 3, 'newest row in big stayed cached');
});
