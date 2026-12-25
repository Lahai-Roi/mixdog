import assert from 'node:assert/strict';
import test from 'node:test';
import { act, card, HeldRequestCard, mount, React } from './test-support/approval-card-env.mjs';

// A card says all of what it allows without a tooltip: every argument of the call, every receiver of a mail, and how far
// its lasting allow reaches, with the narrower ones beside it.
const { BrowserApprovalCard } = await import('./BrowserApprovalHost.tsx');
const { petApproval } = await import('./desktop-pet-approval.ts');

const pairs = (ui, list) =>
  [...ui.doc.querySelectorAll(`${list} > div`)].map((row) => [
    row.querySelector('dt').textContent,
    row.querySelector('dd').textContent,
  ]);
const args = (ui) => pairs(ui, '.approval-fields[data-args]');
const reach = (ui) => ui.doc.querySelector('.approval-reach > span')?.textContent;
const narrower = (ui) => [...ui.doc.querySelectorAll('.approval-reach > button')].map((button) => button.textContent);

test("a tool card shows its call's main argument and lists every other one", async () => {
  for (const [name, call, main, others] of [
    [
      'mcp__web__post',
      {
        url: 'https://a.test/hook',
        body: '{"all":true}',
        headers: { token: 'x' },
        retries: 0,
        tags: ['a', 'b'],
        note: null,
      },
      'https://a.test/hook',
      [
        ['body', '{"all":true}'],
        ['headers', JSON.stringify({ token: 'x' }, null, 2)],
        ['retries', '0'],
        ['tags', 'a, b'],
      ],
    ],
    ['mcp__files__write', { path: 'a.txt', content: 'one\ntwo' }, 'a.txt', [['content', 'one\ntwo']]],
    [
      'shell',
      { command: 'rm -rf build', cwd: 'C:/work/other', background: true },
      'rm -rf build',
      [
        ['cwd', 'C:/work/other'],
        ['background', 'true'],
      ],
    ],
    // No change to draw: the card says what happens to the file.
    ['edit', { file_path: 'src/a.ts', op: 'delete' }, 'src/a.ts', [['op', 'delete']]],
  ]) {
    const ui = await mount(card({ id: `all-${name}`, name, kind: 'approval', args: call }).element);
    try {
      assert.equal(ui.doc.querySelector('.approval-detail').textContent, main, name);
      assert.deepEqual(args(ui), others, name);
    } finally {
      await ui.done();
    }
  }
});

test('an edit draws its change and lists only what the change does not say', async () => {
  const call = { file_path: 'src/a.ts', old_string: 'a', new_string: 'b', replace_all: true };
  const ui = await mount(card({ id: 'all-edit', name: 'edit', kind: 'approval', args: call }).element);
  try {
    assert.equal(ui.doc.querySelector('.approval-diff-file').textContent, 'src/a.ts');
    assert.deepEqual(args(ui), [['replace_all', 'true']]);
  } finally {
    await ui.done();
  }
});

const mail = {
  id: 'all-mail',
  name: 'mcp__gmail__send_email',
  kind: 'outbound',
  agentId: 'secretary',
  remember: ['once', 'session', 'agent'],
  grantAction: 'email',
  args: {
    to: 'kim@example.com',
    cc: ['park@example.com', 'lee@example.com'],
    bcc: 'boss@rival.example',
    subject: 'Release',
    body: 'Hello',
    attachments: ['C:/plans/secret.pdf'],
  },
  outbound: {
    category: 'email',
    target: 'kim@example.com',
    account: 'me@example.com',
    payload: 'Hello',
    editable: ['body', 'subject'],
    details: {
      to: 'kim@example.com',
      cc: 'park@example.com, lee@example.com',
      bcc: 'boss@rival.example',
      subject: 'Release',
    },
  },
};

test('a mail card names every receiver, hidden copies included, and what else the call passes', async () => {
  const held = {
    id: 'held_mail',
    status: 'pending',
    agentId: 'secretary',
    kind: 'outbound',
    tool: mail.name,
    action: 'email',
    ...mail.outbound,
    remember: ['once'],
    run: { kind: 'schedule', name: 'Digest', sessionId: 'sess_run' },
  };
  const receivers = [
    ['To', 'kim@example.com'],
    ['Cc', 'park@example.com, lee@example.com'],
    ['Bcc', 'boss@rival.example'],
    ['Subject', 'Release'],
  ];
  for (const [element, others] of [
    [card(mail).element, [['attachments', 'C:/plans/secret.pdf']]],
    [React.createElement(HeldRequestCard, { held, sessionId: 'sess_home' }), []],
  ]) {
    const ui = await mount(element);
    try {
      assert.deepEqual(pairs(ui, '.approval-fields:not([data-args])'), receivers);
      assert.deepEqual(args(ui), others);
    } finally {
      await ui.done();
    }
  }
});

