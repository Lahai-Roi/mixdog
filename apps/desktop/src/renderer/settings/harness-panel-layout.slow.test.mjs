import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import { build } from '../test-support/cached-build.mjs';

const lazyChunkBoundary = {
  name: 'lazy-chunk-boundary',
  setup(pluginBuild) {
    pluginBuild.onResolve({ filter: /.*/ }, (args) =>
      args.kind === 'dynamic-import' ? { path: args.path, external: true } : null
    );
  },
};

const ANDROID_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36';

// Settings opened on the Freedog presets page, its calls answered from the core contract's fixtures.
const MOUNT = `
  import "./process-shim";
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { SettingsView } from "./settings/SettingsView";

  const LIST = [
    { group: "harness", id: "active", presetId: "my-lite", revision: "act-1",
      roleOverrides: { "a-custom-role-with-a-rather-long-identifier": "freedog", lead: "gone" } },
    { group: "harness", id: "mixdog", label: "Mixdog default", shipped: true, readOnly: true, mode: "none", revision: "m-1", contentRevision: "mc-1" },
    { group: "harness", id: "freedog", label: "Freedog", shipped: true, readOnly: true, mode: "replace", revision: "f-1", contentRevision: "fc-1",
      appliesTo: { roles: ["lead", "@assigned"], models: ["*"] } },
    { group: "harness", id: "my-lite", label: "My Lite with a rather long preset name", base: "freedog", mode: "replace",
      disabled: ["shared/25-plan"], inertKeys: ["tools", "skills", "offload", "compaction", "loopGuard", "meter"],
      revision: "ml-1", contentRevision: "mlc-1" },
  ];
  const BLOCKS = [
    { id: "shared/00-core", dir: "shared", modified: true, userOverride: true, bytes: 2419, tools: ["explore", "apply_patch", "edit", "Skill"] },
    { id: "shared/10-boundaries", dir: "shared", locked: true, bytes: 2115, tools: ["worktree"] },
    { id: "shared/25-plan", dir: "shared", disabled: true, bytes: 900, tools: ["todo"] },
    { id: "shared/30-exploration-and-a-long-block-name", dir: "shared", bytes: 1200, tools: [] },
    { id: "lead/LEAD", dir: "lead", locked: true, bytes: 2251, tools: ["agent"] },
  ];
  const LONG = Array.from({ length: 30 }, (_, i) => "- Line " + i + " of the block text, long enough to wrap inside a narrow pane on a phone screen.").join("\\n");
  const rule = (id) => ({ group: "rule", id, presetId: id.split("/")[0], blockId: id.split("/").slice(1).join("/"),
    body: LONG, defaultBody: LONG + "\\n- One more.", userOverride: true, modified: true, revision: id + "@1" });
  const STATE = { workflow: { name: "default" }, sessionProvider: "anthropic", sessionModel: "claude-opus-5-5",
    orchestrationMode: "balanced", harnessPresetId: "my-lite", harnessAppliedRevision: "mlc-0" };
  const answer = (request) => {
    const { capability, args = [] } = request;
    if (capability === "listInstructionFiles") return LIST;
    if (capability === "getInstructionFile") return args[0] === "harness" ? { ...LIST.find((item) => item.id === args[1]), blocks: BLOCKS } : rule(args[1]);
    if (capability === "getOutputStyle") return { current: { id: "simple", label: "Simple" } };
    if (capability === "toolsStatus") return { tools: [], requestSnapshot: { system: [LONG, "# Environment"], tools: [{ name: "read", description: "Read a file" }] } };
    return null;
  };
  const api = {
    readCapabilities: async (requests) => requests.map((request) => ({ ok: true, value: answer(request) })),
    invokeCapability: async (request) => ({ value: answer(request), snapshot: STATE }),
    listSessions: async () => [{ id: "sess_a", title: "A conversation with a long title that has to be cut", updatedAt: 2, activityAt: 2 }],
    listProviderModels: async () => [],
    getSnapshot: async () => null,
    getUpdaterState: async () => ({ status: "idle" }),
    subscribeState: () => () => {},
    subscribeUpdaterState: () => () => {},
  };
  createRoot(document.getElementById("root")).render(<SettingsView api={api} open onClose={() => {}} />);
`;

