import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from './test-support/cached-build.mjs';
import puppeteer from 'puppeteer-core';
import { launchPuppeteerBrowser } from '../../../../src/runtime/shared/browser-launch.mjs';

// The card's row as Composer renders it for a started chat: +, the route label and the model trigger
// (ComposerModelControls), a take's discard while dictating, then mic and send.
const bar = ({
  mode,
  model,
  effort,
  fast = false,
  persistent = false,
  discard = false,
  gauge = false,
}) => `<form class="composer" data-card>
  <div class="composer-input-row"><textarea rows="1" aria-label="Message"></textarea></div>
  <div class="composer-footer">
    <button type="button" class="composer-tool"><svg width="16" height="16"></svg></button>
    <span class="composer-model-line-controls">
      ${
        mode
          ? `<button type="button" class="composer-route-label" title="Default · ${mode}"><svg viewBox="0 0 16 16" width="14" height="14"></svg>
        <span><span class="composer-route-label-workflow">Default · </span>${mode}</span></button>
      <span class="composer-route-divider" aria-hidden="true"></span>`
          : ''
      }
      <div class="route-controls"><div class="route-editor"><button type="button" class="model-trigger">
        <span class="route-trigger-copy"><span class="model-route-label"><span class="model-route-label-model">${model}</span> ${
          persistent
            ? `<span class="persistent-label">${effort}</span>`
            : `<span class="model-route-label-effort">${effort}</span>`
        }${fast ? ' <span class="model-route-label-fast">Fast</span>' : ''}</span></span>
        <svg width="14" height="14"></svg></button></div></div>
      ${gauge ? '<span class="composer-model-aside"><div class="session-context-indicator" data-active="true"><button type="button"><svg width="18" height="18"></svg></button></div></span>' : ''}
    </span>
    ${discard ? '<button type="button" class="composer-tool composer-dictation-discard"><svg width="16" height="16"></svg></button>' : ''}
    <span class="composer-primary-actions">
      <button type="button" class="composer-tool composer-mic"><svg width="16" height="16"></svg></button>
      <button type="button" class="send-button"><svg width="16" height="16"></svg></button>
    </span>
  </div>
</form>`;

const CASES = [
  ['Balanced', 'Gemini Neon', 'High'],
  ['균형', 'Gemini Neon', 'High'],
  ['Swarm', 'Claude Opus 4.7', 'XHigh'],
];

