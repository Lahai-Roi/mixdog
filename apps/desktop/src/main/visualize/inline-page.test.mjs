import assert from 'node:assert/strict';
import test from 'node:test';

import { inlinePageFiles } from './inline-page.ts';
import { chartPageDocument, INLINE_CHART_RENDERED, withHtmlThemePrelude } from '../../shared/visualize-inline-page.ts';

test('a chart page carries its option as data and the bundled library by file', async () => {
  const files = await inlinePageFiles(
    { kind: 'chart', source: '{"title":{"text":"</script><b>"}}' },
    async () => 'window.echarts={};'
  );
  assert.deepEqual(Object.keys(files).sort(), ['echarts.js', 'index.html']);
  const page = files['index.html'].body.toString();
  assert.match(page, /<script src="echarts\.js"><\/script>/);
  // The option can neither close its block nor inject markup.
  assert.equal(page.includes('</script><b>'), false);
  assert.match(
    page,
    /<script type="application\/json" id="option">\{"title":\{"text":"\\u003c\/script>\\u003cb>"\}\}<\/script>/
  );
  assert.equal(files['echarts.js'].body.toString(), 'window.echarts={};');
  assert.doesNotMatch(page, /https?:\/\//, 'no CDN or any other address');
  // Bad JSON is reported by the page itself.
  assert.match(page, /Invalid chart JSON/);

  const html = await inlinePageFiles({ kind: 'html', source: '<h1>x</h1><script>1</script>' });
  assert.deepEqual(Object.keys(html), ['index.html']);
  const body = html['index.html'].body.toString();
  assert.ok(body.endsWith('<h1>x</h1><script>1</script>'), 'the author markup follows the prelude unchanged');
  assert.ok(body.startsWith('<style data-mixdog-theme>'));
});

test('an html sketch gets a zero-specificity app-theme base the author overrides', () => {
  const base = withHtmlThemePrelude('<p>x</p>');
  assert.match(base, /--mx-bg-base:#fff/);
  assert.match(base, /--mx-bg:var\(--mx-bg-base\)/);
  assert.match(base, /--mx-card:var\(--mx-surface\)/);
  assert.match(base, /--mx-success:#077528/);
  assert.match(base, /--mx-danger:#c8201f/);
  assert.match(base, /prefers-color-scheme:dark/);
  assert.match(base, /:where\(button,input,select,textarea\)\{font:inherit/);
  // Every selector sits under :where(), so author CSS always wins.
  const css = base.slice(base.indexOf('>') + 1, base.indexOf('</style>'));
  const selectors = css
    .replace(/@media[^{]*\{/, '')
    .split('}')
    .map((rule) => rule.split('{')[0].trim())
    .filter(Boolean);
  assert.ok(
    selectors.every((selector) => selector.startsWith(':where(')),
    selectors.join(' | ')
  );
  // Placement keeps standards mode and a real head.
  assert.match(
    withHtmlThemePrelude('<!doctype html><html><head><title>t</title></head><body/></html>'),
    /<head><style data-mixdog-theme>/
  );
  assert.match(
    withHtmlThemePrelude('<!doctype html><html><body>b</body></html>'),
    /<html><head><style data-mixdog-theme>[\s\S]*<\/head><body>/
  );
  assert.ok(withHtmlThemePrelude('<!DOCTYPE html><p>x</p>').startsWith('<!DOCTYPE html><style data-mixdog-theme>'));
});

