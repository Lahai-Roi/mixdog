import assert from 'node:assert/strict';
import test from 'node:test';

import { buildAccessibilitySnapshot } from './accessibility.ts';
import { dragRefs } from './actions/target.ts';
import { createBrowserRefSet, isBrowserStaleRefError, recoverBrowserRef } from './ref-recovery.ts';
import { createRefRecovery, refRecoveryFor } from './reply-ref-recovery.ts';
import { formatSnapshot } from './snapshot-format.ts';

function payload(snapshotId, elements, url = 'https://example.test/app') {
  return {
    snapshotId,
    url,
    title: 'Example',
    scrollY: 0,
    scrollHeight: 900,
    viewportWidth: 1280,
    viewportHeight: 900,
    elements,
    totalElements: elements.length,
    scanned: elements.length,
    scanCapped: false,
    crossOriginFrames: 0,
    headings: [],
    text: '',
    query: '',
  };
}

test('browser ref recovery accepts one exact semantic match on the same page', () => {
  const source = createBrowserRefSet(
    payload('p1-s2', [{ ref: 'p1-s2-e1', role: 'button', name: 'Continue', tag: 'ax' }])
  ).refs.get('p1-s2-e1');
  const fresh = createBrowserRefSet(
    payload('p1-s3', [
      { ref: 'p1-s3-e1', role: 'link', name: 'Help', tag: 'ax', href: 'https://example.test/help' },
      { ref: 'p1-s3-e2', role: 'button', name: 'Continue', tag: 'ax', states: ['focused'] },
    ])
  );

  assert.deepEqual(recoverBrowserRef(source, fresh), { ref: 'p1-s3-e2' });
});

test('browser ref recovery stops on ambiguity, navigation, or missing identity', () => {
  const sourceSet = createBrowserRefSet(
    payload('p2-s4', [
      { ref: 'p2-s4-e1', role: 'button', name: 'Delete', tag: 'ax' },
      { ref: 'p2-s4-e2', role: 'textbox', name: '', tag: 'ax' },
    ])
  );
  const ambiguous = createBrowserRefSet(
    payload('p2-s5', [
      { ref: 'p2-s5-e1', role: 'button', name: 'Delete', tag: 'ax' },
      { ref: 'p2-s5-e2', role: 'button', name: 'Delete', tag: 'ax' },
    ])
  );
  assert.match(recoverBrowserRef(sourceSet.refs.get('p2-s4-e1'), ambiguous).reason, /ambiguous/);
  assert.match(
    recoverBrowserRef(
      sourceSet.refs.get('p2-s4-e1'),
      createBrowserRefSet(payload('p2-s5', [], 'https://example.test/other'))
    ).reason,
    /page or URL changed/
  );
  assert.match(recoverBrowserRef(sourceSet.refs.get('p2-s4-e2'), ambiguous).reason, /no stable semantic name/);
});

test('links are told apart by their whole address, of which a snapshot line shows the start', () => {
  const start = `https://example.test/open?next=${'a'.repeat(300)}`;
  const linkTo = (snapshotId, href) =>
    buildAccessibilitySnapshot({
      snapshotId,
      pageInfo: payload(snapshotId, []),
      targets: [
        {
          nodes: [
            {
              nodeId: 'open',
              role: { value: 'link' },
              name: { value: 'Open' },
              backendDOMNodeId: 7,
              properties: [{ name: 'url', value: { value: href } }],
            },
          ],
          bounds: new Map(),
        },
      ],
      maxElements: 10,
      textChars: 100,
    }).payload;
  const before = linkTo('p1-s1', `${start}&item=1`);
  const source = createBrowserRefSet(before).refs.get('p1-s1-e1');
  const recovered = (item) => recoverBrowserRef(source, createBrowserRefSet(linkTo('p1-s2', `${start}&item=${item}`)));
  assert.deepEqual(recovered(1), { ref: 'p1-s2-e1' });
  assert.match(recovered(2).reason, /no exact semantic match/);
  assert.match(formatSnapshot(before), /href=\/open\?next=a{209}$/m);
});

test('a drag by targets does not go on with an element that replaced one of them', async () => {
  const elements = (id) => [
    { ref: `${id}-e1`, role: 'listitem', name: 'Card', tag: 'ax' },
    { ref: `${id}-e2`, role: 'listitem', name: 'Done', tag: 'ax' },
  ];
  const guest = { getURL: () => 'https://example.test/app' };
  const guestState = { refSet: createBrowserRefSet(payload('p1-s1', elements('p1-s1'))) };
  const state = { peek: () => guestState };
  const { withRefRecovery } = createRefRecovery(
    {
      state,
      captureSnapshotPayload: async () => {
        const fresh = payload('p1-s2', elements('p1-s2'));
        guestState.refSet = createBrowserRefSet(fresh);
        return fresh;
      },
    },
    { dialogResult: () => null, reportSnapshot: () => 'snapshot' }
  );
  const command = { action: 'drag', target: { name: 'Card' }, dropTarget: { name: 'Done' } };
  for (const end of ['source', 'destination']) {
    guestState.refSet = createBrowserRefSet(payload('p1-s1', elements('p1-s1')));
    const context = {
      guest,
      command,
      action: 'drag',
      refRecovery: refRecoveryFor(state, guest, command),
      effectBaseline: {},
      services: {
        state,
        targets: {
          resolveTargetRefs: async () => [
            { ref: 'p1-s1-e1', description: 'Card' },
            { ref: 'p1-s1-e2', description: 'Done' },
          ],
        },
      },
    };
    const refs = await dragRefs(context);
    const point = async (ref) => {
      if (ref.startsWith('p1-s1-')) throw new Error(`ref ${ref} is stale`);
      return ref;
    };
    await assert.rejects(withRefRecovery(guest, context.refRecovery, refs[end], point), /another item/, end);
  }
});

test('browser stale-ref classification excludes ordinary action failures', () => {
  assert.equal(isBrowserStaleRefError(new Error('Node with given id not found')), true);
  assert.equal(isBrowserStaleRefError(new Error('ref p1-s1-e1 is detached')), true);
  assert.equal(isBrowserStaleRefError(new Error('element is disabled')), false);
  assert.equal(isBrowserStaleRefError(new Error('navigation timed out')), false);
});
