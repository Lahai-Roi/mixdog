import test from 'node:test';
import assert from 'node:assert/strict';

import remarkMath from 'remark-math';
import remarkParse from 'remark-parse';
import { unified } from 'unified';

import {
  createStreamingMarkdownCache,
  markdownBlockStarts,
  resolveStreamingMarkdownChunks,
} from './streaming-markdown';

const chunksOf = (parts) => parts.added.map((block) => block.text);

// The renderer's block structure: display math is a block (markdown-ast).
const parser = unified().use(remarkParse).use(remarkMath);

function remarkBlockStarts(text) {
  return parser
    .parse(text)
    .children.map((child) => Number(child.position?.start.offset))
    .filter((offset) => Number.isFinite(offset) && offset >= 0);
}

const REPRESENTATIVE = {
  'code fences': [
    'Intro paragraph.',
    '',
    '```ts',
    'const a = 1;',
    '',
    'const b = `x`;',
    '```',
    'After the fence.',
    '',
    '~~~',
    'raw ``` inside',
    '~~~',
    '',
    '````md',
    '```js',
    'nested',
    '```',
    '````',
    '  ```',
    '  indented fence',
    '  ```',
    'Done.',
  ].join('\n'),
  lists: [
    'Steps:',
    '1. First',
    '2. Second',
    '   - nested a',
    '   - nested b',
    '',
    '     continued paragraph',
    '3. Third',
    'lazy line',
    '',
    '- bullet',
    '* star',
    '+ plus',
    '',
    '- [ ] task',
    '- [x] done',
    '',
    '',
    '- after two blanks',
    '10) ten',
    '11) eleven',
    'text after',
    '-',
    '',
    '  empty item then indented',
    'Para',
    '2. cannot interrupt',
    '1. can interrupt',
  ].join('\n'),
  tables: [
    '| Name | Value |',
    '| --- | ---: |',
    '| a | 1 |',
    '| b | 2 |',
    '',
    'Text under the table.',
    '| x |',
    '|---|',
    '- | y |',
  ].join('\n'),
  math: ['Inline $x^2$ math.', '', '$$', '\\int_0^1 x\\,dx', '$$', 'After math.', '', '$$ a+b $$', '\\[ x \\]'].join(
    '\n'
  ),
  'nested quotes': [
    '> Quote level one',
    '> > Level two',
    '> > - item in quote',
    '> > ```',
    '> > code in quote',
    '> > ```',
    '> back to one',
    'lazy continuation',
    '',
    '> new quote',
    '>',
    '>     quoted code',
    '    lazy indented line',
    '> - a',
    '<span>lazy tag</span>',
    'next',
    '',
    'plain',
  ].join('\n'),
  'fence in a list item': [
    '1. Install:',
    '',
    '   ```bash',
    '   npm i',
    '',
    '   npm run build',
    '   ```',
    '',
    '2. Next step',
    '',
    '> quoted:',
    '>',
    '> ```',
    '> code',
    '> ```',
    'After.',
  ].join('\n'),
  'unfinished fence': [
    'Here is the script:',
    '',
    '```python',
    'def main():',
    "    print('hi')",
    '',
    '    return 0',
    '',
  ].join('\n'),
  'headings, html and definitions': [
    '# Title',
    'Setext',
    '======',
    '---',
    '***',
    '<details>',
    '<summary>More</summary>',
    '',
    'Hidden',
    '</details>',
    '<!-- note',
    'still comment -->',
    '[ref]: https://example.com "Title"',
    '[ref2]: <https://x.y>',
    "  'multi-line title'",
    'See [ref].',
    '',
    '[only]: /definition',
    '===',
    'Underline after definitions',
    '---',
    '',
    '    indented code',
    '',
    '    more code',
    '한국어 문단입니다.\r',
    '\r',
    '## CRLF heading\r',
    '\tTabbed code',
  ].join('\n'),
};

