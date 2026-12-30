// A streamed block's elements: what a parse leaves as it was keeps the element it had.
import test from 'node:test';
import assert from 'node:assert/strict';

import React, { act } from 'react';

import { parseMarkdownToHast } from './markdown-ast';
import { markdownComponents } from './markdown-components';
import { markdownElements } from './markdown-held-elements';
import { installTestDom } from './test-support/test-dom.mjs';

const NoCopy = () => null;

/** The first place the element trees `left` and `right` differ (null: none). */
function difference(left, right, at = 'root') {
  if (Array.isArray(left) && Array.isArray(right) && left.length === right.length) {
    for (const [index, child] of left.entries()) {
      const found = difference(child, right[index], `${at}[${index}]`);
      if (found) return found;
    }
    return null;
  }
  if (!React.isValidElement(left) || !React.isValidElement(right)) return Object.is(left, right) ? null : at;
  if (left.type !== right.type || left.key !== right.key) return `${at} <${left.key}>`;
  const names = Object.keys(left.props);
  if (names.join() !== Object.keys(right.props).join()) return `${at} <${left.key}> ${names}`;
  for (const name of names) {
    if (name === 'style') assert.deepEqual(left.props.style, right.props.style);
    else {
      const found = difference(left.props[name], right.props[name], `${at} <${left.key}> ${name}`);
      if (found) return found;
    }
  }
  return null;
}

test('a tight list that turns loose keeps the elements of its nested lists and code blocks', async (t) => {
  const { root, document } = installTestDom(t, { rootId: 'root' });
  const components = markdownComponents(NoCopy);
  const held = new WeakMap();
  const show = (text) =>
    act(async () => root.render(markdownElements(parseMarkdownToHast(text), components, 'unit', held)));
  const tight = '- a\n  - nested\n  1. counted\n  ```js\n  one();\n  ```\n  ```sh\n  two\n  ```\n- b';
  await show(tight);
  const parts = () => ['li ul', 'li ol', 'li pre'].flatMap((name) => [...document.querySelectorAll(name)]);
  const before = parts();
  assert.equal(before.length, 4, 'a nested list of each kind and two code blocks');
  assert.equal(document.querySelectorAll('li > p').length, 0);
  await show(`${tight}\n\n- c`);
  assert.ok(document.querySelectorAll('li > p').length > 0, 'the list turned loose');
  assert.deepEqual(
    parts().map((element, at) => element === before[at]),
    [true, true, true, true],
    'none of them was mounted again'
  );
});

test('a held element is told its key and its code block its place as if made now, whatever changes before it', () => {
  const components = markdownComponents(NoCopy);
  const item = (body) => parseMarkdownToHast(body).children[0].children.find((node) => node.type === 'element');
  const code = (name) => item(`- ${name}\n\n  \`\`\`js\n  ${name}();\n  \`\`\``);
  const [one, two, three] = ['one', 'two', 'three'].map(code);
  const plain = item('- plain [link](https://e.co)');
  const twice = item('- both\n\n  ```js\n  a();\n  ```\n\n  ```js\n  b();\n  ```');
  const paragraph = parseMarkdownToHast('A **paragraph**.').children[0];
  const held = new WeakMap();
  const list = (...children) => ({ type: 'element', tagName: 'ul', properties: {}, children });
  for (const [index, children] of [
    [list(one, two)],
    [list(one, two, three)],
    [list(plain, one, two, three)],
    [list(twice, two, plain, one)],
    [paragraph, list(twice, two, three, plain)],
    [list(three), paragraph, list(two, one), paragraph],
    [list(three), paragraph, list(two, one), paragraph],
  ].entries()) {
    const root = { type: 'root', children };
    const made = markdownElements(root, components, 'unit', held);
    assert.equal(difference(made, markdownElements(root, components, 'unit', null)), null, `step ${index}`);
  }
});
