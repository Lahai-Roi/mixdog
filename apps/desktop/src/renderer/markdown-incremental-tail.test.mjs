import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import { installTestDom } from './test-support/test-dom.mjs';
import { loadMarkdownMathSupport, parseMarkdownToHast } from './markdown-ast';
import { finishDocument, LiveMarkdownDocument } from './markdown-document';
import { markdownElements } from './markdown-held-elements';
import { LiveParseBudget } from './live-parse-budget';
import { MarkdownDocumentView } from './MarkdownDocumentView';
import { MarkdownResponse } from './MarkdownResponse';
import { MarkdownSessionContext } from './MarkdownLink';
import { preloadSyncMarkdownParser } from './markdown-worker-client';
import { _runIdleReclaimForTest } from './idle-reclaim';
import { totalBudgetedChars } from './renderer-cache-budget';

function collectUnits(page, out = []) {
  for (const item of page.items) {
    if ('items' in item) collectUnits(item, out);
    else out.push(item);
  }
  return out;
}

const textOf = (node) => (node.type === 'text' ? String(node.value ?? '') : (node.children ?? []).map(textOf).join(''));

function renderPagesHtml(dom, pages) {
  act(() => {
    dom.root.render(
      React.createElement(
        MarkdownSessionContext.Provider,
        { value: 'test-session' },
        React.createElement(MarkdownDocumentView, {
          root: pages,
          fadeTimeline: null,
          copyControl: () => null,
        })
      )
    );
  });
  const html = dom.document.querySelector('#root')?.innerHTML ?? '';
  act(() => dom.root.render(null));
  return html;
}

function makeCountingParsers() {
  let chars = 0;
  let calls = 0;
  const sync = (source) => {
    chars += source.length;
    calls += 1;
    return parseMarkdownToHast(source);
  };
  return {
    parsers: {
      budget: new LiveParseBudget(queueMicrotask),
      sync: () => sync,
      block: async (source) => parseMarkdownToHast(source),
      open: async (source) => parseMarkdownToHast(source),
    },
    stats: () => ({ chars, calls }),
  };
}

/** `text` read from history: the page of its whole parse. */
const wholePage = (text) => finishDocument(null, parseMarkdownToHast(text), text.length);

/** Streams `chunks`, each shown and flushed as a row does, and settles them as MarkdownResponse does: from the live blocks
 *  when the document offers that (`direct`), else from the whole reply's parse. Either way it shows that parse. */
async function settle(dom, chunks, label) {
  const { parsers } = makeCountingParsers();
  const doc = new LiveMarkdownDocument(() => {}, parsers, `inc:${label}`);
  let text = '';
  for (const chunk of chunks) {
    text += chunk;
    doc.update(text, 0);
    doc.flush();
    await new Promise(setImmediate);
  }
  const live = renderPagesHtml(dom, doc.current());
  const direct = doc.finish(text);
  const page = direct ?? finishDocument(doc.current(), parseMarkdownToHast(text), text.length);
  assert.equal(
    renderPagesHtml(dom, page),
    renderPagesHtml(dom, wholePage(text)),
    `${label}: settles as its whole parse`
  );
  doc.retire();
  return { direct: direct !== null, live };
}
/** `text` in pieces that end at each of `cuts`. */
const cutAt = (text, ...cuts) => [0, ...cuts].map((from, at) => text.slice(from, cuts[at] ?? text.length));
const byLetter = (text) => [...text];

test('incremental fenced code block preserves finished chunk identity and matches whole parse', async (t) => {
  t.mock.method(performance, 'now', () => 0);
  const dom = installTestDom(t, { rootId: 'root' });
  await preloadSyncMarkdownParser();
  const { parsers, stats } = makeCountingParsers();
  const lines = [
    '```ts',
    '/* multi-line',
    '   comment block */',
    ...Array.from({ length: 95 }, (_, i) => `export const value${i} = \`item-${i}\`;`),
    '```',
    '',
    'Closing note.',
  ];
  const full = lines.join('\n');
  const doc = new LiveMarkdownDocument(() => {}, parsers, 'inc:fence');

  let acc = '';
  let chunk0AfterLine50 = null;
  for (let i = 0; i < lines.length; i += 1) {
    acc += (i > 0 ? '\n' : '') + lines[i];
    const page = doc.update(acc, 0);
    if (i === 55) {
      const units = collectUnits(page);
      const code = units[0]?.node?.children?.[0];
      chunk0AfterLine50 = code?.children?.[0] ?? null;
      assert.equal(chunk0AfterLine50?.type, 'root', 'finished 40-line code chunk is wrapped as a root fragment');
    }
    if (i === 90) {
      const units = collectUnits(page);
      const code = units[0]?.node?.children?.[0];
      assert.equal(code?.children?.[0], chunk0AfterLine50, 'finished 40-line code chunk keeps exact AST identity');
    }
  }

  assert.ok(stats().chars < full.length * 3, `parse volume stays linear (${stats().chars} vs ${full.length})`);
  const finished = doc.finish(full);
  assert.ok(finished, 'direct live-to-settled completion succeeds');
  assert.equal(renderPagesHtml(dom, finished), renderPagesHtml(dom, wholePage(full)));
  doc.retire();
});

