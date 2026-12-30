// What a reply's code and math load on demand: rare grammars and KaTeX's own stylesheet.
import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import { refuseImports } from './test-support/lazy-import.mjs';
import { installTestDom } from './test-support/test-dom.mjs';
import { waitFor } from './test-support/wait-for.mjs';

/** The highlight.js classes of a parsed reply. */
function tokens(node, found = []) {
  const names = node.properties?.className;
  for (const name of Array.isArray(names) ? names : []) if (String(name).startsWith('hljs-')) found.push(name);
  for (const child of node.children ?? []) tokens(child, found);
  return found;
}

test("math the worker parsed waits for the page's own KaTeX styles, asked again after a failed load", async (t) => {
  installTestDom(t);
  const styles = refuseImports(t, 'katex-styles.ts');
  const parser = refuseImports(t, 'markdown-ast.ts');
  const original = globalThis.Worker;
  const root = { type: 'root', children: [] };
  globalThis.Worker = class {
    handlers = new Map();
    addEventListener(type, listener) {
      this.handlers.set(type, listener);
    }
    postMessage({ id }) {
      setTimeout(() => this.handlers.get('message')({ data: { id, root } }), 0);
    }
    terminate() {}
  };
  t.after(() => {
    globalThis.Worker = original;
  });
  const client = await import('./markdown-worker-client.ts');
  assert.equal(await client.parseStreamingMarkdownAst('**no math**'), root);
  assert.equal(styles.refused(), 0);
  assert.equal(await client.parseStreamingMarkdownAst('one $$x^2$$'), root);
  assert.equal(styles.refused(), 1, 'styles that fail to load hold no reply back');
  // The page's own parser: math does not parse in a commit until its styles are there too, though its plugins are.
  parser.allow();
  const { isMarkdownMathLoaded, loadMarkdownMathSupport } = await import('./markdown-ast.ts');
  await client.preloadSyncMarkdownParser();
  for (const asked of [2, 3]) {
    await loadMarkdownMathSupport();
    assert.equal(styles.refused(), asked, 'each request asks for the styles again');
    assert.equal(isMarkdownMathLoaded(), false);
  }
  assert.equal(client.canSyncParseMarkdown('one $$x^2$$'), false);
  styles.allow();
  assert.equal(await client.parseStreamingMarkdownAst('two $$x^3$$'), root);
  assert.equal(styles.imported(), 1);
  assert.equal(parser.refused(), 0, 'the page never parsed them itself');
  assert.equal(isMarkdownMathLoaded(), true);
  assert.equal(client.canSyncParseMarkdown('one $$x^2$$'), true);
  client.terminateIdleMarkdownWorker();
});

test('a fence names its language at any depth of quotes and lists', async () => {
  const { unloadedFencedLanguages } = await import('./markdown-ast.ts');
  const fence = (before) => `text\n\n${before}\`\`\`haskell\n${before}main = 1\n${before}\`\`\`\n`;
  for (const before of ['', '   ', '> ', '> > ', '    ', '\t', '>   ', '- ', '1. ', '> - ', '  * > ']) {
    assert.deepEqual(unloadedFencedLanguages(fence(before)), ['haskell'], JSON.stringify(before));
  }
  assert.deepEqual(unloadedFencedLanguages('> ~~~ haskell\n> main\n> ~~~'), ['haskell']);
  assert.deepEqual(unloadedFencedLanguages('```js\n1\n```\n\nsay ```haskell``` inline'), []);
});

test('a grammar that failed to load is asked for again, and its reply is not kept without colours', async (t) => {
  const grammars = refuseImports(t, 'shared-lowlight-extra.ts');
  const client = await import('./markdown-worker-client.ts');
  const { parseMarkdownToHastAsync, unloadedFencedLanguages } = await import('./markdown-ast.ts');
  const text = '> ```haskell\n> main = putStrLn "hi"\n> ```';
  const plain = await parseMarkdownToHastAsync(text);
  assert.ok(grammars.refused() > 0);
  assert.equal(plain.unhighlighted, true);
  assert.deepEqual(tokens(plain), []);
  assert.deepEqual(unloadedFencedLanguages(text), ['haskell']);
  await client.preloadSyncMarkdownParser();
  assert.ok(await client.parseLateEntryMarkdownAst(text), 'an entry that cannot wait shows it all the same');

  grammars.allow();
  const late = await client.parseLateEntryMarkdownAst(text);
  assert.ok(tokens(late).includes('hljs-string'), 'the late parse of an entry waits for the grammar');
  await waitFor(() => client.canSyncParseMarkdown(text));
  assert.equal(client.readCachedStreamingMarkdownAst(text), late);
});

