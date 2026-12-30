import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { ContextBody } from './ContextBody.tsx';
import { preloadMarkdownBody } from './markdown-body-loader.ts';
import { parseStreamingMarkdownAst } from './markdown-worker-client.ts';
import { t } from './i18n.ts';

function installContextDom(context) {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' });
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    act: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(document.getElementById('root'));
  context.after(async () => {
    await act(() => root.unmount());
    globalThis.window = previous.window;
    globalThis.document = previous.document;
    globalThis.HTMLElement = previous.HTMLElement;
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous.act;
    dom.window.close();
  });
  return root;
}

const click = (selector) =>
  act(async () => {
    document.querySelector(selector).click();
  });

const PREVIEW_TEXT = '# PRIVATE_PREVIEW\n\n**Formatted**\n\n- Item\n\n<script>not executable</script>';

async function mountPreviewInspector(context) {
  const root = installContextDom(context);
  const requests = [];
  const inspection = {
    revision: 'first',
    estimatedTokens: 20,
    categories: [{ key: 'system', label: 'System prompt', tokens: 20, count: 1 }],
    entries: [{ id: 'message:0', category: 'system', label: 'Rules', tokens: 20, kind: 'instruction' }],
  };
  const status = {
    sessionId: 'test',
    contextWindow: 100,
    rawContextWindow: 120,
    measurement: { source: 'last_api_request', tokens: 30 },
    inspection,
  };
  const pending = { deferred: false, release: null };
  await Promise.all([parseStreamingMarkdownAst(PREVIEW_TEXT), preloadMarkdownBody()]);
  const request = async (capability, args) => {
    requests.push({ capability, args });
    if (pending.deferred)
      return new Promise((resolve) => {
        pending.release = resolve;
      });
    return { inspection: { preview: { id: 'message:0', text: PREVIEW_TEXT } } };
  };
  const render = () => act(() => root.render(React.createElement(ContextBody, { status, snapshot: {}, request })));
  await render();
  return { inspection, pending, render, requests, status };
}

const openFirstEntry = async () => {
  await click('button[data-context-key="system"]');
  await click('.context-entry-list button');
};

const ENTRY_BUTTON = '.context-entry-list button:not(.context-entry-group-head)';

test('the context inspector requests no preview until an entry is selected', async (context) => {
  const { requests } = await mountPreviewInspector(context);
  assert.equal(document.querySelectorAll('.context-block-map i').length, 100);
  assert.equal(requests.length, 0);
  assert.doesNotMatch(document.body.textContent, /PRIVATE_PREVIEW/);
  await click('button[data-context-key="system"]');
  assert.equal(requests.length, 0);
  await click('.context-entry-list button');
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].args, [{ inspect: true, entryId: 'message:0', revision: 'first' }]);
});

test('a selected entry previews as formatted markdown without executing its html', async (context) => {
  await mountPreviewInspector(context);
  await openFirstEntry();
  assert.equal(document.querySelector('.context-preview-content h1').textContent, 'PRIVATE_PREVIEW');
  assert.equal(document.querySelector('.context-preview-content strong').textContent, 'Formatted');
  assert.equal(document.querySelector('.context-preview-content li').textContent, 'Item');
  assert.equal(document.querySelector('script'), null);
});