test('incremental table preserves completed row identity and matches whole parse', async (t) => {
  t.mock.method(performance, 'now', () => 0);
  const dom = installTestDom(t, { rootId: 'root' });
  await preloadSyncMarkdownParser();
  const { parsers, stats } = makeCountingParsers();
  const header = ['| Col A | Col B | Col C | Col D |', '| --- | --- | --- | --- |'];
  const rows = Array.from(
    { length: 32 },
    (_, i) => `| row-${i} | value-${i} with **bold** text | \`code_${i}\` | note number ${i} padding text |`
  );
  const full = [...header, ...rows, '', 'After the table.'].join('\n');

  const doc = new LiveMarkdownDocument(() => {}, parsers, 'inc:table');
  let acc = `${header.join('\n')}\n${rows[0]}\n`;
  let page = doc.update(acc, 0);
  const firstRowNode = collectUnits(page)[0]
    ?.node?.children?.find((c) => c.tagName === 'tbody')
    ?.children?.find((c) => c.type === 'element' && c.tagName === 'tr');
  assert.ok(firstRowNode, 'initial body row parsed');

  for (let i = 1; i < rows.length; i += 1) {
    acc += `${rows[i]}\n`;
    page = doc.update(acc, 0);
  }
  const tbodyBeforeFreeze = collectUnits(page)[0]?.node?.children?.find((c) => c.tagName === 'tbody');
  const keptFirstRow = tbodyBeforeFreeze?.children?.find((c) => c.type === 'element' && c.tagName === 'tr');
  assert.equal(keptFirstRow, firstRowNode, 'finished table row keeps exact AST object identity');

  acc += '\nAfter the table.';
  doc.update(acc, 0);
  assert.equal(doc.pendingParse(), false, 'frozen table reuses incremental AST without worker parse');
  assert.ok(stats().chars < full.length * 4, `table parse stays near-linear (${stats().chars} vs ${full.length})`);

  const finished = doc.finish(full);
  assert.ok(finished, 'table document settles directly');
  assert.equal(renderPagesHtml(dom, finished), renderPagesHtml(dom, wholePage(full)));
  doc.retire();
});

test('incremental list preserves finished items across tight, nested, task, and loose transitions', async (t) => {
  t.mock.method(performance, 'now', () => 0);
  const dom = installTestDom(t, { rootId: 'root' });
  await preloadSyncMarkdownParser();
  const { parsers } = makeCountingParsers();
  const lines = [
    '- First **item** with `code`',
    '- Second item',
    '  - Nested child A',
    '  - [x] Nested task B',
    '- Third item',
  ];
  const doc = new LiveMarkdownDocument(() => {}, parsers, 'inc:list');

  let acc = `${lines[0]}\n`;
  let page = doc.update(acc, 0);
  const firstLi = collectUnits(page)[0]?.node?.children?.find((c) => c.tagName === 'li');
  assert.ok(firstLi, 'first list item parsed');

  for (let i = 1; i < lines.length; i += 1) {
    acc += `${lines[i]}\n`;
    page = doc.update(acc, 0);
  }
  const finalList = collectUnits(page)[0]?.node;
  const keptFirstLi = finalList?.children?.find((c) => c.tagName === 'li');
  assert.equal(keptFirstLi, firstLi, 'completed sibling <li> keeps exact AST identity');

  // Introducing a blank line turns the tight list loose and must wrap items in <p>.
  const looseFull = `${acc}\n- Fourth loose item`;
  const loosePage = doc.update(looseFull, 0);
  const looseFirstLi = collectUnits(loosePage)[0]?.node?.children?.find((c) => c.tagName === 'li');
  assert.ok(
    looseFirstLi?.children?.some((c) => c.tagName === 'p'),
    'tight-to-loose transition falls back to full re-parse and wraps items in <p>'
  );
  const finished =
    doc.finish(looseFull) ?? finishDocument(doc.current(), parseMarkdownToHast(looseFull), looseFull.length);
  assert.equal(renderPagesHtml(dom, finished), renderPagesHtml(dom, wholePage(looseFull)));
  doc.retire();
});