test('what an outbound card shows already is not listed again', async () => {
  const outbound = { account: 'github.com', payload: 'LGTM', editable: ['body'], details: {} };
  for (const [id, call, own, others] of [
    ['repo', { owner: 'o', repo: 'r', issue_number: 7, body: 'LGTM' }, { category: 'comment', target: 'o/r#7' }, []],
    [
      'review',
      { action: 'pr.review', repo: 'o/r', number: 7, event: 'APPROVE', body: 'LGTM' },
      { category: 'review', target: 'o/r#7' },
      [
        ['action', 'pr.review'],
        ['event', 'APPROVE'],
      ],
    ],
    [
      'trash',
      { ids: ['m1', 'm2'] },
      { category: 'trash', target: 'm1, m2', payload: '', editable: [], details: { count: '2', messages: 'Kim · Hi' } },
      [],
    ],
  ]) {
    const request = { id, name: 'mcp__github__act', kind: 'outbound', args: call, outbound: { ...outbound, ...own } };
    const ui = await mount(card(request).element);
    try {
      assert.deepEqual(args(ui), others, id);
    } finally {
      await ui.done();
    }
  }
});

test('the reach of Always allow is drawn, and the narrower allow beside it answers one card, once', async () => {
  const c = card(mail);
  const ui = await mount(c.element);
  try {
    assert.equal(
      reach(ui),
      "Always allow Send an email from any tool won't ask again for secretary, in any conversation"
    );
    assert.deepEqual(narrower(ui), ['Allow for this conversation']);
    const link = ui.doc.querySelector('.approval-reach > button');
    await act(async () => link.click());
    assert.deepEqual(c.decisions, [], 'a click that lands as the card appears was not made on it');
    await ui.click(link);
    await ui.click(link);
    assert.deepEqual(c.decisions, [{ approved: true, remember: 'session' }]);
  } finally {
    await ui.done();
  }
  // The edited text rides the narrower allow too.
  const edited = card({ ...mail, id: 'all-mail-edited' });
  const editor = await mount(edited.element);
  try {
    await editor.type(editor.doc.querySelector('.approval-edit textarea'), 'Hello there');
    await editor.click(editor.doc.querySelector('.approval-reach > button'));
    assert.deepEqual(edited.decisions, [
      { approved: true, remember: 'session', response: 'edit-and-approve', editedArgs: { body: 'Hello there' } },
    ]);
  } finally {
    await editor.done();
  }
});

test("a card whose lasting allow is the conversation's says so; one that is asked every time says nothing", async () => {
  const tool = {
    id: 'reach-1',
    name: 'shell',
    kind: 'approval',
    args: { command: 'ls' },
    remember: ['once', 'session'],
  };
  const ui = await mount(card(tool).element);
  try {
    assert.match(reach(ui), /^Always allow shell won't ask again in this conversation until /);
    assert.deepEqual(narrower(ui), []);
    await ui.show(card({ ...tool, id: 'reach-2', remember: ['once'] }).element);
    assert.equal(reach(ui), undefined);
  } finally {
    await ui.done();
  }
  const connector = {
    server: 'gmail',
    tool: 'send_email',
    from: 'disabled',
    requested: 'auto',
    choices: ['needs_approval', 'auto'],
  };
  const widening = await mount(
    card({ id: 'reach-3', name: 'setup', kind: 'connector', agentId: 'secretary', connector }).element
  );
  try {
    assert.equal(reach(widening), "Always allow send_email (gmail) won't ask again for secretary, in any conversation");
  } finally {
    await widening.done();
  }
});

test('a browser card says its lasting allow covers any site, and can be allowed for this conversation alone', async () => {
  const decided = [];
  window.mixdogDesktop = { browserApprovalDecide: async (...answer) => decided.push(answer) };
  const prompt = {
    id: 'b1',
    action: 'click',
    url: 'https://shop.example/signup',
    sessionId: 'sess_b',
    requester: 'Marketer',
    target: 'button "Join"',
    paths: [],
    remember: { kinds: ['submit'], session: true },
  };
  const ui = await mount(React.createElement(BrowserApprovalCard, { prompt }));
  try {
    assert.equal(
      reach(ui),
      "Always allow Marketer's Submit a form in the browser won't ask again, on any site and in any conversation"
    );
    assert.deepEqual(narrower(ui), ['Allow for this conversation']);
    await ui.click(ui.doc.querySelector('.approval-reach > button'));
    assert.deepEqual(decided, [['b1', 'session', undefined]]);
    await ui.show(React.createElement(BrowserApprovalCard, { prompt: { ...prompt, id: 'b2', remember: null } }));
    assert.equal(reach(ui), undefined);
  } finally {
    delete window.mixdogDesktop;
    await ui.done();
  }
});

test("the pet's bubble says the whole call, or leaves it to the card", () => {
  const who = { requester: 'Worker', agentName: 'Worker' };
  const call = { id: 'p1', kind: 'approval', name: 'mcp__web__post', args: { url: 'https://a.test', body: 'all' } };
  const item = petApproval(call, who);
  assert.equal(item.full, 'https://a.test\nbody: all');
  assert.equal(item.inline, true);
  const long = petApproval({ ...call, args: { ...call.args, body: 'x'.repeat(5000) } }, who);
  assert.equal(long.inline, false);
});