test('external agent self-compaction (negative hostInspectionGap) reconciles ContextInspector to reported usage without overflow', async (context) => {
  const root = installContextDom(context);
  const inspection = {
    revision: 'acp-compact',
    estimatedTokens: 1_500_000,
    categories: [
      { key: 'system', label: 'System prompt', tokens: 20_000, count: 1 },
      { key: 'tools', label: 'System tools', tokens: 20_000, count: 2 },
      { key: 'mcp', label: 'MCP tools', tokens: 10_000, count: 1 },
      { key: 'messages', label: 'Messages', tokens: 1_450_000, count: 2 },
    ],
    entries: [
      { id: 'sys:0', category: 'system', label: 'Prompt', tokens: 20_000, kind: 'instruction' },
      { id: 'tool:read', category: 'tools', group: 'active', label: 'read', tokens: 15_000, kind: 'tool' },
      {
        id: 'overhead:0',
        category: 'tools',
        group: 'overhead',
        label: 'Request framing',
        tokens: 5_000,
        kind: 'overhead',
      },
      { id: 'mcp:0', category: 'mcp', group: 'active', label: 'mcp.list', tokens: 10_000, kind: 'tool' },
      {
        id: 'message:0',
        category: 'messages',
        group: 'user',
        label: 'User 1',
        tokens: 450_000,
        kind: 'message',
        role: 'user',
        ordinal: 1,
      },
      {
        id: 'message:1',
        category: 'messages',
        group: 'assistant',
        label: 'Assistant 1',
        tokens: 1_000_000,
        kind: 'message',
        role: 'assistant',
        ordinal: 1,
      },
    ],
  };
  const status = {
    sessionId: 'acp-compacted',
    contextWindow: 1_000_000,
    measurement: { source: 'last_api_request', tokens: 210_000 },
    messages: { semantic: { system: { tokens: 20_000 }, chat: { tokens: 1_450_000 } } },
    request: {
      toolSchemaBreakdown: { code: { tokens: 15_000 }, mcp: { tokens: 10_000 } },
      requestOverheadTokens: 5_000,
    },
    inspection,
  };
  await act(() =>
    root.render(
      React.createElement(ContextBody, { status, snapshot: { provider: 'acp-codex' }, request: async () => ({}) })
    )
  );
  // Header shows 21% usage; inspector must match 21% used / 79% free with zero overflow.
  assert.match(document.querySelector('.context-usage-heading').textContent, /210k \/ 1\.0m · 21%/);
  assert.equal(document.querySelector('[data-context-key="system"] strong').textContent, '20,000');
  assert.equal(
    document.querySelector('[data-context-key="tools"] strong').textContent,
    '15,000',
    'provider HTTP overhead entry is omitted on external agent sessions'
  );
  assert.equal(
    document.querySelector('[data-context-key="tools"] small').textContent,
    t('{{count}} items', { count: 1 })
  );
  assert.equal(document.querySelector('[data-context-key="mcp"] strong').textContent, '10,000');
  assert.equal(document.querySelector('[data-context-key="messages"] strong').textContent, '165,000');
  assert.equal(document.querySelector('.context-mix-row[data-context-key="free"]'), null);
  const map = document.querySelector('.context-block-map');
  assert.doesNotMatch(map.getAttribute('aria-label'), /Estimated content exceeds the context window\./);
  const freeCells = map.querySelectorAll('i[data-context-key="free"]').length;
  assert.ok(freeCells >= 78 && freeCells <= 80, `block map shows ~79% free cells, got ${freeCells}`);
  assert.equal(document.querySelector('[data-context-key="host"]'), null, 'no host row when estimate exceeded used');
  // Opening Tools confirms the overhead entry was stripped.
  await click('button[data-context-key="tools"]');
  assert.doesNotMatch(document.querySelector('.context-entry-list').textContent, /Request framing/);
});

const entryOf = (id, category, group, tokens, more = {}) => ({
  id,
  category,
  group,
  label: id,
  tokens,
  kind: 'instruction',
  ...more,
});
const inspectorFigure = (key) =>
  document.querySelector(`.context-mix-list [data-context-key="${key}"] strong`)?.textContent;
const groupFigures = () =>
  [...document.querySelectorAll('.context-entry-group-head strong')].map((node) => node.textContent);

test('ACP block map paints measured uncategorized usage as occupied rather than free without adding list rows', async (context) => {
  const root = installContextDom(context);
  // Agent reports 300/1000 tokens before local category estimates exist.
  const status = {
    sessionId: 'acp-uncategorized-map',
    contextWindow: 1000,
    measurement: { source: 'last_api_request', tokens: 300 },
    inspection: {
      revision: 'bare',
      estimatedTokens: 0,
      categories: [],
      entries: [],
    },
  };
  await act(() =>
    root.render(
      React.createElement(ContextBody, { status, snapshot: { provider: 'acp-antigravity' }, request: async () => ({}) })
    )
  );
  const cells = [...document.querySelectorAll('.context-block-map i')];
  const usedCells = cells.filter((cell) => cell.dataset.contextKey === 'used');
  const freeCells = cells.filter((cell) => cell.dataset.contextKey === 'free');
  assert.equal(cells.length, 100);
  assert.ok(
    usedCells.length >= 29 && usedCells.length <= 31,
    `30% measured usage occupies ~30 cells, got ${usedCells.length}`
  );
  assert.equal(usedCells.length + freeCells.length, 100);
  assert.equal(
    document.querySelectorAll('.context-mix-list .context-mix-row').length,
    0,
    'no Free space or host list row'
  );
});