test('incremental paragraph keeps completed inline elements by identity and falls back on newlines', async (t) => {
  t.mock.method(performance, 'now', () => 0);
  const dom = installTestDom(t, { rootId: 'root' });
  await preloadSyncMarkdownParser();
  const { parsers } = makeCountingParsers();
  const doc = new LiveMarkdownDocument(() => {}, parsers, 'inc:para');

  const p1 = 'See [docs](https://example.com) and **bold** text here ';
  const page1 = doc.update(p1, 0);
  const pNode1 = collectUnits(page1)[0]?.node;
  const link1 = pNode1?.children?.find((c) => c.tagName === 'a');
  const strong1 = pNode1?.children?.find((c) => c.tagName === 'strong');
  assert.ok(link1 && strong1, 'initial inline elements parsed');

  const p2 = `${p1}followed by more words and \`inlineCode\`.`;
  const page2 = doc.update(p2, 0);
  const pNode2 = collectUnits(page2)[0]?.node;
  assert.equal(
    pNode2?.children?.find((c) => c.tagName === 'a'),
    link1,
    'completed link keeps exact AST identity'
  );
  assert.equal(
    pNode2?.children?.find((c) => c.tagName === 'strong'),
    strong1,
    'completed emphasis keeps exact AST identity'
  );

  const finished = doc.finish(p2);
  assert.ok(finished, 'the paragraph settles directly');
  assert.equal(renderPagesHtml(dom, finished), renderPagesHtml(dom, wholePage(p2)));

  // Adding a setext heading underline on a new line must re-parse as <h2>.
  const headingPage = doc.update(`${p2}\n---\n`, 0);
  assert.equal(collectUnits(headingPage)[0]?.node?.tagName, 'h2', 'newline falls back so setext heading parses');
  doc.retire();
});

test('math KaTeX HAST preserves source position and direct finish respects advance and refdef guards', async () => {
  await preloadSyncMarkdownParser();
  await loadMarkdownMathSupport();
  const { parsers } = makeCountingParsers();

  const mathA = 'Inline $$x^2 + 1$$ value.\n\n$$\n\\begin{aligned}\na &= b + c\n\\end{aligned}\n$$\n\nDone.';
  const root1 = parseMarkdownToHast(mathA);
  const root2 = parseMarkdownToHast(mathA);
  const mathBlock1 = root1.children.find((c) => c.type === 'element' && c.tagName === 'span');
  const mathBlock2 = root2.children.find((c) => c.type === 'element' && c.tagName === 'span');
  assert.ok(mathBlock1?.offset !== undefined, 'display math preserves source offset');
  assert.equal(mathBlock1.offset, mathBlock2?.offset, 'cached KaTeX HAST preserves source offset');

  const doc = new LiveMarkdownDocument(() => {}, parsers, 'inc:finish');
  const prefix = mathA.slice(0, mathA.length - 5);
  doc.update(prefix, 0);
  assert.equal(doc.finish(mathA, false), null, 'finish(text, false) refuses unadvanced trailing text');
  const assembled = doc.finish(mathA, true);
  assert.ok(assembled, 'finish(text, true) advances remaining streamed suffix and assembles directly');
  doc.retire();

  const refText = 'See [ref].\n\n[ref]: https://example.com';
  const refDoc = new LiveMarkdownDocument(() => {}, parsers, 'inc:ref');
  refDoc.update(refText, 0);
  assert.equal(refDoc.canFinish(refText), false, 'link reference definitions disable direct block assembly');
  refDoc.retire();
});

