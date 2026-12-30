import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from './test-support/cached-build.mjs';
import puppeteer from 'puppeteer-core';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { launchPuppeteerBrowser } from './test-support/browser-launch.mjs';
import { UsageGraphPart } from './composer-usage-face.tsx';
import { ContextUsageRing } from './context-usage-ring.tsx';

const SCALE = 8;
const SAMPLES = 1000;

const gauge = (percent) => `<span class="composer-model-aside">
  <div class="session-context-indicator" data-active="true"><button type="button">${renderToStaticMarkup(
    React.createElement(ContextUsageRing, { percent })
  )}</button></div></span>`;

test('context ring: the painted arc covers exactly the share of the window in use', async (t) => {
  const styles = await build({
    stdin: {
      resolveDir: fileURLToPath(new URL('.', import.meta.url)),
      loader: 'css',
      contents:
        '@import "./font-faces.css"; @import "./ui/tokens.css"; @import "./styles.css"; @import "./desktop.css"; @import "./mobile-web-runtime.css"; @import "./composer-usage-face.css"; @import "./settings/composer-studio.css";',
    },
    outfile: 'context-usage-ring.css',
    bundle: true,
    write: false,
    loader: { '.woff': 'dataurl', '.woff2': 'dataurl', '.ttf': 'dataurl', '.svg': 'dataurl' },
  });
  const browser = await launchPuppeteerBrowser(puppeteer, {
    ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }),
    headless: true,
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setViewport({ width: 200, height: 200, deviceScaleFactor: SCALE });

  const paintedRing = async (phone, percent) => {
    await page.setContent(`<!doctype html><html${phone ? ' data-mixdog-mobile-tabs' : ''}>
      <body style="margin:0">${gauge(percent)}</body></html>`);
    await page.addStyleTag({ content: styles.outputFiles[0].text });
    await page.addStyleTag({
      content:
        'body { background: #000 !important; } .context-usage-track { stroke: #00f !important; } .context-usage-value { color: #f00 !important; }',
    });
    const box = await page.evaluate(() => document.querySelector('svg').getBoundingClientRect().toJSON());
    const shot = await page.screenshot({ encoding: 'base64' });
    return page.evaluate(
      async ({ shot, box, scale, samples }) => {
        const image = new Image();
        image.src = `data:image/png;base64,${shot}`;
        await image.decode();
        const canvas = document.createElement('canvas');
        canvas.width = image.width;
        canvas.height = image.height;
        const context = canvas.getContext('2d');
        context.drawImage(image, 0, 0);
        // The page snaps the turned ring to whole pixels, so its centre is read off the painting.
        const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
        const edges = { left: Infinity, right: 0, top: Infinity, bottom: 0 };
        for (let index = 0; index < data.length; index += 4) {
          if (data[index] + data[index + 2] <= 200) continue;
          const x = (index / 4) % canvas.width;
          const y = Math.floor(index / 4 / canvas.width);
          edges.left = Math.min(edges.left, x);
          edges.right = Math.max(edges.right, x + 1);
          edges.top = Math.min(edges.top, y);
          edges.bottom = Math.max(edges.bottom, y + 1);
        }
        const unit = (box.width / 20) * scale;
        // Whether the filled arc is painted `share` of a turn clockwise from 12 o'clock.
        const filledAt = (share, radius) => {
          const angle = share * 2 * Math.PI;
          const x = (edges.left + edges.right) / 2 + radius * unit * Math.sin(angle);
          const y = (edges.top + edges.bottom) / 2 - radius * unit * Math.cos(angle);
          const [red, , blue] = context.getImageData(Math.floor(x), Math.floor(y), 1, 1).data;
          return red + blue > 200 ? red > blue : null;
        };
        return {
          middle: Array.from({ length: samples }, (_, index) => filledAt(index / samples, 7.2)),
          corner: filledAt(0.003, 8.95),
        };
      },
      { shot, box, scale: SCALE, samples: SAMPLES }
    );
  };

  for (const phone of [false, true]) {
    for (const percent of [0, 1, 3, 10, 50, 94, 99, 100]) {
      const { middle, corner } = await paintedRing(phone, percent);
      const at = `${phone ? 'phone' : 'desktop'} ${percent}%`;
      const wrong = middle.flatMap((filled, index) => {
        const share = (index / SAMPLES) * 100;
        const atEnd = [0, percent, 100].some((end) => Math.abs(share - end) < 0.4);
        return filled === null || (!atEnd && filled !== share < percent) ? [share] : [];
      });
      assert.deepEqual(wrong, [], `filled clockwise from 12 o'clock up to the share, ${at}`);
      if (percent >= 10 && percent < 100) assert.equal(corner, false, `the corner is rounded off, ${at}`);
    }
  }

  for (const [mode, expected] of [
    ['light', { normal: 'rgb(42, 143, 106)', warning: 'rgb(224, 142, 11)', danger: 'rgb(207, 66, 73)' }],
    ['dark', { normal: 'rgb(79, 209, 165)', warning: 'rgb(245, 184, 65)', danger: 'rgb(240, 138, 118)' }],
  ]) {
    const dangerRule =
      mode === 'light'
        ? '--mx-meter-danger: #cf4249; --mx-danger: #aa241c;'
        : '--mx-danger: #f08a76;';
    for (const [tone, color] of [
      ['', expected.normal],
      ['warning', expected.warning],
      ['danger', expected.danger],
    ]) {
      const toneAttr = tone ? ` data-tone="${tone}"` : '';
      await page.setContent(`<!doctype html><html data-mixdog-user-theme="preset:orange" data-mixdog-theme="${mode}">
        <body style="margin:0"><div class="session-context-indicator" data-active="true"${toneAttr}><button type="button">${renderToStaticMarkup(
          React.createElement(ContextUsageRing, { percent: 40 })
        )}</button></div></body></html>`);
      await page.addStyleTag({ content: styles.outputFiles[0].text });
      await page.addStyleTag({
        content: `:root[data-mixdog-user-theme="preset:orange"][data-mixdog-theme="${mode}"] { ${dangerRule} }`,
      });
      const actual = await page.evaluate(() => getComputedStyle(document.querySelector('.context-usage-value')).color);
      assert.equal(actual, color, `preset:orange ${mode} ${tone || 'normal'} ring color`);
      const percent = { '': 40, warning: 75, danger: 95 }[tone];
      const part = renderToStaticMarkup(React.createElement(UsageGraphPart, { graph: 'ring', percent, of: 'context' }));
      const faces = await page.evaluate((ring) => {
        document.body.innerHTML = [
          ring,
          `<div class="session-context-indicator" data-face=""><button type="button">${ring}</button></div>`,
          `<div class="mx-pick"><button><span class="composer-studio-way">${ring}</span></button></div>`,
        ].join('');
        return [...document.querySelectorAll('.context-usage-value')].map((value) => {
          const { width, transform } = getComputedStyle(value.closest('svg'));
          return [getComputedStyle(value).color, getComputedStyle(value.previousSibling).fill, width, transform];
        });
      }, part);
      assert.deepEqual(
        faces,
        Array(3).fill([color, 'none', '15px', 'matrix(0, -1, 1, 0, 0, 0)']),
        `beside figures, in the composer and in the choice of graphs, ${mode} ${tone || 'normal'}`
      );
    }
  }
});