let bundle;
let styles;
let browser;
test.before(async () => {
  const resolveDir = fileURLToPath(new URL('..', import.meta.url));
  [bundle, styles] = await Promise.all([
    build({
      stdin: { resolveDir, loader: 'tsx', contents: MOUNT },
      bundle: true,
      write: false,
      outfile: 'harness-panel-layout.js',
      loader: {
        '.jpg': 'dataurl',
        '.png': 'dataurl',
        '.svg': 'dataurl',
        '.woff': 'dataurl',
        '.woff2': 'dataurl',
        '.webm': 'file',
      },
      format: 'iife',
      jsx: 'automatic',
      define: { 'process.env.NODE_ENV': '"production"', 'import.meta.url': '"http://mixdog.test/assets/index.js"' },
      plugins: [lazyChunkBoundary],
    }),
    build({
      stdin: {
        resolveDir,
        loader: 'css',
        contents:
          '@import "./font-faces.css"; @import "./ui/tokens.css"; @import "./desktop.css"; @import "./mobile-web-runtime.css";',
      },
      outfile: 'harness-panel-layout.css',
      bundle: true,
      write: false,
      loader: { '.woff': 'dataurl', '.woff2': 'dataurl', '.ttf': 'dataurl', '.svg': 'dataurl' },
    }),
  ]);
  browser = await puppeteer.launch({
    ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }),
    headless: true,
  });
});
test.after(() => browser?.close());

async function openHarness({ width, height, phone }) {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
  if (phone) await page.setUserAgent(ANDROID_UA);
  await page.setViewport({ width, height, ...(phone ? { deviceScaleFactor: 2, isMobile: true, hasTouch: true } : {}) });
  await page.setContent(
    `<!doctype html><html${phone ? ' data-mixdog-mobile-tabs' : ''}><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div></body></html>`
  );
  await page.addStyleTag({ content: 'html, body { margin: 0; }' });
  await page.addStyleTag({ content: styles.outputFiles[0].text });
  for (const file of bundle.outputFiles.filter((output) => output.path.endsWith('.css'))) {
    await page.addStyleTag({ content: file.text });
  }
  await page.addScriptTag({ content: bundle.outputFiles.find((file) => file.path.endsWith('.js')).text });
  const rail = '.mixdog-settings__rail-group button[aria-label="Freedog presets"]';
  await page.waitForSelector(rail, { timeout: 5000 });
  await page.click(rail);
  await page.waitForSelector('.harness-assign .harness-assign-select', { timeout: 5000 });
  await page.waitForSelector('.harness-pane--editor .harness-draft textarea', { timeout: 5000 });
  await page.waitForSelector('.harness-strip--live', { timeout: 5000 });
  await page.evaluate(async () => {
    await document.fonts.ready;
    await Promise.allSettled(
      document
        .getAnimations()
        .filter((animation) => animation.effect?.getComputedTiming().endTime !== Number.POSITIVE_INFINITY)
        .map((animation) => animation.finished)
    );
  });
  return { page, errors };
}

const measure = (page) =>
  page.evaluate(() => {
    const box = (selector) => document.querySelector(selector).getBoundingClientRect();
    const stage = box('.mixdog-settings__category-stage');
    const body = document.querySelector('.mixdog-settings__body');
    const outside = [
      ...document.querySelectorAll(
        '.harness-panel :is(.harness-topbar, .harness-badge, .harness-note, .harness-context, .harness-context-fields, .harness-pane, .harness-tabs, .harness-tab-panel, .mx-select-root, .settings-action, textarea, .harness-tree-item, .harness-pre, .harness-diff, .harness-strip, .harness-assign-row, .harness-assign-role, .harness-assign-warn)'
      ),
    ]
      .filter((node) => {
        const rect = node.getBoundingClientRect();
        return rect.width > 0 && (rect.left < stage.left - 0.5 || rect.right > stage.right + 0.5);
      })
      .map(
        (node) =>
          `${node.className || node.tagName} ${Math.round(node.getBoundingClientRect().left)}..${Math.round(node.getBoundingClientRect().right)}`
      );
    return {
      stage: { left: stage.left, right: stage.right },
      outside,
      bodyOverflow: body.scrollWidth - body.clientWidth,
      assign: box('.harness-assign').toJSON(),
      topbar: box('.harness-topbar').toJSON(),
      tree: box('.harness-pane--tree').toJSON(),
      editor: box('.harness-pane--editor').toJSON(),
      preview: box('.harness-preview').toJSON(),
      roleName: box('.harness-assign-row:nth-child(2) .harness-assign-role').toJSON(),
      roleSelect: box('.harness-assign-row:nth-child(2) .harness-assign-select').toJSON(),
      roleWarnings: document.querySelectorAll('.harness-assign-warn').length,
      diffLines: document.querySelectorAll('.harness-diff-line').length,
    };
  });