test('a typeset formula written to after its parse shows as it was in the next one, idle or not', async () => {
  await preloadSyncMarkdownParser();
  await loadMarkdownMathSupport();
  const text = 'Inline $$x^2 + \\frac{a}{b}$$ and\n\n$$\ny = z\n$$';
  const first = parseMarkdownToHast(text);
  const clean = JSON.stringify(first);
  const spoil = (node) => {
    if (node.properties) {
      if (Array.isArray(node.properties.className)) node.properties.className.push('spoilt');
      node.properties.title = 'spoilt';
    }
    if (typeof node.value === 'string') node.value = 'spoilt';
    for (const child of node.children ?? []) spoil(child);
    node.children?.pop();
  };
  for (const root of [first, parseMarkdownToHast(text)]) {
    spoil(root);
    assert.equal(JSON.stringify(parseMarkdownToHast(text)), clean);
  }
  const held = totalBudgetedChars();
  _runIdleReclaimForTest();
  assert.ok(
    totalBudgetedChars() < held,
    'the formulas kept count against the cache budget, and an idle app lets them go'
  );
  assert.equal(JSON.stringify(parseMarkdownToHast(text)), clean);
});

test('a list number or a rule cut in two as it arrives settles as one list or one rule, however the pieces fell', async (t) => {
  t.mock.method(performance, 'now', () => 0);
  const dom = installTestDom(t, { rootId: 'root' });
  await preloadSyncMarkdownParser();
  for (const text of [
    '1. first\n\n2. second',
    '- a\n\n- b\n\nend',
    'before\n\n* * *\n\nafter',
    '* a\n\n* * *\n\n* b',
  ]) {
    for (let cut = 1; cut < text.length; cut += 1)
      await settle(dom, cutAt(text, cut), `${JSON.stringify(text)} at ${cut}`);
    await settle(dom, byLetter(text), `${JSON.stringify(text)} by letter`);
  }
});

test('a block whose own parse took back what it had shown settles as the whole reply parses', async (t) => {
  t.mock.method(performance, 'now', () => 0);
  const dom = installTestDom(t, { rootId: 'root' });
  await preloadSyncMarkdownParser();
  for (const text of [
    '- [ ] a\n- [x] b\n\n- [ ] **c**\n\nend',
    'one\n\n---text\n\nend',
    'one\n\n---\n\nend',
    'title\n---\n\nend',
    '1. [ ] a\n\n2. *b*\n\n### end',
  ]) {
    for (let cut = 1; cut < text.length; cut += 1)
      await settle(dom, cutAt(text, cut), `${JSON.stringify(text)} at ${cut}`);
    await settle(dom, byLetter(text), `${JSON.stringify(text)} by letter`);
  }
});

test('a line of backticks shorter than its fence is code, and the last line of a fence never closed is highlighted', async (t) => {
  t.mock.method(performance, 'now', () => 0);
  const dom = installTestDom(t, { rootId: 'root' });
  await preloadSyncMarkdownParser();
  const inner = '````md\nbefore\n```\ninside\n```\nafter\n````\n\nend';
  for (const chunks of [byLetter(inner), inner.split(/(?<=\n)/), cutAt(inner, inner.indexOf('```\ninside') + 3)])
    await settle(dom, chunks, 'shorter run');
  const open = '```ts\nconst a = 1;\nconst b = "two";';
  const shown = await settle(dom, byLetter(open), 'open fence');
  assert.ok(shown.direct, 'a fence never closed settles from its own parse');
  for (const tail of ['````md\ntext\n```', '```ts\nconst a = 1;\n   ', '~~~js\nlet a;\n~~', '```js\n`'])
    await settle(dom, byLetter(tail), JSON.stringify(tail));
});

test('a file named in the last paragraph keeps the line its suffix gives, wherever the suffix was cut', async (t) => {
  t.mock.method(performance, 'now', () => 0);
  const dom = installTestDom(t, { rootId: 'root' });
  await preloadSyncMarkdownParser();
  for (const suffix of [' (line 269)', ':269', '#L269', ' (lines 12-40)', ' (269줄)']) {
    for (const name of ['`src/app.ts`', '[app](src/app.ts)', 'src/app.ts']) {
      const text = `The fix is in **one** place, ${name}${suffix} and it is small.`;
      const from = text.indexOf(name) + name.length;
      const whole = renderPagesHtml(dom, wholePage(text));
      for (let cut = from; cut <= from + suffix.length; cut += 1) {
        const { live } = await settle(dom, cutAt(text, cut), `${name}${suffix} at ${cut - from}`);
        assert.equal(live, whole, `${name}${suffix} at ${cut - from}: shown so before it ends`);
      }
      const { live } = await settle(dom, byLetter(text), `${name}${suffix} by letter`);
      assert.equal(live, whole, `${name}${suffix} by letter: shown so before it ends`);
    }
  }
});

