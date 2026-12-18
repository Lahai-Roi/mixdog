import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

// Settings opened on System, the bundle preview answered with long keys and values.
const MOUNT = `
  import "./process-shim";
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { SettingsView } from "./settings/SettingsView";

  const LONG = "a-rather-long-setting-value-without-any-spaces-that-has-to-wrap-on-a-narrow-phone-screen-0123456789";
  const PREVIEW = {
    preview: {
      sections: [
        { id: "routes", status: "change", changes: [
          { key: "roles.heavy-worker.fallbacks", before: [LONG, "b"], after: { provider: "anthropic-oauth", model: LONG } },
          { key: "roles.lead.model", before: "claude-opus-5-5", after: "gpt-6.3-astra" },
        ] },
        { id: "workflow", status: "same", changes: [] },
        { id: "harness", status: "refused", reason: "desktopOnly", changes: [{ key: "presets.my-very-long-preset-name-that-goes-on", after: LONG }] },
        { id: "general", status: "change", changes: [{ key: "compaction.autoCompactTokenLimit", before: 120000, after: 180000 }] },
      ],
      skipped: ["style"],
      warnings: ["This file was exported by an older Freedog; some settings use their defaults."],
    },
    revision: "rev-1",
  };
  const answer = (request) => {
    const { capability, args = [] } = request;
    if (capability === "saveInstructionFile") return PREVIEW;
    return null;
  };
  const api = {
    readCapabilities: async (requests) => requests.map((request) => ({ ok: true, value: answer(request) })),
    invokeCapability: async (request) => ({ value: answer(request), snapshot: {} }),
    listSessions: async () => [],
    listProviderModels: async () => [],
    getSnapshot: async () => null,
    getUpdaterState: async () => ({ status: "idle" }),
    subscribeState: () => () => {},
    subscribeUpdaterState: () => () => {},
  };
  createRoot(document.getElementById("root")).render(<SettingsView api={api} open onClose={() => {}} />);
`;

const FILE = join(mkdtempSync(join(tmpdir(), 'settings-bundle-')), 'freedog-settings-20261218-0700-with-a-long-name.json');
writeFileSync(
  FILE,
  JSON.stringify({
    format: 'freedog-settings-bundle',
    schemaVersion: 1,
    exportedAt: '2026-12-18T07:00:00Z',
    app: { name: 'Freedog', version: '1.5.7', defaultsVersion: 3 },
    sections: {
      routes: {},
      workflow: {},
      harness: {},
      general: {},
      client: { storage: { 'mixdog.desktop.fonts.v1': JSON.stringify({ ui: 'Pretendard', size: 15, mono: 'D2Coding' }) } },
    },
  })
);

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
      outfile: 'settings-bundle-layout.js',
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
      outfile: 'settings-bundle-layout.css',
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

async function openPreview({ width, height, phone }) {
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
  const rail = '.mixdog-settings__rail-group button[aria-label="System"]';
  await page.waitForSelector(rail, { timeout: 5000 });
  await page.click(rail);
  const input = await page.waitForSelector('.settings-bundle input[type="file"]', { timeout: 5000 });
  await input.uploadFile(FILE);
  await page.waitForSelector('.settings-bundle-section[data-section="client"]', { timeout: 5000 });
  await page.evaluate(async () => {
    for (const details of document.querySelectorAll('.settings-bundle-changes')) details.open = true;
    await document.fonts.ready;
  });
  return { page, errors };
}

const measure = (page) =>
  page.evaluate(() => {
    const stage = document.querySelector('.mixdog-settings__category-stage').getBoundingClientRect();
    const body = document.querySelector('.mixdog-settings__body');
    const outside = [
      ...document.querySelectorAll(
        '.settings-bundle :is(.settings-resource, .settings-action, .settings-bundle-review, .settings-bundle-file, .settings-bundle-section, .settings-bundle-section-head, .settings-bundle-tag, .settings-bundle-changes li, .settings-bundle-note)'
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
    const sections = [...document.querySelectorAll('.settings-bundle-section')].map((node) => node.dataset.section);
    const harness = document.querySelector('.settings-bundle-section[data-section="harness"] input');
    return { outside, bodyOverflow: body.scrollWidth - body.clientWidth, sections, harnessDisabled: harness.disabled };
  });

for (const viewport of [
  { name: 'desktop width', width: 1160, height: 831 },
  { name: 'phone width (360px)', width: 360, height: 780, phone: true },
]) {
  test(`${viewport.name}: the import preview stays inside Settings with every change expanded`, async () => {
    const { page, errors } = await openPreview(viewport);
    const layout = await measure(page);
    assert.deepEqual(errors, []);
    assert.deepEqual(layout.sections, ['routes', 'workflow', 'harness', 'general', 'client']);
    assert.equal(layout.harnessDisabled, true, 'a PC-only section cannot be picked');
    assert.deepEqual(layout.outside, []);
    assert.ok(layout.bodyOverflow <= 1, `horizontal overflow ${layout.bodyOverflow}px`);
    await page.close();
  });
}