test('block starts match remark-parse on generated markdown', () => {
  const fragments = [
    '',
    '',
    'text',
    '  indented text',
    '- item',
    '* item',
    '+ item',
    '-',
    '- ',
    '1. one',
    '2. two',
    '1) paren',
    '01. zero',
    '  - nested',
    '    - deep',
    '> quote',
    '> > nested',
    '>',
    '> - q item',
    '>     qcode',
    '# head',
    '#nohead',
    '```',
    '```js',
    '``` `x`',
    '~~~',
    '    code',
    '\tcode',
    '\t- tab',
    '***',
    '---',
    '===',
    '- - -',
    '<div>',
    '</div>',
    '<!-- c',
    '-->',
    '<x>',
    '<a href="x">',
    '<a href=/x>',
    '<script>',
    '</script>',
    '<?php',
    '[a]: /u',
    '[b]: <u> "t"',
    '[c]:',
    '  /dest',
    '"title"',
    '[link](x) y',
    '| a | b |',
    '|---|---|',
    '$$',
    'x^2',
    '1.',
    '*',
    '> ```',
    '- ```',
    '  code in item',
    '      code in item',
  ];
  let seed = 20260925;
  const random = (limit) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % limit;
  };
  for (let sample = 0; sample < 3000; sample += 1) {
    const lines = Array.from({ length: 1 + random(14) }, () => fragments[random(fragments.length)]);
    const text = lines.join(random(8) ? '\n' : '\r\n') + (random(3) ? '' : '\n');
    assert.deepEqual(markdownBlockStarts(text), remarkBlockStarts(text), JSON.stringify(text));
  }
});

test('character-by-character streaming keeps identical frozen boundaries across representative markdown', () => {
  const nonRetracting = new Set(['code fences', 'tables', 'math', 'unfinished fence']);
  for (const [name, text] of Object.entries(REPRESENTATIVE)) {
    const cache = createStreamingMarkdownCache();
    let frozen = '';
    for (let end = 0; end <= text.length; end += 1) {
      const prefix = text.slice(0, end);
      const parts = resolveStreamingMarkdownChunks(prefix, cache);
      for (const chunk of parts.added) {
        assert.equal(chunk.start, frozen.length, `${name} @${end}: contiguous start`);
        frozen += chunk.text;
      }
      assert.equal(frozen + parts.unstableText, prefix, `${name} @${end}: full text preserved`);
      if (nonRetracting.has(name)) {
        const starts = markdownBlockStarts(prefix);
        // A block is cut off with the white space in front of it.
        const expectedSplit = starts.length > 1 ? prefix.slice(0, starts.at(-1)).replace(/[ \t]+$/, '').length : 0;
        assert.equal(frozen.length, expectedSplit, `${name} @${end}: frozen boundary`);
        assert.equal(parts.unstableText, prefix.slice(expectedSplit), `${name} @${end}: unstable tail`);
      }
    }
  }
});

test('mid-line streaming appends on long non-fenced blocks reuse cached boundaries without rescanning', () => {
  const baseLines = Array.from({ length: 200 }, (_, i) => `- item ${i}: detailed entry`).join('\n');
  const cache = createStreamingMarkdownCache();
  let stream = `${baseLines}\n- item 200: start`;
  resolveStreamingMarkdownChunks(stream, cache);
  const scansBefore = cache.boundaryScans;
  for (const token of [' word1', ' word2', ' word3', ' word4']) {
    stream += token;
    const parts = resolveStreamingMarkdownChunks(stream, cache);
    assert.equal(parts.added.length, 0);
  }
  assert.equal(cache.boundaryScans, scansBefore, 'no full rescan on mid-line appends');

  stream += '\n\n# Next section';
  const after = resolveStreamingMarkdownChunks(stream, cache);
  assert.equal(cache.boundaryScans, scansBefore + 1, 'crossing newline rescans once');
  assert.equal(after.added.length, 1);
  assert.equal(after.unstableText, '# Next section');
});

test('reference-definition continuation title followed by extra text rescans mid-line and splits cleanly', () => {
  const cache = createStreamingMarkdownCache();
  const opening = resolveStreamingMarkdownChunks('[a]: /url\n"Title"', cache);
  assert.deepEqual(chunksOf(opening), []);
  assert.equal(opening.unstableText, '[a]: /url\n"Title"');

  const split = resolveStreamingMarkdownChunks('[a]: /url\n"Title" more', cache);
  assert.deepEqual(chunksOf(split), ['[a]: /url\n']);
  assert.equal(split.unstableText, '"Title" more');
});