test('the measured total wins over larger parts: counts that fit stay, the estimates divide the rest', async (context) => {
  const root = installContextDom(context);
  const inspection = {
    revision: 'fits',
    estimatedTokens: 500,
    categories: [
      { key: 'system', label: 'System messages', tokens: 200, count: 1, tokenSource: 'provider' },
      { key: 'user', label: 'User messages', tokens: 300, count: 2, tokenSource: 'mixed' },
    ],
    entries: [
      entryOf('message:0', 'system', 'instruction', 200),
      entryOf('message:1', 'user', 'user', 40, { tokenSource: 'tokenizer' }),
      entryOf('message:2', 'user', 'reminder', 260),
    ],
  };
  const status = { contextWindow: 1000, measurement: { source: 'last_api_request', tokens: 400 }, inspection };
  await act(() => root.render(React.createElement(ContextBody, { status, snapshot: {}, request: async () => ({}) })));
  assert.deepEqual([inspectorFigure('system'), inspectorFigure('user')], ['200', '200']);
  assert.equal(inspectorFigure('used'), undefined, 'nothing is left unattributed');
  await click('button[data-context-key="user"]');
  assert.deepEqual(groupFigures(), ['160', '40']);
});

async function mountTreeInspector(context) {
  const root = installContextDom(context);
  const requests = [];
  const toolResult = (id, name, ordinal, tokens) => ({
    id,
    category: 'toolResults',
    group: name,
    name,
    label: `${name} · ${ordinal}`,
    tokens,
    kind: 'toolResult',
  });
  const status = {
    sessionId: 'tree',
    contextWindow: 2000,
    measurement: { source: 'last_api_request', tokens: 950 },
    inspection: {
      revision: 'tree',
      estimatedTokens: 950,
      categories: [
        { key: 'system', label: 'System messages', tokens: 100, count: 1 },
        { key: 'user', label: 'User messages', tokens: 50, count: 1 },
        { key: 'assistant', label: 'Assistant messages', tokens: 200, count: 2 },
        { key: 'toolResults', label: 'Tool results', tokens: 600, count: 3 },
        { key: 'tools', label: 'System tools', tokens: 0, count: 0 },
      ],
      entries: [
        toolResult('tool:0', 'read', 1, 300),
        toolResult('tool:1', 'grep', 2, 100),
        toolResult('tool:2', 'read', 3, 200),
        { id: 'message:0', category: 'user', group: 'user', label: 'User 1', tokens: 50, kind: 'message' },
      ],
    },
  };
  const request = async (capability, args) => {
    requests.push({ capability, args });
    return { inspection: { preview: { id: args[0].entryId, text: 'TOOL_OUTPUT' } } };
  };
  await parseStreamingMarkdownAst('TOOL_OUTPUT');
  await act(() => root.render(React.createElement(ContextBody, { status, snapshot: {}, request })));
  return { requests };
}

test('the map is a 100-block grid laid out in rows, in the order of the category tree', async (context) => {
  await mountTreeInspector(context);
  const cells = [...document.querySelectorAll('.context-block-map i')].map((cell) => cell.dataset.contextKey);
  assert.equal(cells.length, 100);
  const runs = cells.filter((key, index) => key !== cells[index - 1]);
  assert.deepEqual(runs, ['toolResults', 'assistant', 'user', 'system', 'free']);
  assert.equal(cells.filter((key) => key === 'toolResults').length, 30, '600 of a 2,000 window is 30 blocks');
  const css = readFileSync(new URL('./desktop/24-context-dock.css', import.meta.url), 'utf8');
  const rule = css.match(/^\.context-block-map \{([^}]*)\}/m);
  assert.ok(rule, 'the map has its own grid rule');
  assert.match(rule[1], /grid-template-columns:\s*repeat\(32,/);
});