async function openPage(t) {
  const styles = await build({
    stdin: {
      resolveDir: fileURLToPath(new URL('.', import.meta.url)),
      loader: 'css',
      contents:
        '@import "./font-faces.css"; @import "./ui/tokens.css"; @import "./styles.css"; @import "./desktop.css"; @import "./mobile-web-runtime.css";',
    },
    outfile: 'composer-route-label-mobile.css',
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
  const show = async ({ phone, width, skin = false, ...row }) => {
    await page.setViewport({ width, height: 800 });
    const marks = `${phone ? ' data-mixdog-mobile-tabs' : ''}${skin ? ' data-mixdog-skin="test"' : ''}`;
    await page.setContent(`<!doctype html><html${marks}><body style="margin:0">
      <main class="workspace" style="width:100vw;height:700px">
        <section class="conversation" style="height:700px;justify-content:flex-end">
          <div class="composer-region">${bar(row)}<div class="composer-model-line"></div></div>
        </section>
      </main></body></html>`);
    await page.addStyleTag({ content: styles.outputFiles[0].text });
    await page.evaluate(() => document.fonts.ready);
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    return page.evaluate(() => {
      const box = (selector) => document.querySelector(selector)?.getBoundingClientRect().toJSON() ?? null;
      const cut = (selector) => {
        const element = document.querySelector(selector);
        if (!element) return false;
        const rect = element.getBoundingClientRect();
        // An element clipped by an ancestor's overflow: its right edge past the nearest clipping box.
        let clipped = element.scrollWidth > element.clientWidth + 0.5;
        for (let parent = element.parentElement; parent && !clipped; parent = parent.parentElement) {
          const style = getComputedStyle(parent);
          if (style.overflowX !== 'visible' && rect.right > parent.getBoundingClientRect().right + 0.5) clipped = true;
        }
        return clipped;
      };
      const workflow = document.querySelector('.composer-route-label-workflow');
      const effort = '.model-route-label-effort, .persistent-label';
      // The trigger font's own word space, as the desktop's inline label draws it.
      const probe = document.createElement('span');
      document.querySelector('.model-route-label-model').append(probe);
      probe.textContent = 'a a';
      const spaced = probe.getBoundingClientRect().width;
      probe.textContent = 'aa';
      const wordSpace = spaced - probe.getBoundingClientRect().width;
      probe.remove();
      return {
        workflowShown:
          Boolean(workflow) &&
          getComputedStyle(workflow).display !== 'none' &&
          workflow.getBoundingClientRect().width > 0,
        labelDisplay: getComputedStyle(document.querySelector('.model-route-label')).display,
        modeCut: cut('.composer-route-label > span'),
        modelNameCut: cut('.model-route-label-model'),
        effortCut: cut(effort),
        fastCut: cut('.model-route-label-fast'),
        wordSpace,
        nameFloor:
          Number.parseFloat(getComputedStyle(document.querySelector('.model-route-label-model')).minWidth) || 0,
        controls: box('.composer-model-line-controls'),
        label: box('.composer-route-label'),
        model: box('.model-trigger'),
        modelName: box('.model-route-label-model'),
        effort: box(effort),
        gauge: box('.composer-model-aside'),
        plus: box('.composer-tool'),
        mic: box('.composer-mic'),
        send: box('.send-button'),
        discard: box('.composer-dictation-discard'),
      };
    });
  };
  return show;
}

const inRow = (r) => {
  const centre = (rect) => (rect.top + rect.bottom) / 2;
  const label = r.label ?? { ...r.plus, left: r.plus.right };
  return (
    label.left >= r.plus.right - 0.5 &&
    r.model.left >= label.right - 0.5 &&
    (r.gauge ?? r.model).right <= (r.discard ?? r.mic).left + 0.5 &&
    [label, r.model, r.mic, r.send].every((rect) => Math.abs(centre(rect) - centre(r.plus)) < 2)
  );
};

test('phone card row: the delegation mode, model and effort without the workflow name, effort never cut', async (t) => {
  const show = await openPage(t);
  for (const width of [360, 390, 412, 430]) {
    for (const [mode, model, effort] of CASES) {
      const r = await show({ phone: true, width, mode, model, effort });
      const at = `${width}px ${mode} / ${model} ${effort}: ${JSON.stringify(r)}`;
      assert.equal(r.workflowShown, false, `no workflow name, ${at}`);
      assert.equal(r.modeCut, false, `the mode whole, ${at}`);
      assert.equal(r.effortCut, false, `the effort whole, ${at}`);
      assert.ok(inRow(r), `+, mode, model, mic and send in one row without overlap, ${at}`);
      // Where the row runs short the model name gives way first, and keeps a readable stub.
      assert.ok(r.modelName.width >= 24, `the model name keeps room, ${at}`);
      assert.ok(Math.abs(r.effort.left - r.modelName.right - r.wordSpace) < 0.5, `a word space apart, ${at}`);
    }
  }
  // The reported phone (1080 device px at 2.625 = 411 CSS px): nothing is cut.
  const reported = await show({ phone: true, width: 412, mode: 'Balanced', model: 'Gemini Neon', effort: 'High' });
  assert.equal(reported.modelNameCut, false, JSON.stringify(reported));
});

test('phone card row: a long mode name takes at most half the cluster, the model pill the rest', async (t) => {
  const show = await openPage(t);
  const r = await show({ phone: true, width: 360, mode: 'Collaborative', model: 'Gemini Neon', effort: 'High' });
  assert.equal(r.workflowShown, false);
  assert.equal(r.effortCut, false, JSON.stringify(r));
  assert.ok(r.label.width <= r.controls.width / 2 + 0.5, JSON.stringify(r));
  assert.ok(inRow(r), JSON.stringify(r));
});

test('desktop card row: unchanged, "workflow · mode" and the model label in full', async (t) => {
  const show = await openPage(t);
  for (const width of [480, 900]) {
    const r = await show({ phone: false, width, mode: 'Balanced', model: 'Gemini Neon', effort: 'High' });
    const at = `${width}px: ${JSON.stringify(r)}`;
    assert.equal(r.workflowShown, true, at);
    assert.ok(!['flex', 'grid'].includes(r.labelDisplay), `the phone's label layout stays off the desktop, ${at}`);
    assert.deepEqual([r.modeCut, r.modelNameCut, r.effortCut], [false, false, false], at);
    assert.ok(inRow(r), at);
  }
});

// A route with Fast, a take's discard beside the mic and a Persistent chip under a skin crowd the 360/390 row: the name
// goes down to its stub before the mode gives way, and the effort and Fast stay whole.
test('phone card row: crowded, the model name keeps its stub before the mode yields, effort and Fast never cut', async (t) => {
  const show = await openPage(t);
  for (const width of [360, 390]) {
    for (const extra of [
      { fast: true },
      { discard: true },
      { fast: true, discard: true },
      { persistent: true, skin: true },
    ]) {
      for (const mode of ['Balanced', 'Collaborative', '균형']) {
        const r = await show({ phone: true, width, mode, model: 'Gemini Neon', effort: 'XHigh', ...extra });
        const at = `${width}px ${mode} ${JSON.stringify(extra)}: ${JSON.stringify(r)}`;
        assert.equal(r.workflowShown, false, at);
        assert.deepEqual([r.effortCut, r.fastCut], [false, false], `effort and Fast whole, ${at}`);
        assert.ok(inRow(r), `one row without overlap, ${at}`);
        assert.ok(r.modelName.width >= r.nameFloor - 0.5, `the name keeps its stub, ${at}`);
        // A mode cut below its half of the cluster was cut for room: the name had already given way.
        if (r.modeCut && r.label.width < r.controls.width / 2 - 0.5) {
          assert.ok(r.modelName.width <= r.nameFloor + 0.5, `the name gave way first, ${at}`);
        }
        // A skin's Persistent chip takes back its own 4px padding, as on the desktop; the word space stays outside it.
        if (extra.persistent) assert.ok(r.effort.left - r.modelName.right >= r.wordSpace - 4 - 0.5, at);
      }
    }
  }
});

// Past what even the mode's whole room frees, the pill is cut at the cluster's edge rather than drawn over the discard
// or the mic. Without a mode label (the "simple" style, with the gauge in the row) the pill shrinks as it always did.
test('phone card row: too narrow even for the pill, it is cut at the cluster, never over the discard or the mic', async (t) => {
  const show = await openPage(t);
  for (const row of [
    { mode: 'Balanced', effort: 'Auto (XHigh)', fast: true, discard: true },
    { mode: null, effort: 'Auto (XHigh)', fast: true, discard: true, gauge: true },
    { mode: null, effort: 'XHigh', fast: true, gauge: true },
  ]) {
    const r = await show({ phone: true, width: 360, model: 'Gemini Neon', ...row });
    const at = `${JSON.stringify(row)}: ${JSON.stringify(r)}`;
    assert.ok(r.controls.right <= (r.discard ?? r.mic).left + 0.5, `the cluster ends before the discard or mic, ${at}`);
    if (r.gauge) assert.ok(inRow(r), at);
    assert.equal(r.effortCut, false, `the effort still whole, ${at}`);
  }
});