test('code whose strings, tags and parameters run over lines settles highlighted as its whole block is', async (t) => {
  t.mock.method(performance, 'now', () => 0);
  const dom = installTestDom(t, { rootId: 'root' });
  await preloadSyncMarkdownParser();
  const pad = (line, count = 45) => Array.from({ length: count }, (_, at) => line(at)).join('\n');
  const samples = {
    go: `package main\n\nvar q = \`SELECT "a\nif x { return }\n\`\n\nfunc f(\n\ta int,\n\tb string,\n) error {\n\treturn nil\n}\n${pad((n) => `var v${n} = "x${n}"`)}`,
    java: `class A {\n  String s = """\n    if (x) { return "y"; }\n    """;\n  void f(\n      int a,\n      String b) {\n    return;\n  }\n${pad((n) => `  int v${n} = ${n};`)}\n}`,
    csharp: `var s = @"C:\\dir\nif (x) return;\n";\nvoid F(\n  int a,\n  string b) { }\n${pad((n) => `var v${n} = "x${n}";`)}`,
    tsx: `export function View({\n  title,\n  count = 1,\n}: {\n  title: string;\n  count?: number;\n}) {\n  return (\n    <Row\n      title={title}\n      style={{ width: 1 }}\n    >\n      if it is, return\n      {count > 0 && <b>{count}</b>}\n    </Row>\n  );\n}\n${pad((n) => `const v${n} = \`x\${${n}}\`;`)}`,
    ts: `function f(\n  a: string,\n  b = {\n    c: 1,\n  }\n): void {\n  /* one\n  two */\n}\n${pad((n) => `export const v${n}: number = ${n};`)}`,
    python: `def f(\n    a: int,\n    b="x",\n):\n    """doc\n    return "it"\n    """\n    return a\n${pad((n) => `v${n} = "x${n}"`)}`,
    kotlin: `val s = """\n  if (x) return\n"""\nfun f(\n  a: Int,\n  b: String = "x",\n) {\n}\n${pad((n) => `val v${n} = ${n}`)}`,
    php: `function f(\n  int $a,\n  string $b = "x"\n) {\n  return $a;\n}\n${pad((n) => `$v${n} = "x${n}";`)}`,
    cpp: `auto s = R"(\nif (x) return;\n)";\nvoid f(\n  int a,\n  std::string b) {\n}\n${pad((n) => `int v${n} = ${n};`)}`,
    json: `{\n${pad((n) => `  "v${n}": [${n}, true],`)}\n  "end": null\n}`,
    css: `/* one\ntwo */\n@media (min-width: 10px) {\n  .a,\n  .b:hover { color: red; }\n}\n${pad((n) => `.v${n} { top: ${n}px; }`)}`,
  };
  for (const [language, code] of Object.entries(samples)) {
    const closed = `\`\`\`${language}\n${code}\n\`\`\``;
    for (const text of [closed, `${closed}\n\nend`, `\`\`\`${language}\n${code}`]) {
      const { direct } = await settle(dom, text.split(/(?<=\n)/), `${language}, ${text.length}`);
      assert.ok(direct, `${language} settles without the whole reply's parse`);
    }
  }
});

test('a code block whose first parse took too long shows that parse, not its source, and goes on from it', async (t) => {
  let clock = 0;
  t.mock.method(performance, 'now', () => clock);
  await preloadSyncMarkdownParser();
  const { parsers } = makeCountingParsers();
  // The highlighter is cold: the first parse of a fence takes long, on the main thread.
  let cold = true;
  const sync = (source) => {
    if (cold && source.includes('```')) {
      cold = false;
      clock += 200;
    }
    return parseMarkdownToHast(source);
  };
  const doc = new LiveMarkdownDocument(() => {}, { ...parsers, sync: () => sync }, 'inc:cold');
  doc.update('Before.\n\n', 0);
  for (const text of ['Before.\n\n```js\nconst', 'Before.\n\n```js\nconst first = 1;\nconst second']) {
    const [, code] = collectUnits(doc.update(text, 0)).filter((unit) => unit.node?.type !== 'text');
    assert.equal(code.node?.tagName, 'pre', `${JSON.stringify(text)} shows as code`);
    doc.flush();
    await new Promise(setImmediate);
  }
  doc.retire();
});

