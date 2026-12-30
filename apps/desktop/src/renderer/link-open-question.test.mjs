import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';

import { setEditorChunkFetch } from './lazy-widgets';
import { getLinkOpenPlace, LINK_OPEN_PLACE_KEY, setLinkOpenPlace } from './link-open-place-preference.ts';
import {
  LocalPathMention,
  MarkdownDocumentDirContext,
  MarkdownLink,
  MarkdownOpenFileContext,
  MarkdownOpenFolderContext,
  MarkdownProjectContext,
  MarkdownReplyContext,
  MarkdownSessionContext,
} from './MarkdownLink.tsx';
import MarkdownBody from './MarkdownBody';
import { TranscriptRow } from './transcript-row';
import { installTestDom } from './test-support/test-dom.mjs';

const PROJECT = 'C:/work';

/** One link in a conversation, on this PC or (`remote`) on a paired device. */
async function mount(t, link, { remote = false, api = {}, onOuterClick } = {}) {
  const view = installTestDom(t, { rootId: 'root', jsdom: { url: 'https://mixdog.test/' } });
  if (remote) {
    view.window.mixdogRemoteServer = 'https://relay.test';
    t.after(() => delete view.window.mixdogRemoteServer);
  }
  const calls = [];
  const record =
    (name, answer) =>
    async (...args) => {
      calls.push([name, ...args]);
      return answer;
    };
  view.window.mixdogDesktop = {
    openFilePath: record('default app'),
    openExternal: record('system browser'),
    openLocalFileLink: record('os', 'folder'),
    ...api,
  };
  const wrap = [
    [MarkdownProjectContext, PROJECT],
    [MarkdownSessionContext, 's1'],
    [MarkdownOpenFileContext, (...args) => calls.push(['editor', ...args])],
    [MarkdownOpenFolderContext, (...args) => calls.push(['dock', ...args])],
  ];
  await act(async () =>
    view.root.render(
      wrap.reduce(
        (children, [context, value]) => React.createElement(context.Provider, { value }, children),
        React.createElement('div', { onClick: onOuterClick }, link)
      )
    )
  );
  const doc = view.document;
  const fire = (element, type, init = {}) =>
    act(async () => {
      element.dispatchEvent(new view.window.MouseEvent(type, { bubbles: true, cancelable: true, ...init }));
    });
  const anchor = () => doc.querySelector('a, .tool-path-link');
  return {
    calls,
    doc,
    window: view.window,
    menu: () => doc.querySelector('[role="menu"]'),
    items: () => rows(doc.querySelector('[role="menu"]')).map((item) => item.textContent),
    /** The entry the menu marks as what a plain press uses. */
    marked: () =>
      rows(doc.querySelector('[role="menu"]'))
        .filter(checked)
        .map((item) => item.dataset.actionId),
    submenu: () => doc.querySelectorAll('[role="menu"]')[1] ?? null,
    press: (init) => fire(anchor(), 'click', init),
    hover: () => fire(anchor(), 'mouseover'),
    middle: () => fire(anchor(), 'auxclick', { button: 1 }),
    rightClick: () => fire(anchor(), 'contextmenu', { clientX: 1, clientY: 1 }),
    choose: (id) => fire(doc.querySelector(`[data-action-id="${id}"]`), 'click'),
    key: (key) =>
      act(async () => {
        const target = doc.activeElement ?? doc;
        target.dispatchEvent(new view.window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
        await new Promise((resolve) => setTimeout(resolve, 0));
      }),
  };
}

const rows = (menu) => [...(menu?.querySelectorAll('[data-action-id]') ?? [])];
const checked = (item) => item.getAttribute('aria-checked') === 'true';
const file = (href, label = 'file') => React.createElement(MarkdownLink, { href }, label);
/** The same link in the prose of a model's reply. */
const replied = (href) => React.createElement(MarkdownReplyContext.Provider, { value: true }, file(href));
const REPORT = ['default app', PROJECT, 'docs/report.docx', undefined, undefined, 'link'];
const EDITOR = ['editor', PROJECT, 'docs/report.docx', undefined];

// First in the file: an editor opened by a later test is loaded for good, and nothing is fetched after that.
test('resting on a .md or .txt link of a reply does not fetch the editor; a code file does', async (t) => {
  let fetched = 0;
  setEditorChunkFetch(async () => {
    fetched += 1;
  });
  t.after(() => setEditorChunkFetch(async () => {}));
  for (const [path, expected] of [
    ['docs/context.md', 0],
    ['docs/notes.txt', 0],
    ['src/app.ts', 1],
  ]) {
    await t.test(path, async (sub) => {
      const f = await mount(sub, replied(path));
      f.window.__mixdogDesktopRevealed = true;
      await f.hover();
      await act(async () => new Promise((resolve) => setTimeout(resolve, 400)));
      assert.equal(fetched, expected);
    });
  }
});

test('the first press asks once; the answer opens the link, is saved, and later presses go straight there', async (t) => {
  const f = await mount(t, file('docs/report.docx'));
  await f.press();
  assert.deepEqual(f.calls, []);
  assert.equal(f.doc.querySelector('.dock-scm-context-heading').textContent, 'Open links and files with');
  assert.deepEqual(f.items(), ['Mixdog', 'Default app']);
  assert.match(f.doc.querySelector('.dock-scm-context-note').textContent, /only once.*right-click menu/);
  assert.equal(getLinkOpenPlace(), '');

  await f.choose('default-app');
  assert.equal(f.menu(), null);
  assert.deepEqual(f.calls, [REPORT]);
  assert.equal(f.window.localStorage.getItem(LINK_OPEN_PLACE_KEY), 'default-app');

  await f.press();
  assert.equal(f.menu(), null);
  assert.deepEqual(f.calls, [REPORT, REPORT]);
});

test('a program keeps the question before it runs, and code and scripts stay in the editor, whatever the choice', async (t) => {
  await t.test('executable', async (sub) => {
    const asked = [];
    const f = await mount(sub, file('dist/setup.exe'), {
      api: {
        openLocalFileLink: async (...args) => {
          asked.push(args);
          return { confirmationPath: 'C:/work/dist/setup.exe' };
        },
      },
    });
    setLinkOpenPlace('default-app');
    f.window.HTMLDialogElement.prototype.showModal ??= function showModal() {
      this.open = true;
    };
    await f.press();
    const dialog = f.doc.querySelector('.file-launch-dialog');
    assert.equal(dialog.querySelector('h3').textContent, 'Run this file?');
    await act(async () => dialog.querySelector('button.secondary').click());
    assert.deepEqual(asked, [[PROJECT, 'dist/setup.exe']]);
    assert.deepEqual(f.calls, []);
  });
  for (const path of ['bin/run.bat', 'bin/tool.py', 'src/app.ts', 'docs/macro.xlsm']) {
    await t.test(path, async (sub) => {
      const f = await mount(sub, file(path));
      await f.press();
      setLinkOpenPlace('default-app');
      await f.press();
      await f.press({ ctrlKey: true });
      assert.equal(f.menu(), null);
      assert.deepEqual(f.calls, Array(3).fill(['editor', PROJECT, path, undefined]));
      await f.rightClick();
      assert.deepEqual(f.items(), ['Open in Mixdog', 'Open in default app', 'Reveal in Explorer', 'Copy path']);
      assert.deepEqual(f.marked(), ['open-inside'], 'the press stays in Mixdog, and there is nothing to choose');
    });
  }
});

test('a .md or .txt link of a reply opens in the default app of this PC at once, whatever the choice', async (t) => {
  for (const [href, path] of [
    ['docs/context.md', 'docs/context.md'],
    ['docs/notes.txt', 'docs/notes.txt'],
    ['docs/README.MD', 'docs/README.MD'],
    ['docs/NOTES.TXT', 'docs/NOTES.TXT'],
    ['docs/context.md#install', 'docs/context.md'],
    ['docs/my%20notes.txt', 'docs/my notes.txt'],
  ]) {
    await t.test(href, async (sub) => {
      const f = await mount(sub, replied(href));
      await f.press();
      setLinkOpenPlace('inside');
      await f.press();
      assert.equal(f.menu(), null);
      assert.equal(f.doc.querySelector('.file-launch-dialog'), null);
      assert.deepEqual(f.calls, Array(2).fill(['default app', PROJECT, path, undefined, undefined, 'link']));
    });
  }
});

test('a press on a .md or .txt link that was never rested on looks it up once', async (t) => {
  const looked = [];
  const f = await mount(t, replied('docs/context.md'), {
    api: {
      statProjectFile: async (...args) => {
        looked.push(args);
        return { size: 1, mtimeMs: 1 };
      },
    },
  });
  await f.press();
  assert.deepEqual(f.calls, [['default app', PROJECT, 'docs/context.md', undefined, undefined, 'link']]);
  assert.equal(looked.length, 1);
});

test('a line of a .md or .txt in a reply opens in the editor at that line, whatever the choice', async (t) => {
  for (const [href, ...at] of [
    ['./README.md:42', 'README.md', 42],
    ['docs/context.md:42:7', 'docs/context.md', 42, undefined, 7],
    ['docs/doc.md#L12', 'docs/doc.md', 12],
    ['docs/notes.txt:3', 'docs/notes.txt', 3],
  ]) {
    await t.test(href, async (sub) => {
      const f = await mount(sub, replied(href), {
        api: { statProjectFile: async () => ({ size: 1, mtimeMs: 1 }) },
      });
      await f.press();
      setLinkOpenPlace('default-app');
      await f.press();
      assert.equal(f.menu(), null);
      assert.deepEqual(f.calls, Array(2).fill(['editor', PROJECT, ...at]));
      await f.rightClick();
      assert.deepEqual(f.marked(), ['open-inside']);
    });
  }
});

test('a folder named like a note opens as a folder', async (t) => {
  const statProjectFile = async () => ({ size: 0, mtimeMs: 1, directory: true });
  const resolveLocalPaths = async ([absolutePath]) => [{ absolutePath, dir: true }];
  for (const [href, api, dock, os] of [
    ['docs/spec.md', { statProjectFile }, [PROJECT, 'docs/spec.md'], [PROJECT, 'docs/spec.md']],
    ['C:/other/spec.md', { resolveLocalPaths }, ['C:/other/spec.md', ''], ['C:/other/spec.md', '.']],
  ]) {
    await t.test(href, async (sub) => {
      const f = await mount(sub, replied(href), { api });
      await f.press();
      assert.deepEqual(f.items(), ['Mixdog', 'Default app'], 'it asks as any folder does');
      await f.choose('inside');
      assert.deepEqual(f.calls, [['dock', ...dock]]);
      setLinkOpenPlace('default-app');
      await f.press();
      assert.deepEqual(f.calls.at(-1), ['os', ...os]);
    });
    await t.test(`${href}: the menu before any press`, async (sub) => {
      const f = await mount(sub, replied(href), { api });
      await f.rightClick();
      assert.ok(f.items().includes('Open links and files with'), 'the menu of a folder');
      await f.choose('open-inside');
      assert.deepEqual(f.calls, [['dock', ...dock]]);
    });
  }
});

test("only the prose of a model's reply hands .md and .txt to the default app unasked", async (t) => {
  const text = 'See [notes](docs/notes.txt).';
  await t.test('a reply', async (sub) => {
    const f = await mount(sub, React.createElement(TranscriptRow, { item: { id: 'm1', kind: 'assistant', text } }));
    await f.press();
    assert.deepEqual(f.calls, [['default app', PROJECT, 'docs/notes.txt', undefined, undefined, 'link']]);
  });
  const card = { className: 'transcript-artifact-file', href: 'docs/notes.txt', children: 'notes' };
  for (const [name, component, props] of [
    ['markdown of another surface', MarkdownBody, { text, copyControl: () => null }],
    ['the link of an artifact card', MarkdownLink, card],
  ]) {
    await t.test(name, async (sub) => {
      const f = await mount(sub, React.createElement(component, props));
      await f.press();
      assert.deepEqual(f.items(), ['Mixdog', 'Default app']);
      assert.deepEqual(f.calls, []);
      await f.choose('inside');
      assert.deepEqual(f.calls, [['editor', PROJECT, 'docs/notes.txt', undefined]]);
    });
  }
});

test('the menu and Ctrl of such a link still open it in Mixdog', async (t) => {
  const f = await mount(t, replied('docs/context.md'));
  await f.press({ ctrlKey: true });
  await f.rightClick();
  assert.deepEqual(f.items(), ['Open in Mixdog', 'Open in default app', 'Reveal in Explorer', 'Copy path']);
  assert.deepEqual(f.marked(), ['open-default']);
  await f.choose('open-inside');
  assert.deepEqual(f.calls, Array(2).fill(['editor', PROJECT, 'docs/context.md', undefined]));
});

test('.md and .txt keep opening in Mixdog on another surface, in a document and on a tool card', async (t) => {
  const inside = async (sub, link, options) => {
    const f = await mount(sub, link, options);
    setLinkOpenPlace('inside');
    await f.press();
    assert.equal(f.menu(), null);
    return f.calls;
  };
  for (const path of ['docs/context.md', 'docs/notes.txt']) {
    const editor = [['editor', PROJECT, path, undefined]];
    await t.test(`paired device: ${path}`, async (sub) => {
      assert.deepEqual(await inside(sub, replied(path), { remote: true }), editor);
    });
    await t.test(`server window: ${path}`, async (sub) => {
      assert.deepEqual(await inside(sub, replied(path), { api: { connection: { kind: 'ssh' } } }), editor);
    });
    await t.test(`open document: ${path}`, async (sub) => {
      const link = React.createElement(MarkdownDocumentDirContext.Provider, { value: '' }, replied(path));
      assert.deepEqual(await inside(sub, link), editor);
    });
    await t.test(`tool card: ${path}`, async (sub) => {
      assert.deepEqual(await inside(sub, React.createElement(LocalPathMention, { path }, path)), editor);
    });
  }
});

test('a .txt on a server is never handed to the default app by a press', async (t) => {
  for (const href of ['file://server/share/notes.txt', '%5C%5Cserver%5Cshare%5Cnotes.txt']) {
    await t.test(href, async (sub) => {
      const f = await mount(sub, replied(href), {
        api: {
          resolveLocalPaths: async ([absolutePath]) => [
            { absolutePath, dir: false, projectPath: '//server/share', relPath: 'notes.txt' },
          ],
        },
      });
      setLinkOpenPlace('default-app');
      await f.press();
      await f.press({ ctrlKey: true });
      assert.deepEqual(f.calls, Array(2).fill(['editor', '//server/share', 'notes.txt', undefined]));
    });
  }
});

test('a paired device asks for a file; its default app gets it by download, and folders stay in Mixdog', async (t) => {
  await t.test('file', async (sub) => {
    const requests = [];
    const f = await mount(sub, file('docs/report.docx'), {
      remote: true,
      api: {
        fileDownloads: {
          available: () => true,
          authorize: async (request) => {
            requests.push(request.source);
            throw new Error('stopped here');
          },
          abort: async () => true,
        },
      },
    });
    await f.press();
    await f.choose('default-app');
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    assert.deepEqual(requests, [
      { kind: 'project', sessionId: 's1', projectPath: PROJECT, relPath: 'docs/report.docx' },
    ]);
    assert.deepEqual(f.calls, []);
    setLinkOpenPlace('inside');
    await f.press();
    assert.deepEqual(f.calls, [EDITOR]);
    await f.rightClick();
    assert.deepEqual(f.items(), [
      'Open in Mixdog',
      'Open in default app',
      'Download / Share',
      'Copy path',
      'Open links and files with',
    ]);
    assert.deepEqual(f.marked(), ['open-inside']);
    await f.key('Escape');
    for (const close of f.doc.querySelectorAll('.file-downloads button[aria-label^="Dismiss"]'))
      await act(async () => close.click());
  });
  await t.test('folder', async (sub) => {
    const f = await mount(sub, file('assets/'), { remote: true });
    await f.press();
    assert.equal(f.menu(), null);
    assert.deepEqual(f.calls, [['dock', PROJECT, 'assets']]);
    await f.rightClick();
    assert.deepEqual(f.items(), ['Open in Mixdog', 'Download / Share (zip)', 'Copy path']);
  });
  for (const [path, listed, items] of [
    ['output', async () => [], ['Open in Mixdog', 'Download / Share (zip)', 'Copy path']],
    ['Makefile', async () => Promise.reject(new Error('ENOTDIR')), ['Download / Share', 'Copy path']],
  ]) {
    await t.test(`a name without an extension: ${path}`, async (sub) => {
      const f = await mount(sub, file(path), {
        remote: true,
        api: { statProjectFile: async () => ({ size: 0, mtimeMs: 1 }), listProjectDir: listed },
      });
      await f.rightClick();
      assert.deepEqual(f.items(), items);
    });
  }
});