test('Messages nests tool results, assistant and user messages and sums them; the head folds them', async (context) => {
  await mountTreeInspector(context);
  const top = [...document.querySelector('.context-mix-list').children];
  assert.deepEqual(
    top.map((node) => node.dataset.contextKey ?? node.querySelector('.context-tree-head').dataset.contextGroup),
    ['messages', 'system']
  );
  const head = document.querySelector('.context-tree-head');
  assert.equal(head.getAttribute('aria-expanded'), 'true');
  assert.equal(head.querySelector('span').firstChild.textContent, t('Messages'));
  assert.equal(head.querySelector('small').textContent, t('{{count}} items', { count: 6 }));
  assert.equal(head.querySelector('em').textContent, '42.5%');
  assert.equal(head.querySelector('strong').textContent, '850');
  const children = () =>
    [...document.querySelectorAll('.context-tree-children > button.context-mix-row')].map((row) => row.dataset.contextKey);
  assert.deepEqual(children(), ['toolResults', 'assistant', 'user']);
  assert.equal(document.querySelector('button[data-context-key="tools"]'), null, '0-token categories stay hidden');
  await click('.context-tree-head');
  assert.equal(head.getAttribute('aria-expanded'), 'false');
  assert.deepEqual(children(), []);
  await click('.context-tree-head');
  assert.deepEqual(children(), ['toolResults', 'assistant', 'user']);
});

test('choosing a tree row drills down into its tools by count and estimated tokens, each opening its previews', async (context) => {
  const { requests } = await mountTreeInspector(context);
  await click('button[data-context-key="toolResults"]');
  assert.equal(document.querySelector('button[data-context-key="toolResults"]').getAttribute('aria-pressed'), 'true');
  assert.equal(document.querySelector('.context-detail-bar h3').textContent, t('Tool results'));
  assert.equal(
    document.querySelector('.context-detail-bar > small').textContent,
    t('{{count}} items', { count: 3 })
  );
  assert.equal(document.querySelector('.context-detail-bar > strong').textContent, '600');
  const heads = [...document.querySelectorAll('.context-entry-group-head')].map((head) => [
    head.querySelector('span').textContent,
    head.querySelector('small').textContent,
    head.querySelector('strong').textContent,
  ]);
  assert.deepEqual(heads, [
    ['read', t('{{count}} items', { count: 2 }), '500'],
    ['grep', t('{{count}} items', { count: 1 }), '100'],
  ]);
  assert.equal(document.querySelectorAll(ENTRY_BUTTON).length, 0);
  await click('.context-entry-group-head');
  assert.deepEqual(
    [...document.querySelectorAll(`${ENTRY_BUTTON} > span`)].map((node) => node.textContent),
    ['read · 1', 'read · 3']
  );
  assert.equal(requests.length, 0);
  await click(ENTRY_BUTTON);
  assert.deepEqual(requests[0].args, [{ inspect: true, entryId: 'tool:0', revision: 'tree' }]);
  await click('button[data-context-key="user"]');
  assert.equal(document.querySelector('.context-detail-bar h3').textContent, t('User messages'));
  assert.equal(document.querySelector('.context-preview-content'), null, 'a new category drops the open preview');
});

test('hovering or clicking a message child cell in the map highlights collapsed Messages and re-opens it on click', async (context) => {
  await mountTreeInspector(context);
  const head = () => document.querySelector('.context-tree-head');
  const toolCell = () => document.querySelector('.context-block-map i[data-context-key="toolResults"]');
  const map = () => document.querySelector('.context-block-map');

  // While expanded, hovering a child cell highlights the child row, not the group head.
  await act(async () => {
    toolCell().dispatchEvent(new window.Event('pointerover', { bubbles: true }));
  });
  assert.equal(document.querySelector('button[data-context-key="toolResults"]').dataset.hot, 'true');
  assert.equal(head().dataset.hot, undefined);

  await act(async () => {
    map().dispatchEvent(new window.Event('pointerleave', { bubbles: false }));
  });

  // Collapse Messages: hovering any child part lights up the group head.
  await click('.context-tree-head');
  assert.equal(head().getAttribute('aria-expanded'), 'false');
  await act(async () => {
    toolCell().dispatchEvent(new window.Event('pointerover', { bubbles: true }));
  });
  assert.equal(head().dataset.hot, 'true');

  // Clicking the child cell re-opens Messages and selects that child category.
  await act(async () => {
    toolCell().dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  });
  assert.equal(head().getAttribute('aria-expanded'), 'true');
  assert.equal(head().dataset.hot, undefined);
  assert.equal(document.querySelector('button[data-context-key="toolResults"]').getAttribute('aria-pressed'), 'true');
  assert.equal(document.querySelector('.context-detail-bar h3').textContent, t('Tool results'));
});