test('two requests for the same lines of a long fence: the one that lands late is let go, and the fence still grows line by line', async (t) => {
  t.mock.method(performance, 'now', () => 0);
  await preloadSyncMarkdownParser();
  const waiting = [];
  const { parsers } = makeCountingParsers();
  const doc = new LiveMarkdownDocument(
    () => {},
    {
      ...parsers,
      open: (source) => new Promise((resolve) => waiting.push(() => resolve(parseMarkdownToHast(source)))),
    },
    'inc:stale'
  );
  const line = (n) => `export const value${n} = "item ${n} of the list";\n`;
  let text = '```ts\n';
  doc.update(text, 0);
  // More at once than the render takes: the worker is asked.
  for (let n = 0; n < 150; n += 1) text += line(n);
  doc.update(text, 0);
  doc.flush();
  assert.ok(waiting.length > 0, 'the worker was asked');
  // Lines go on arriving while each answer is awaited, so the next request is for lines the answer takes in.
  for (let round = 0; round < 60 && waiting.length > 0; round += 1) {
    if (round < 12) {
      text += line(150 + round);
      doc.update(text, 0);
      doc.flush();
    }
    for (const land of waiting.splice(0)) land();
    await new Promise(setImmediate);
    doc.update(text, 0);
    doc.flush();
  }
  const code = collectUnits(doc.current())[0].node.children[0];
  assert.equal(code.children[0].type, 'root', 'its finished lines stay in stretches of their own');
  assert.equal(doc.pendingParse(), false, 'every line is highlighted');
  doc.retire();
});

/** Streams `steps` (each the text a delivery brings) into a mounted reply whose blocks park, and settles it. After each
 *  the code shows exactly what came, and no two siblings share a key. */
async function mountedCode(t, open, steps) {
  const { root, document } = installTestDom(t, { rootId: 'root' });
  await preloadSyncMarkdownParser();
  const errors = [];
  t.mock.method(console, 'error', (...args) => errors.push(args.map(String).join(' ')));
  let text = open;
  for (const [at, step] of steps.entries()) {
    text += step;
    await act(async () => root.render(React.createElement(MarkdownResponse, { text, streaming: true })));
    assert.equal(
      document.querySelector('pre')?.textContent.trimEnd(),
      text.slice(open.length).trimEnd(),
      `delivery ${at}: the code shows what came`
    );
  }
  assert.ok(document.querySelectorAll('.markdown-code-lines').length > 1, 'its lines are drawn in stretches');
  await act(async () => root.render(React.createElement(MarkdownResponse, { text, streaming: false })));
  assert.equal(document.querySelector('pre').textContent.trimEnd(), text.slice(open.length).trimEnd(), 'settled');
  assert.deepEqual(
    errors.filter((error) => error.includes('same key')),
    []
  );
}

test('a mounted code block grown line by line shows exactly its text once a line no cut goes around has it parsed whole', async (t) => {
  // Lines 39 to 43 and 82 to 86 stay together: the stretches of lines they end in run past 40. The third 40 lines drawn
  // so hold the end of one stretch, whose lines are one element each, and the start of the next, whose lines are several.
  const together = (n) => [`files${n}=$(\n`, '  ls "$HOME"\n', '  if true; then echo a; fi\n', '  export B=1\n', ')\n'];
  const plain = (from, count) =>
    Array.from({ length: count }, (_, n) =>
      n % 2 ? `export VALUE${from + n}="text ${from + n}"\n` : `if [ -f file${from + n} ]; then echo "yes"; fi\n`
    );
  const notes = Array.from({ length: 38 }, (_, n) => `# note ${n}\n`);
  await mountedCode(t, '```bash\n', [
    ...notes,
    ...together(1),
    ...notes,
    ...together(2),
    ...plain(200, 20),
    'cat <<EOF\n',
    'if this is text; then\n',
    'EOF\n',
    ...plain(300, 3),
  ]);
});