test('a grammar waits for the one it colours parts with, and both are asked for again after a failed load', async (t) => {
  const { parseMarkdownToHastAsync, unloadedFencedLanguages } = await import('./markdown-ast.ts');
  const { getSharedLowlight } = await import('./shared-lowlight.ts');
  for (const [lang, part, code] of [
    ['php-template', 'php', '<p><?php echo "hi"; ?></p>'],
    ['vue', 'scss', '<style lang="scss">\n$a: 1px;\n.b { color: $a; }\n</style>'],
    ['erb', 'ruby', '<p><%= "hi".upcase %></p>'],
  ]) {
    const text = `\`\`\`${lang}\n${code}\n\`\`\``;
    const grammar = refuseImports(t, `${part}.js`);
    assert.equal((await parseMarkdownToHastAsync(text)).unhighlighted, true, lang);
    assert.ok(grammar.refused() > 0, part);
    assert.equal(getSharedLowlight().registered(lang), false, `${lang} is not kept without ${part}`);
    assert.deepEqual(unloadedFencedLanguages(text), [lang]);
    grammar.allow();
    const root = await parseMarkdownToHastAsync(text);
    assert.equal(root.unhighlighted, undefined, lang);
    assert.ok(getSharedLowlight().registered(part), part);
    assert.ok(tokens(root).length > 0, lang);
  }
});

test('names no grammar goes by are not kept past an idle reclaim', async () => {
  const client = await import('./markdown-worker-client.ts');
  const { loadFencedLanguages, unloadedFencedLanguages } = await import('./markdown-ast.ts');
  const { _runIdleReclaimForTest } = await import('./idle-reclaim.ts');
  await client.preloadSyncMarkdownParser();
  const text = '```nosuchlanguage\n1\n```';
  assert.equal(await loadFencedLanguages(text), true);
  assert.deepEqual(unloadedFencedLanguages(text), []);
  _runIdleReclaimForTest();
  assert.deepEqual(unloadedFencedLanguages(text), ['nosuchlanguage']);
});

test('a previewable file link opens the regular way when the panel cannot be loaded', async (t) => {
  const { window, document, root } = installTestDom(t, { rootId: 'root' });
  const { default: MarkdownBody } = await import('./MarkdownBody.tsx');
  const { MarkdownOpenFileContext, MarkdownProjectContext, MarkdownSessionContext } = await import(
    './MarkdownLink.tsx'
  );
  const { setLinkOpenPlace } = await import('./link-open-place-preference.ts');
  setLinkOpenPlace('inside');
  t.after(() => {
    if (typeof globalThis.window !== 'undefined') setLinkOpenPlace('');
  });
  const project = 'C:/Project/conversation';
  window.mixdogDesktop = {
    openLocalFileLink: async () => 'editor',
    searchProjectFiles: async () => ['docs/a.pdf'],
    visualizeCommand: async () => assert.fail('the panel is not there to open it'),
  };
  const opened = [];
  const h = React.createElement;
  await act(async () =>
    root.render(
      h(
        MarkdownSessionContext.Provider,
        { value: 's1' },
        h(
          MarkdownProjectContext.Provider,
          { value: project },
          h(
            MarkdownOpenFileContext.Provider,
            { value: (...args) => opened.push(args) },
            h(MarkdownBody, { text: '[p](docs/a.pdf)', copyControl: () => null })
          )
        )
      )
    )
  );
  const store = refuseImports(t, 'visualize-store.ts');
  refuseImports(t, 'visualize.ts');
  await act(async () => {
    document
      .querySelector('a')
      .dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
    await waitFor(() => opened.length > 0);
  });
  assert.equal(store.refused(), 1);
  assert.deepEqual(opened, [[project, 'docs/a.pdf', undefined]]);
});
