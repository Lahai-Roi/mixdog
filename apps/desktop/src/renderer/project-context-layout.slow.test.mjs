import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from './test-support/cached-build.mjs';
import puppeteer from 'puppeteer-core';

// The DOM suites own what the project editor and the context inspector show;
// this browser check owns how their panes lie at desktop and phone widths.
test('project settings and the context inspector lay their panes side by side on desktop and stacked on a phone', async (t) => {
  const bundle = await build({
    stdin: {
      contents: `
        import './process-shim';
        import React, { createRef } from 'react';
        import { createRoot } from 'react-dom/client';
        import { flushSync } from 'react-dom';
        import { ProjectEditorDialog } from './ProjectEditorDialog';
        import { ContextBody } from './ContextBody';
        import './ui/tokens.css';
        import './desktop.css';
        window.mixdogDesktop = {
          rendererDiagnostic() {}, setTitleBarDimmed() {},
          invokeCapability: async ({ capability, args } = {}) =>
            capability === 'getProjectUndoSnapshots'
              ? { value: { projectPath: args[0], repositoryRoot: null, bytes: 0, exists: false, busy: false, canClear: false } }
              : { value: [] },
        };
        const catalog = JSON.stringify({
          entries: [{ id: 1, summary: 'Never output the middle dot character.', project_id: 'alpha-scope', index_revision: 'v1' }],
          nextOffset: null,
          projectScopes: [{ path: 'C:/work/alpha', projectId: 'alpha-scope' }],
        });
        const root = createRoot(document.getElementById('root'));
        window.renderProject = () => {
          const ref = createRef();
          flushSync(() => root.render(React.createElement(ProjectEditorDialog, {
            ref, projects: [{ path: 'C:/work/alpha', name: 'alpha' }],
            onRename() {}, onRemove() {}, onMemoryControl: async () => catalog,
          })));
          flushSync(() => ref.current.open('C:/work/alpha'));
        };
        const toolResult = (index, name, tokens) => ({
          id: 'tool:' + index, category: 'toolResults', group: name, name, label: name + ' · ' + index, tokens, kind: 'toolResult',
        });
        window.renderContext = () => {
          flushSync(() => root.render(React.createElement('div', { style: { height: '720px', display: 'flex', flexDirection: 'column' } },
            React.createElement(ContextBody, {
              status: {
                sessionId: 'layout',
                contextWindow: 500000,
                measurement: { source: 'last_api_request', tokens: 392000 },
                compaction: { compactCount: 3 },
                inspection: {
                  revision: 'layout',
                  estimatedTokens: 392000,
                  categories: [
                    { key: 'toolResults', label: 'Tool results', tokens: 178000, count: 3 },
                    { key: 'assistant', label: 'Assistant messages', tokens: 141000, count: 244 },
                    { key: 'user', label: 'User messages', tokens: 1600, count: 15 },
                    { key: 'system', label: 'System messages', tokens: 46000, count: 50 },
                    { key: 'tools', label: 'System tools', tokens: 25400, count: 17 },
                  ],
                  entries: [toolResult(0, 'read', 100000), toolResult(1, 'shell', 50000), toolResult(2, 'grep', 28000)],
                },
              },
              snapshot: {},
              sessionUsage: { turns: 696, input: 1800000, output: 773900, cacheRead: 181000000, cacheWrite: 1200000, costUsd: 63.7, costKnownTurns: 696, cacheHitRate: 0.984, unmeasuredTurns: 0 },
              request: async () => ({}),
            }))));
        };
      `,
      resolveDir: fileURLToPath(new URL('.', import.meta.url)),
      loader: 'tsx',
    },
    outfile: 'project-context-layout.js',
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"', 'import.meta.url': '"http://mixdog.test/assets/index.js"' },
    loader: { '.woff': 'dataurl', '.woff2': 'dataurl', '.ttf': 'dataurl', '.svg': 'dataurl' },
    plugins: [
      {
        name: 'isolated-lazy-widgets',
        setup(builder) {
          builder.onResolve({ filter: /^\.\/lazy-widgets$/ }, () => ({ path: 'lazy-widgets', namespace: 'fixture' }));
          builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({
            contents: [
              'const pane = () => null;',
              'const prefetch = async () => {};',
              'export const DiffView = pane, prefetchEditorPane = prefetch;',
              'export const scheduleEditorPanePrefetch = () => {}, cancelEditorPanePrefetch = () => {};',
            ].join('\n'),
          }));
        },
      },
    ],
  });
  const browser = await puppeteer.launch({
    ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }),
    headless: true,
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const css = bundle.outputFiles.find((file) => file.path.endsWith('.css')).text;
  const js = bundle.outputFiles.find((file) => file.path.endsWith('.js')).text;
  const rect = (selector) =>
    page.$eval(selector, (element) => {
      const { left, right, top, bottom, width, height } = element.getBoundingClientRect();
      return { left, right, top, bottom, width, height };
    });

  for (const { width, phone } of [
    { width: 1280, phone: false },
    { width: 390, phone: true },
  ]) {
    await page.setViewport({ width, height: 844 });
    await page.setContent(`<!doctype html><html${phone ? ' data-mixdog-mobile-tabs=""' : ''}><head></head><body>
      <main class="pane-cell" style="position:fixed;inset:0"><div id="root"></div></main>
    </body></html>`);
    await page.addStyleTag({ content: css });
    await page.addScriptTag({ content: js });

    await page.evaluate(() => window.renderProject());
    await page.waitForSelector('.projects-edit-layout .core-memory-edit');
    await page.waitForSelector('.connector-switches-empty');
    const dialog = await rect('.projects-edit-dialog');
    const side = await rect('.projects-edit-side');
    const main = await rect('.projects-edit-main');
    const line = await rect('.connector-switches-empty');
    const link = await rect('.connector-switches-link');
    assert.ok(dialog.right <= width + 0.5 && dialog.left >= -0.5, `${width}px: the dialog stays on screen`);
    assert.ok(
      Math.abs(line.top - link.top) < 8 && line.height < 40,
      `${width}px: no connectors is one short line ${JSON.stringify({ line, link })}`
    );
    if (phone) {
      assert.ok(main.top >= side.bottom - 0.5, `${width}px: Instructions stack under the settings`);
      assert.ok(Math.abs(main.width - side.width) < 1, `${width}px: both take the full width`);
    } else {
      assert.ok(main.left >= side.right - 0.5, `${width}px: Instructions sit beside the settings`);
      assert.ok(
        main.width > dialog.width * 0.6 && main.width > side.width * 1.5,
        `${width}px: Instructions take most of the width ${JSON.stringify({ dialog, side, main })}`
      );
      assert.ok(main.height > dialog.height * 0.6, `${width}px: Instructions take most of the height`);
    }

    await page.evaluate(() => window.renderContext());
    await page.waitForSelector('.context-inspector');
    const columns = await page.$eval(
      '.context-block-map',
      (map) => getComputedStyle(map).gridTemplateColumns.split(' ').length
    );
    assert.equal(columns, 10, `${width}px: the map is ten blocks to a row`);
    assert.equal(await page.$$eval('.context-block-map i', (cells) => cells.length), 100);
    await page.click('button[data-context-key="toolResults"]');
    const nav = await rect('.context-inspector-nav');
    const detail = await rect('.context-inspector-detail');
    const map = await rect('.context-block-map');
    assert.ok(map.right <= width + 0.5, `${width}px: the map fits the screen`);
    if (phone) {
      assert.ok(detail.top >= nav.bottom - 0.5, `${width}px: the drill-down stacks under the tree`);
    } else {
      assert.ok(detail.left >= nav.right - 0.5, `${width}px: the drill-down sits right of the tree`);
    }
    assert.equal(await page.$$eval('.context-entry-group-head', (heads) => heads.length), 3);
    const footer = await rect('.context-session-usage');
    assert.ok(footer.top >= Math.max(nav.bottom, detail.bottom) - 0.5, `${width}px: the footer closes the card`);
  }
  assert.deepEqual(errors, []);
});