test('a mounted code block grown line by line shows exactly its text once more lines come at once than a cut takes', async (t) => {
  const line = (n) => (n % 3 ? `export const value${n} = "text ${n}";\n` : `if (value${n}) return null;\n`);
  const together = ['function many(\n', '  first: string,\n', '  second = 2,\n', '  third = null\n', ') {}\n'];
  const lines = (from, count) => Array.from({ length: count }, (_, n) => line(from + n));
  const held = `call(function (\n${Array.from({ length: 150 }, (_, n) => `  parameter${n} = "value ${n}",\n`).join('')}`;
  await mountedCode(t, '```ts\n', [
    ...Array.from({ length: 38 }, (_, n) => `// note ${n}\n`),
    ...together,
    ...Array.from({ length: 38 }, (_, n) => `// more ${n}\n`),
    ...together,
    ...lines(200, 20),
    held,
    ') {});\n',
    ...lines(300, 3),
  ]);
});

test('an open fence whose lines no cut takes is not taken as shown whole: the worker parses all of it', async (t) => {
  t.mock.method(performance, 'now', () => 0);
  await preloadSyncMarkdownParser();
  // The render finds that out when nothing comes before them, the worker's answer when lines a cut takes do.
  for (const [first, lines] of [
    ['const first = 1;\nconst second = ', 0],
    ['const first = 1;\n', 0],
    ['const first = 1;\n', 150],
  ]) {
    const label = JSON.stringify([first, lines]);
    const { parsers } = makeCountingParsers();
    const asked = [];
    const open = async (source) => {
      asked.push(source);
      return parseMarkdownToHast(source);
    };
    const doc = new LiveMarkdownDocument(() => {}, { ...parsers, open }, `inc:no-cut:${label}`);
    const shows = (text, when) =>
      assert.equal(
        textOf(collectUnits(doc.current())[0].node).trimEnd(),
        text.slice('```ts\n'.length).trimEnd(),
        `${label}, ${when}: it shows as it is`
      );
    let text = `\`\`\`ts\n${first}`;
    doc.update(text, 0);
    doc.flush();
    text += Array.from({ length: lines }, (_, n) => `export const value${n} = "item ${n} of the list";\n`).join('');
    text += `call(function (\n${Array.from({ length: 200 }, (_, n) => `  parameter${n} = "value ${n}",\n`).join('')}`;
    doc.update(text, 0);
    shows(text, 'as it comes');
    assert.equal(doc.pendingParse(), true, 'its parse is still to come');
    for (let round = 0; round < 20 && doc.pendingParse(); round += 1) {
      doc.flush();
      await new Promise(setImmediate);
      shows(text, `answer ${round}`);
    }
    assert.equal(doc.pendingParse(), false);
    assert.ok(
      asked.some((source) => source.startsWith(text.trimEnd())),
      `${label}: the worker is asked for the whole block`
    );
    const [settled] = collectUnits(doc.current());
    const want = parseMarkdownToHast(text).children[0];
    assert.equal(JSON.stringify(settled.node.children[0].children), JSON.stringify(want.children[0].children));
    doc.retire();
  }
});

test('the elements of a code block in stretches are keyed as those of the block parsed whole, held or not', () => {
  const token = (name) => ({ type: 'element', tagName: 'span', properties: { className: [name] }, children: [] });
  const stretch = (...children) => ({ type: 'root', children });
  const code = (...children) => ({ type: 'root', children: [{ type: 'element', tagName: 'code', children }] });
  const keysOf = (body) => {
    const keys = [];
    const walk = (node) => {
      for (const child of [node].flat()) {
        if (child.type === 'span') keys.push(child.key);
        else walk(child.props.children);
      }
    };
    walk(body.props.children);
    return keys;
  };
  const held = new WeakMap();
  const elements = (root) => markdownElements(root, {}, null, held);
  const [a, b, c, d, e] = ['a', 'b', 'c', 'd', 'e'].map(token);
  const first = stretch(a, b);
  const second = stretch(c, d);
  const whole = keysOf(elements(code(a, b, c, d, e)));
  assert.equal(new Set(whole).size, 5);
  assert.deepEqual(keysOf(elements(code(first, stretch(c)))), whole.slice(0, 3), 'the first stretches');
  assert.deepEqual(keysOf(elements(code(first, second, stretch(e)))), whole, 'after a stretch held');
  assert.deepEqual(keysOf(elements(code(second, first))), whole.slice(0, 4), 'a stretch held from another place');
});