/** The editor's Compare tab: a diff of the default text against the draft, as wide as the editor allows. */
async function showCompare(page) {
  await page.evaluate(() =>
    [...document.querySelectorAll('.harness-pane--editor [role="tab"]')]
      .find((node) => node.textContent === 'Compare')
      .click()
  );
  await page.waitForSelector('.harness-pane--editor .harness-diff', { timeout: 5000 });
}

function assertStacked(layout, width) {
  assert.ok(layout.assign.bottom <= layout.topbar.top + 0.5, 'the preset editor below role assignment');
  assert.ok(layout.tree.bottom <= layout.editor.top + 0.5, 'editor below the tree');
  assert.ok(layout.editor.bottom <= layout.preview.top + 0.5, 'the request preview below the editor');
  assert.ok(layout.editor.right <= width && layout.editor.left >= 0);
  assert.ok(layout.preview.right <= width && layout.preview.left >= 0);
}

test('desktop width: the block tree and the editor sit side by side and the page stays inside Settings', async () => {
  const { page, errors } = await openHarness({ width: 1160, height: 831 });
  const layout = await measure(page);
  assert.deepEqual(errors, []);
  assert.deepEqual(layout.outside, []);
  assert.ok(layout.bodyOverflow <= 1, `horizontal overflow ${layout.bodyOverflow}px`);
  assert.ok(layout.assign.bottom <= layout.topbar.top + 0.5, 'the preset editor below role assignment');
  assert.ok(layout.tree.right <= layout.editor.left + 0.5, 'tree left of the editor');
  assert.ok(Math.abs(layout.tree.top - layout.editor.top) < 1, 'tree and editor share a top line');
  assert.ok(layout.editor.bottom <= layout.preview.top + 0.5, 'the request preview below the editor');
  assert.ok(layout.roleName.right <= layout.roleSelect.left + 0.5, 'a role name sits left of its preset');
  assert.equal(layout.roleWarnings, 1, 'a missing preset assigned to a role is named');

  await showCompare(page);
  const compared = await measure(page);
  assert.deepEqual(errors, []);
  assert.deepEqual(compared.outside, []);
  assert.ok(compared.diffLines > 30, 'every line of the default and the draft is listed');
  assert.ok(compared.bodyOverflow <= 1, `horizontal overflow ${compared.bodyOverflow}px`);
  await page.close();
});

test('narrow window: the tree, the editor and the preview stack inside Settings', async () => {
  const { page, errors } = await openHarness({ width: 720, height: 831 });
  const layout = await measure(page);
  assert.deepEqual(errors, []);
  assert.deepEqual(layout.outside, []);
  assert.ok(layout.bodyOverflow <= 1, `horizontal overflow ${layout.bodyOverflow}px`);
  assertStacked(layout, 720);
  await page.close();
});

test('phone width: the panes stack in one column inside the screen', async () => {
  const { page, errors } = await openHarness({ width: 412, height: 915, phone: true });
  const layout = await measure(page);
  assert.deepEqual(errors, []);
  assert.deepEqual(layout.outside, []);
  assert.ok(layout.bodyOverflow <= 1, `horizontal overflow ${layout.bodyOverflow}px`);
  assertStacked(layout, 412);
  assert.ok(layout.roleName.bottom <= layout.roleSelect.top + 0.5, 'a role preset stacks below its name');

  await showCompare(page);
  const compared = await measure(page);
  assert.deepEqual(compared.outside, []);
  assert.ok(compared.bodyOverflow <= 1, `horizontal overflow ${compared.bodyOverflow}px`);
  await page.close();
});
