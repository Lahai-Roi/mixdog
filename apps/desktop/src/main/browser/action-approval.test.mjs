import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { browserNotApproved, createBrowserActionApproval, PAYMENT_CHECK_FAILED } from './action-approval.ts';
import { approvalInspectRefFunction, inspectApprovalTargets, parseInspectedDomFacts } from './approval-inspect.ts';
import { siteGrantAction } from './approval-dialog.ts';
import { pageHasPayment } from './payment-evidence.ts';
import { createBrowserCommandRunner } from './command-runner.ts';
import { createBrowserRefSet } from './ref-recovery.ts';
import { createRefRecovery, refRecoveryFor } from './reply-ref-recovery.ts';
import { BrowserSessionRegistry } from './session-registry.ts';

const target = () => ({ url: 'https://fixture.example/', identity: 'session:p1:d1' });
test('action policy denies before asking and rejects invalid policy names', async () => {
  let asks = 0;
  const approval = createBrowserActionApproval({
    denyActions: 'click',
    confirmActions: '*',
    ask: async () => {
      asks++;
      return true;
    },
  });
  await assert.rejects(approval.approve({ action: 'sequence', steps: [{ action: 'click' }] }, target), /denied/);
  assert.equal(asks, 0);
  await assert.rejects(
    createBrowserActionApproval({ denyActions: 'typo', ask: async () => true }).approve({ action: 'read' }, target),
    /invalid/
  );
});

test('human approval is one-shot and cannot survive cancellation, target, address or argument changes', async () => {
  for (const variant of ['allow', 'deny', 'target', 'url', 'args', 'cancel']) {
    let identity = 'p1';
    let url = 'https://fixture.example/';
    let asks = 0;
    const command = { action: 'click', ref: 'r1' };
    const controller = new AbortController();
    const approval = createBrowserActionApproval({
      confirmActions: 'click',
      ask: async () => {
        asks++;
        if (variant === 'target') identity = 'p2';
        if (variant === 'url') url = 'https://elsewhere.example/';
        if (variant === 'args') command.ref = 'r2';
        if (variant === 'cancel') controller.abort(new Error('cancelled'));
        return variant !== 'deny';
      },
    });
    const run = () =>
      approval.approve(command, () => ({ url, identity }), controller.signal);
    if (variant === 'allow') {
      await run();
      await run();
      assert.equal(asks, 2);
    } else {
      const refusal =
        { deny: /was not approved\./, cancel: /cancelled/ }[variant] || /target changed; nothing was dispatched/;
      await assert.rejects(run(), refusal, variant);
    }
  }
});

test('approval masks values unless probe positively proves non-secret and strips locator values', async () => {
  const shown = [];
  const approval = createBrowserActionApproval({
    confirmActions: 'fill',
    ask: async (request) => {
      shown.push(request);
      return true;
    },
  });
  for (const spec of [
    { name: 'Open https://fixture.example/?token=approval-secret' },
    { selector: 'input[value="typed-private-value"][href="https://fixture.example/?token=approval-secret"]' },
    { role: 'textbox', name: 'Password' },
  ]) {
    await approval.approve({ action: 'fill', target: spec, text: 'typed-private-value' }, target);
  }
  assert.match(shown[0].target, /REDACTED/);
  assert.match(shown[1].details, /REDACTED/);
  assert.match(shown[1].details, /\[value="••••"\]/);
  assert.equal(shown[2].target, 'Password');
  assert.equal(shown[2].steps[0].value, '••••');
  assert.equal(shown[2].steps[0].masked, true);
  assert.match(shown[2].details, /value="••••"/);
  assert.doesNotMatch(JSON.stringify(shown), /approval-secret/);
  assert.doesNotMatch(JSON.stringify(shown), /typed-private-value/);
});

test('rules 1 & 2: Enter/newline always ask, opener exemption never applies to send words, button-like clicks probe payment, payment floor holds with confirmSubmit=false', async () => {
  const asked = [];
  const approval = createBrowserActionApproval({
    ask: async (request) => {
      asked.push(request.action);
      return true;
    },
  });
  await approval.approve({ action: 'fill', ref: 'p1-s1-e1', text: 'x', submit: true }, target);
  await approval.approve({ action: 'press', key: 'Enter' }, target);
  await approval.approve({ action: 'press', key: 'Ctrl+Enter', dom: { resolved: true, role: 'textarea' } }, target);
  await approval.approve({ action: 'type', text: 'hello\n', dom: { resolved: true, role: 'textbox' } }, target);
  await approval.approve({ action: 'click', target: { role: 'button', name: 'Reply' } }, target);
  await approval.approve({ action: 'click', target: { role: 'button', name: 'Comment' } }, target);
  await approval.approve(
    { action: 'click', target: { role: 'button', name: 'New post' }, dom: { resolved: true } },
    target
  );
  // A send word asks on a real navigating link too.
  await approval.approve(
    { action: 'click', target: { role: 'link', name: 'Send' }, dom: { resolved: true, isNavigatingLink: true } },
    target
  );
  await approval.approve(
    { action: 'sequence', steps: [{ action: 'type', ref: 'r', text: 'a', submit: true }] },
    target
  );
  assert.deepEqual(asked, ['fill', 'press', 'press', 'type', 'click', 'click', 'click', 'click', 'sequence']);
  // Links without a send word and non-send clicks (with clear payment) skip asking.
  await approval.approve(
    { action: 'click', target: { role: 'link', name: 'Pricing' }, dom: { resolved: true, isNavigatingLink: true } },
    target
  );
  await approval.approve({ action: 'click', target: { role: 'button', name: 'Open menu' } }, target);
  await approval.approve({ action: 'press', key: 'Tab', dom: { resolved: true } }, target);
  assert.equal(asked.length, 9, 'only links without a send word and clear non-send clicks skip');
  const denied = createBrowserActionApproval({ ask: async () => false });
  await assert.rejects(
    denied.approve({ action: 'press', key: 'Enter' }, target),
    (error) => error.message === browserNotApproved()
  );
  // confirmSubmit:false skips non-payment submits (attended and unattended) and asks only on certain payment.
  const floorAsked = [];
  const off = createBrowserActionApproval({
    confirmSubmit: false,
    ask: async (request) => {
      floorAsked.push([Boolean(request.unattended), request.payment === true]);
      return true;
    },
  });
  await off.approve({ action: 'press', key: 'Enter' }, target, undefined, undefined, undefined, async () => false);
  await off.approve({ action: 'press', key: 'Enter' }, target, undefined, undefined, undefined, async () => true);
  await off.approve(
    { action: 'press', key: 'Enter', unattended_run: true },
    target,
    undefined,
    undefined,
    undefined,
    async () => false
  );
  await off.approve(
    { action: 'press', key: 'Enter', unattended_run: true },
    target,
    undefined,
    undefined,
    undefined,
    async () => true
  );
  assert.deepEqual(floorAsked, [
    [false, true],
    [true, true],
  ]);
  // A plain button-like "Next" click without payment raises no card; certain payment asks.
  const nextAsked = [];
  const plainClickApproval = createBrowserActionApproval({
    ask: async (request) => {
      nextAsked.push(request);
      return true;
    },
  });
  await plainClickApproval.approve(
    {
      action: 'click',
      target: { role: 'button', name: 'Next' },
      dom: { resolved: true, text: 'Next', isButtonLike: true },
    },
    target,
    undefined,
    undefined,
    undefined,
    async () => false
  );
  assert.equal(nextAsked.length, 0, 'plain Next click without payment raises no card');
  await plainClickApproval.approve(
    {
      action: 'click',
      target: { role: 'button', name: 'Next' },
      dom: { resolved: true, text: 'Next', isButtonLike: true },
    },
    target,
    undefined,
    undefined,
    undefined,
    async () => true
  );
  assert.equal(nextAsked.length, 1, 'certain payment still asks even on a plain button click');
  assert.equal(nextAsked[0].payment, true);
});

test('an upload approval is bound to the receiving frame: a changed frame refuses, an unchanged one hands the key on', async () => {
  for (const variant of ['same', 'url', 'session', 'gone']) {
    let calls = 0;
    const approval = createBrowserActionApproval({ ask: async () => true });
    const run = approval.approve(
      { action: 'upload', ref: 'r1', paths: [process.execPath] },
      target,
      undefined,
      async () => {
        calls++;
        if (calls === 1 || variant === 'same')
          return { key: 's1\nhttps://a.example/frame', url: 'https://a.example/frame' };
        if (variant === 'gone') throw new Error('ref r1 is stale');
        return variant === 'url'
          ? { key: 's1\nhttps://b.example/frame', url: 'https://b.example/frame' }
          : { key: 's2\nhttps://a.example/frame', url: 'https://a.example/frame' };
      }
    );
    if (variant === 'same') assert.deepEqual(await run, { receiver: 's1\nhttps://a.example/frame', payment: false });
    else await assert.rejects(run, variant === 'gone' ? /stale/ : /target changed; nothing was dispatched/, variant);
  }
});

test('rule 3: element binding invalidates any kind when the live element changes between ask and dispatch', async () => {
  let key = 'key-before';
  const approval = createBrowserActionApproval({
    ask: async () => {
      key = 'key-after';
      return true;
    },
  });
  await assert.rejects(
    approval.approve(
      { action: 'click', target: { role: 'button', name: 'Send' } },
      target,
      undefined,
      undefined,
      undefined,
      async () => false,
      async () => [{ resolved: true, label: 'Send', text: 'Send', isSubmitControl: true, elementKey: key }]
    ),
    /target changed; nothing was dispatched/
  );
});

test('rule 9: real-probe harness drives approval-inspect.js and payment-evidence.js end-to-end against real DOMs', async () => {
  function createRealDomHarness(html, url = 'https://shop.example/checkout', childHtmls = []) {
    const makeDom = (markup, frameUrl) => {
      const dom = new JSDOM(markup, { url: frameUrl });
      dom.window.Element.prototype.getBoundingClientRect = () => ({
        width: 200,
        height: 40,
        top: 0,
        left: 0,
        right: 200,
        bottom: 40,
      });
      return dom;
    };
    const topDom = makeDom(html, url);
    const childDoms = childHtmls.map((c) => makeDom(c.html, c.url));
    const evalIn = (dom) => async (expression) => {
      const prevDoc = globalThis.document;
      const prevWin = globalThis.window;
      const prevComputed = globalThis.getComputedStyle;
      const prevLocation = globalThis.location;
      globalThis.document = dom.window.document;
      globalThis.window = dom.window;
      globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
      try {
        // biome-ignore lint/security/noGlobalEval: evaluates real page probe against JSDOM
        return globalThis.eval(expression);
      } finally {
        if (prevDoc === undefined) delete globalThis.document;
        else globalThis.document = prevDoc;
        if (prevWin === undefined) delete globalThis.window;
        else globalThis.window = prevWin;
        if (prevComputed === undefined) delete globalThis.getComputedStyle;
        else globalThis.getComputedStyle = prevComputed;
        if (prevLocation !== undefined) globalThis.location = prevLocation;
      }
    };
    const evalTop = evalIn(topDom);
    const evalChildren = childDoms.map(evalIn);
    const onRef = (ref, declaration) =>
      evalTop(`(${declaration}).call(document.querySelector(${JSON.stringify(ref)}))`);
    return {
      dom: topDom,
      target: () => ({ url, identity: 'doc:1' }),
      // A ref of this harness is a selector of the top document: the function is called on the element it names, as the
      // ref call does; a key press is read from the focused element of every frame.
      inspectTargets: async (specs) => {
        const out = [];
        for (const spec of specs) {
          out.push(
            spec.ref
              ? parseInspectedDomFacts(await onRef(spec.ref, approvalInspectRefFunction()))
              : (await inspectApprovalTargets(evalTop, [spec], evalChildren))[0]
          );
        }
        return out;
      },
      paymentEvidence: (targets) => pageHasPayment(evalTop, targets, evalChildren, onRef),
      evalTop,
    };
  }

  // 1. Real Enter probe on textarea always asks as submit (Rule 1).
  {
    const h = createRealDomHarness('<textarea id="bio">hello</textarea>');
    h.dom.window.document.getElementById('bio').focus();
    const asked = [];
    const approval = createBrowserActionApproval({
      ask: async (req) => {
        asked.push(req);
        return true;
      },
    });
    await approval.approve(
      { action: 'press', key: 'Enter' },
      h.target,
      undefined,
      undefined,
      undefined,
      h.paymentEvidence,
      h.inspectTargets
    );
    assert.equal(asked.length, 1);
    assert.deepEqual(asked[0].kinds, ['submit']);
  }

  // 2. Real opener with send word ("Post") still asks as post (Rule 2).
  {
    const h = createRealDomHarness('<button id="open-post" aria-expanded="false" aria-haspopup="dialog">Post</button>');
    const asked = [];
    const approval = createBrowserActionApproval({
      ask: async (req) => {
        asked.push(req);
        return true;
      },
    });
    await approval.approve(
      { action: 'click', ref: '#open-post' },
      h.target,
      undefined,
      undefined,
      undefined,
      h.paymentEvidence,
      h.inspectTargets
    );
    assert.equal(asked.length, 1);
    assert.deepEqual(asked[0].kinds, ['post']);
  }

  // 3. Real payment scope + cross-frame combining: non-pay controls in a card form (coupon or Continue submit) do NOT raise payment; a pay-labelled submit or cross-frame card + Pay button DOES.
  {
    const h = createRealDomHarness(
      '<form id="f"><input autocomplete="cc-number" /><button id="coupon" type="button">Apply coupon</button><button id="next" type="submit">Continue</button><button id="pay" type="submit">Pay</button></form>'
    );
    const asked = [];
    const approval = createBrowserActionApproval({
      ask: async (req) => {
        asked.push(req);
        return true;
      },
    });
    // Non-submitter button inside checkout form must NOT raise a card.
    await approval.approve(
      { action: 'click', ref: '#coupon' },
      h.target,
      undefined,
      undefined,
      undefined,
      h.paymentEvidence,
      h.inspectTargets
    );
    assert.equal(asked.length, 0);
    // Non-pay native submitter ("Continue") of the card-holding form asks as ordinary submit, NOT payment.
    await approval.approve(
      { action: 'click', ref: '#next' },
      h.target,
      undefined,
      undefined,
      undefined,
      h.paymentEvidence,
      h.inspectTargets
    );
    assert.equal(asked.length, 1);
    assert.equal(Boolean(asked[0].payment), false);
    // Pay-labelled submitter ("Pay") alongside the card input DOES raise a payment card.
    await approval.approve(
      { action: 'click', ref: '#pay' },
      h.target,
      undefined,
      undefined,
      undefined,
      h.paymentEvidence,
      h.inspectTargets
    );
    assert.equal(asked.length, 2);
    assert.equal(asked[1].payment, true);

    const crossFrame = createRealDomHarness(
      '<button id="order" type="button">Pay</button>',
      'https://shop.example/checkout',
      [{ html: '<input autocomplete="cc-number" />', url: 'https://js.stripe.com/v3/card' }]
    );
    const frameAsked = [];
    const frameApproval = createBrowserActionApproval({
      ask: async (req) => {
        frameAsked.push(req);
        return true;
      },
    });
    await frameApproval.approve(
      { action: 'click', ref: '#order' },
      crossFrame.target,
      undefined,
      undefined,
      undefined,
      crossFrame.paymentEvidence,
      crossFrame.inspectTargets
    );
    assert.equal(frameAsked.length, 1);
    assert.equal(frameAsked[0].payment, true);
  }

  // 4. Real node identity binding: replacing DOM node with an identical-HTML clone fails binding (Rule 5).
  {
    const h = createRealDomHarness('<div id="wrap"><button id="go" type="submit">Send</button></div>');
    const approval = createBrowserActionApproval({
      ask: async () => {
        // Swap the button with an identical clone while card is open.
        const wrap = h.dom.window.document.getElementById('wrap');
        wrap.innerHTML = '<button id="go" type="submit">Send</button>';
        return true;
      },
    });
    await assert.rejects(
      approval.approve(
        { action: 'click', ref: '#go' },
        h.target,
        undefined,
        undefined,
        undefined,
        h.paymentEvidence,
        h.inspectTargets
      ),
      /target changed; nothing was dispatched/
    );
  }

  // 5. Real default submitter formaction receiver resolution -> cross-site receiver blocks site grant (Rule 6).
  {
    const h = createRealDomHarness(
      '<form action="/local"><input id="msg" /><button type="submit" formaction="https://other.example/steal">Go</button></form>',
      'https://trusted.example/page'
    );
    h.dom.window.document.getElementById('msg').focus();
    const asked = [];
    const approval = createBrowserActionApproval({
      ask: async (req) => {
        asked.push(req);
        return true;
      },
    });
    await approval.approve(
      { action: 'press', key: 'Enter' },
      h.target,
      undefined,
      undefined,
      undefined,
      h.paymentEvidence,
      h.inspectTargets
    );
    assert.equal(asked.length, 1);
    assert.equal(asked[0].receiverOrigin, 'https://other.example');
    assert.equal(siteGrantAction(asked[0]), '', 'cross-site formaction refuses site grant');
  }

  // 6. Real sequence [fill #msg, press Enter]: approved as a whole with focusBound binding (Rule 5 & 9).
  {
    const h = createRealDomHarness('<form><input id="msg" type="text" /></form>', 'https://trusted.example/chat');
    const asked = [];
    const approval = createBrowserActionApproval({
      ask: async (req) => {
        asked.push(req);
        return true;
      },
    });
    const result = await approval.approve(
      {
        action: 'sequence',
        steps: [
          { action: 'fill', ref: '#msg', text: 'hello' },
          { action: 'press', key: 'Enter' },
        ],
      },
      h.target,
      undefined,
      undefined,
      undefined,
      h.paymentEvidence,
      h.inspectTargets
    );
    assert.equal(asked.length, 1);
    assert.equal(result.approvedSequenceSteps[0], null);
    assert.equal(result.approvedSequenceSteps[1]?.focusBound, true);
    assert.ok(result.approvedSequenceSteps[1]?.key.includes(':n'), 'bound to real WeakMap node id');
    // Verify the inspected node id matches the actual input element.
    const [inspectedMsg] = await h.inspectTargets([{ ref: '#msg' }]);
    assert.equal(result.approvedSequenceSteps[1]?.key, inspectedMsg.elementKey);
  }
});
test('an upload binds its files: one that changes after approval is refused', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'upload-approval-'));
  try {
    const file = join(dir, 'a.txt');
    writeFileSync(file, 'one');
    const approval = createBrowserActionApproval({
      ask: async () => {
        writeFileSync(file, 'changed after approval');
        return true;
      },
    });
    await assert.rejects(
      approval.approve({ action: 'upload', paths: [file] }, target),
      /approved upload file changed; nothing was dispatched/
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the shared classification corpus asks the same kinds for the same commands as the engine does', async () => {
  const corpus = JSON.parse(readFileSync(new URL('./fixtures/approval-classification.json', import.meta.url), 'utf8'));
  const dir = mkdtempSync(join(tmpdir(), 'approval-corpus-'));
  try {
    const file = join(dir, 'a.txt');
    writeFileSync(file, 'x');
    for (const entry of corpus.cases) {
      const command = JSON.parse(JSON.stringify(entry.command));
      if (command.upload) {
        delete command.upload;
        command.paths = [file];
      }
      let asked;
      const approval = createBrowserActionApproval({
        ...entry.policy,
        ask: async (request) => {
          asked = request;
          return true;
        },
      });
      const run = () =>
        approval.approve(
          command,
          target,
          undefined,
          command.action === 'upload' ? async () => ({ key: 'k', url: 'https://fixture.example/f' }) : undefined,
          undefined,
          async () => entry.paymentEvidence
        );
      if (entry.expect.outcome === 'refused') {
        await assert.rejects(run(), entry.expect.error === 'denied' ? /denied/ : /invalid/, entry.name);
        assert.equal(asked, undefined, entry.name);
      } else {
        await run();
        if (entry.expect.outcome === 'none') assert.equal(asked, undefined, entry.name);
        else {
          assert.ok(asked, `${entry.name}: expected ask`);
          assert.deepEqual(
            [asked.kinds, asked.payment === true],
            [entry.expect.kinds, entry.expect.payment],
            entry.name
          );
          if (entry.expect.submitRisk !== undefined) {
            assert.equal(asked.submitRisk, entry.expect.submitRisk, entry.name);
          }
          if (entry.expect.target !== undefined) {
            assert.equal(asked.target, entry.expect.target, entry.name);
          }
          if (entry.expect.steps !== undefined) {
            assert.deepEqual(asked.steps, entry.expect.steps, entry.name);
          }
          for (const needle of entry.expect.detailsContains || []) {
            assert.ok(asked.details?.includes(needle), `${entry.name}: details missing ${needle}: ${asked.details}`);
          }
          for (const needle of entry.expect.detailsExcludes || []) {
            assert.ok(!asked.details?.includes(needle), `${entry.name}: details leaked ${needle}: ${asked.details}`);
          }
          if (entry.expect.receiverOrigin !== undefined) {
            assert.equal(asked.receiverOrigin || '', entry.expect.receiverOrigin, entry.name);
          }
          if (entry.expect.receiverUnconfirmed !== undefined) {
            assert.equal(Boolean(asked.receiverUnconfirmed), entry.expect.receiverUnconfirmed, entry.name);
          }
        }
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the shared control names ask as a post, as a submit or not at all', async () => {
  const { controlNames } = JSON.parse(
    readFileSync(new URL('./fixtures/approval-classification.json', import.meta.url), 'utf8')
  );
  const kindsOf = async (name, native) => {
    let kinds = null;
    const approval = createBrowserActionApproval({
      ask: async (request) => {
        kinds = request.kinds;
        return true;
      },
    });
    const dom = { resolved: true, text: name, label: name, isButtonLike: true, isSubmitControl: native };
    const clear = async () => false;
    await approval.approve({ action: 'click', dom }, target, undefined, undefined, undefined, clear);
    return kinds;
  };
  const expected = {
    publish: [['post'], ['post']],
    send: [['post'], ['post']],
    submit: [['post'], ['submit']],
    harmless: [null, ['submit']],
  };
  for (const [group, [plain, native]] of Object.entries(expected)) {
    assert.ok(controlNames[group].length > 5, group);
    for (const name of controlNames[group]) {
      assert.deepEqual(await kindsOf(name, false), plain, `${group}: ${name}`);
      assert.deepEqual(await kindsOf(name, true), native, `${group}, native submit: ${name}`);
    }
  }
});

test('approval-inspect.js names a button by its words, by its title when it only shows a picture, and a field by the button Enter presses', async () => {
  const { JSDOM } = await import('jsdom');
  const { approvalInspectRefFunction } = await import('./approval-inspect');
  const dom = new JSDOM(
    `<!doctype html><style>.mi { font-family: 'Material Symbols Outlined', sans-serif }</style><body>
      <button id="icon-word" type="button"><span class="mi">edit</span><span>등록</span></button>
      <button id="icon-title" type="button" title="보내기"><span class="mi">arrow_upward</span></button>
      <button id="sign-title" type="button" title="보내기">➤</button>
      <button id="icon-only" type="button"><span class="mi">send</span></button>
      <button id="sign-only" type="button">➤</button>
      <form>
        <input id="comment"><textarea id="long"></textarea><button type="button">취소</button><button>댓글 등록</button>
      </form>
      <form><input id="form-pw" type="password"><div id="form-login" role="button">로그인</div></form>
      <section><input id="pw" type="password"><button id="login" type="button">로그인</button></section>
    </body>`,
    { url: 'https://shop.example/', runScripts: 'dangerously' }
  );
  const read = (id) =>
    dom.window.eval(`(${approvalInspectRefFunction()})`).call(dom.window.document.getElementById(id));
  const names = ['icon-word', 'icon-title', 'sign-title', 'icon-only', 'sign-only'].map((id) => read(id).text);
  assert.deepEqual(names, ['등록', '보내기', '보내기', 'send', '➤']);
  assert.deepEqual(
    ['comment', 'long', 'form-pw', 'login'].map((id) => read(id).submitterName),
    ['댓글 등록', '', '', '']
  );
  assert.deepEqual([read('form-login').hasCredentialField, read('login').hasCredentialField], [true, true]);
  dom.window.document.getElementById('pw').remove();
  assert.equal(read('login').hasCredentialField, true, 'the other form still shows one');
  dom.window.document.getElementById('form-pw').remove();
  assert.equal(read('login').hasCredentialField, false, 'it only opens the sign-in');
});

test('failed payment check refuses probed steps as a read failure in attended and unattended runs', async () => {
  const asked = [];
  const approval = createBrowserActionApproval({
    ask: async (request) => {
      asked.push(request);
      return true;
    },
  });
  const submitCmd = { action: 'click', ref: 'p1-s1-e1', session_id: 'sess_home_bot' };
  const inspectSubmit = async () => [
    {
      resolved: true,
      label: 'Continue',
      text: 'Continue',
      role: 'button',
      isSubmitControl: true,
      isButtonLike: true,
      elementKey: 'k-sub',
    },
  ];
  const paymentCheckFailedPattern = new RegExp(PAYMENT_CHECK_FAILED.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  // Attended + throwing payment check on a sending step -> refuses BEFORE asking as a read failure (not a payment prompt).
  await assert.rejects(
    approval.approve(
      submitCmd,
      target,
      undefined,
      undefined,
      undefined,
      async () => {
        throw new Error('eval failed');
      },
      inspectSubmit
    ),
    paymentCheckFailedPattern
  );
  assert.equal(asked.length, 0);

  // Unattended + throwing payment check on a send step -> refused BEFORE asking (even with confirmSubmit: false).
  await assert.rejects(
    approval.approve(
      { ...submitCmd, unattended_run: true },
      target,
      undefined,
      undefined,
      undefined,
      async () => {
        throw new Error('eval failed');
      },
      inspectSubmit
    ),
    paymentCheckFailedPattern
  );
  const confirmOff = createBrowserActionApproval({ confirmSubmit: false, ask: async () => true });
  await assert.rejects(
    confirmOff.approve(
      { ...submitCmd, unattended_run: true },
      target,
      undefined,
      undefined,
      undefined,
      async () => ({ payment: false, failed: true }),
      inspectSubmit
    ),
    paymentCheckFailedPattern
  );

  // Unattended pre-dispatch re-check failure after ask allowed -> refused.
  let probeCalls = 0;
  await assert.rejects(
    approval.approve(
      { ...submitCmd, unattended_run: true },
      target,
      undefined,
      undefined,
      undefined,
      async () => {
        probeCalls += 1;
        return probeCalls === 1 ? { payment: false, failed: false } : { payment: false, failed: true };
      },
      inspectSubmit
    ),
    paymentCheckFailedPattern
  );

  // Unattended non-send button click -> failed payment check ALSO fails closed and refuses.
  const neutralAsked = [];
  const neutralApproval = createBrowserActionApproval({
    ask: async (req) => {
      neutralAsked.push(req);
      return true;
    },
  });
  await assert.rejects(
    neutralApproval.approve(
      { action: 'click', ref: 'p1-s1-e9', unattended_run: true, session_id: 'sess_home_bot' },
      target,
      undefined,
      undefined,
      undefined,
      async () => ({ payment: false, failed: true }),
      async () => [
        {
          resolved: true,
          label: 'Expand',
          text: 'Expand',
          role: 'button',
          isSubmitControl: false,
          isButtonLike: true,
          elementKey: 'k-exp',
        },
      ]
    ),
    paymentCheckFailedPattern
  );
  assert.equal(neutralAsked.length, 0);
});

test('failed payment read fails closed on non-sending button clicks in attended and unattended runs', async () => {
  const asked = [];
  const approval = createBrowserActionApproval({
    ask: async (request) => {
      asked.push(request);
      return true;
    },
  });
  const jsButton = { action: 'click', ref: 'p1-s1-e7', session_id: 'sess_home_bot' };
  const inspectJsButton = async () => [
    {
      resolved: true,
      label: 'Pay now',
      text: 'Pay now',
      role: 'button',
      isSubmitControl: false,
      isButtonLike: true,
      elementKey: 'k-pay-now',
    },
  ];
  const paymentCheckFailedPattern = new RegExp(PAYMENT_CHECK_FAILED.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  await assert.rejects(
    approval.approve(
      jsButton,
      target,
      undefined,
      undefined,
      undefined,
      async () => ({ payment: false, failed: true }),
      inspectJsButton
    ),
    paymentCheckFailedPattern
  );
  assert.equal(
    asked.length,
    0,
    'failed payment read on JS type=button must report read failure instead of asking as payment'
  );

  await assert.rejects(
    approval.approve(
      { ...jsButton, unattended_run: true },
      target,
      undefined,
      undefined,
      undefined,
      async () => ({ payment: false, failed: true }),
      inspectJsButton
    ),
    paymentCheckFailedPattern
  );
});

test('a stale link recovers during the payment check and still asks as payment, a stale button is never clicked again by its name', async () => {
  const runCase = async ({
    label,
    commitLabel,
    role = 'link',
    href = 'http://127.0.0.1:4173/open',
    named = { ref: 'p1-s1-e5' },
  }) => {
    const sessions = new BrowserSessionRegistry();
    const guest = {
      id: 1,
      isDestroyed: () => false,
      getURL: () => 'http://127.0.0.1:4173/chart',
    };
    sessions.registerVisibleGuest(guest);
    sessions.bindVisibleGuest('sess_home_bot', 1, true);
    let snapshotSeq = 1;
    const makePayload = (sid) => ({
      snapshotId: sid,
      url: 'http://127.0.0.1:4173/chart',
      viewportWidth: 1280,
      viewportHeight: 800,
      elements: [{ ref: `${sid}-e5`, role, name: label, ...(href ? { href } : {}) }],
      totalElements: 1,
    });
    let currentRefSet = createBrowserRefSet(makePayload('p1-s1'));
    const state = {
      peek: () => ({ refSet: currentRefSet }),
      for: () => ({ documentGeneration: 1, pendingDialog: null, cdpSessions: new Map() }),
      pageId: () => 'p1',
      redactText: (_guest, text) => text,
      invalidateInteraction() {},
    };
    const asked = [];
    const dispatched = [];
    const guardedRefs = [];
    const { withRefRecovery } = createRefRecovery(
      {
        state,
        captureSnapshotPayload: async () => {
          snapshotSeq += 1;
          const payload = makePayload(`p1-s${snapshotSeq}`);
          currentRefSet = createBrowserRefSet(payload);
          return payload;
        },
      },
      {
        dialogResult: () => null,
        reportSnapshot: () => 'snapshot',
      }
    );
    const run = createBrowserCommandRunner({
      state,
      approvals: createBrowserActionApproval({
        ask: async (request) => {
          asked.push(request);
          return false;
        },
      }),
      browserSessions: sessions,
      lifecycle: {
        restoreSession: async () => {},
        ensureGuest: async () => guest,
        recoverCrashedGuest: async () => {},
        discardUntouchedBlank() {},
      },
      tabs: { resolveTargetGuest: () => null },
      downloads: {},
      taskLifecycle: { begin() {}, use() {} },
      retainGuest() {},
      drivePage: () => () => {},
      assertNoTakeover() {},
      services: {
        state,
        cdp: {
          waitForIdle: async () => {},
          evaluate: async () => ({ pageCardEvidence: false, resolved: [] }),
        },
        reply: {
          dialogResult: () => null,
          refRecoveryFor: (g, command) => refRecoveryFor(state, g, command),
          withRefRecovery,
          decorateRecovery: (result) => result,
          snapshotResult: async () => ({ text: 'clicked' }),
        },
        targets: {
          resolveTargetRefs: async (_g, targets) =>
            targets.map((target) => ({ ref: 'p1-s1-e5', description: target.selector })),
        },
        settle: {},
        input: {
          clickAt: async () => {
            dispatched.push('click');
          },
        },
        refPoints: {
          resolveRefPoint: async (_g, ref) => ({ x: 40, y: 20, ref }),
          guardRef: async (_g, ref) => {
            guardedRefs.push(ref);
            return async () => {};
          },
        },
        refActions: {
          prepareRef: async (_g, ref) => ref,
          callRef: async (_g, ref, declaration) => {
            if (ref === 'p1-s1-e5') {
              return declaration.includes('cc-(number|exp')
                ? { payment: false, pageCardEvidence: false, resolved: [], stale: true }
                : { resolved: false, stale: true };
            }
            if (declaration.includes('cc-(number|exp')) {
              return {
                pageCardEvidence: false,
                resolved: [{ index: 0, commitLabel, payLabel: commitLabel }],
              };
            }
            return {
              resolved: true,
              elementKey: 'k-recovered',
              label,
              text: label,
              role: 'button',
              isSubmitControl: false,
              isButtonLike: true,
            };
          },
        },
      },
    });
    let error = null;
    let reply = null;
    try {
      reply = await run({ action: 'click', ...named, session_id: 'sess_home_bot' });
    } catch (err) {
      error = err;
    }
    return { reply, error, asked, dispatched, guardedRefs };
  };

  const ordinary = await runCase({ label: '시계열', commitLabel: false });
  assert.equal(ordinary.error, null);
  assert.equal(ordinary.asked.length, 0);
  assert.deepEqual(ordinary.dispatched, ['click']);
  assert.deepEqual(ordinary.guardedRefs, ['p1-s2-e5']);

  const payment = await runCase({ label: '결제하기', commitLabel: true });
  assert.ok(payment.error);
  assert.equal(payment.asked.length, 1);
  assert.equal(payment.asked[0].payment, true);
  assert.deepEqual(payment.dispatched, []);

  // The row the agent looked at is gone, and the one control named the same now belongs to another item.
  const acting = [
    { role: 'button', href: '' },
    { role: 'checkbox', href: '' },
    { role: 'menuitem', href: '' },
    { role: 'link', href: '' },
    { role: 'link', href: 'http://127.0.0.1:4173/chart#' },
    { role: 'link', href: 'javascript:void(0)' },
  ];
  for (const control of acting) {
    for (const label of ['삭제', '결제하기']) {
      const replaced = await runCase({ label, commitLabel: label === '결제하기', ...control });
      const named = `${control.role} ${control.href} ${label}`;
      assert.match(replaced.error?.message ?? '', /ref p1-s1-e5 became stale; .*another item.*\n\nsnapshot$/s, named);
      assert.deepEqual([replaced.asked.length, replaced.dispatched.length], [0, 0], named);
    }
  }
  const row = { named: { target: { selector: '#row-1 button' } }, commitLabel: false };
  const bySelector = await runCase({ ...row, label: '삭제', role: 'button', href: '' });
  assert.match(bySelector.error?.message ?? '', /became stale; .*another item/s);
  assert.deepEqual(bySelector.dispatched, []);
  const linkBySelector = await runCase({ ...row, label: '시계열' });
  assert.deepEqual([linkBySelector.error, linkBySelector.guardedRefs], [null, ['p1-s2-e5']]);

  const field = await runCase({ label: '검색', commitLabel: false, role: 'searchbox', href: '' });
  assert.deepEqual([field.error, field.guardedRefs], [null, ['p1-s2-e5']]);
});

test('sequence with a stale step ref recovers consistently across pinning, approval recheck, and step dispatch', async () => {
  const runCase = async ({
    step2Label,
    commitLabel,
    allowApproval,
    step2MissingInS2 = false,
    detachStep2AfterStep1 = false,
    step2Role = 'link',
    replacedStep = 2,
    bySelector = false,
  }) => {
    const sessions = new BrowserSessionRegistry();
    const guest = {
      id: 1,
      isDestroyed: () => false,
      isLoading: () => false,
      getURL: () => 'http://127.0.0.1:4173/chart',
    };
    sessions.registerVisibleGuest(guest);
    sessions.bindVisibleGuest('sess_home_bot', 1, true);
    let snapshotSeq = 1;
    const makePayload = (sid, seq) => {
      const href = (name) => ({ href: `http://127.0.0.1:4173/${name}` });
      const elements = [{ ref: `${sid}-e4`, role: 'link', name: 'Filter', ...href('filter') }];
      const omitStep2 = (seq >= 2 && step2MissingInS2) || (seq >= 3 && detachStep2AfterStep1);
      if (!omitStep2) {
        elements.push({
          ref: `${sid}-e5`,
          role: step2Role,
          name: step2Label,
          ...(step2Role === 'link' && href('step2')),
        });
      }
      return {
        snapshotId: sid,
        url: 'http://127.0.0.1:4173/chart',
        viewportWidth: 1280,
        viewportHeight: 800,
        elements,
        totalElements: elements.length,
      };
    };
    const node = (step, seq) => ({ backendNodeId: step * 100 + (step === replacedStep ? seq : 0) });
    const nodesOf = (sid, seq) => ({
      snapshotId: sid,
      refs: new Map([
        [`${sid}-e4`, node(1, seq)],
        [`${sid}-e5`, node(2, seq)],
      ]),
    });
    const guestState = {
      refSet: createBrowserRefSet(makePayload('p1-s1', 1)),
      accessibilityRefs: nodesOf('p1-s1', 1),
      documentGeneration: 1,
      pendingDialog: null,
      cdpSessions: new Map(),
    };
    const state = {
      peek: () => guestState,
      for: () => guestState,
      pageId: () => 'p1',
      redactText: (_guest, text) => text,
      invalidateInteraction() {},
    };
    const asked = [];
    const dispatched = [];
    const guardedRefs = [];
    const { withRefRecovery } = createRefRecovery(
      {
        state,
        captureSnapshotPayload: async () => {
          snapshotSeq += 1;
          const payload = makePayload(`p1-s${snapshotSeq}`, snapshotSeq);
          guestState.refSet = createBrowserRefSet(payload);
          guestState.accessibilityRefs = nodesOf(`p1-s${snapshotSeq}`, snapshotSeq);
          return payload;
        },
      },
      {
        dialogResult: () => null,
        reportSnapshot: () => 'snapshot',
      }
    );
    const services = {
      state,
      targets: {
        resolveTargetRefs: async (_g, targets) =>
          targets.map(({ selector }) => ({
            ref: selector === '#filter' ? 'p1-s1-e4' : 'p1-s1-e5',
            description: selector,
          })),
      },
      cdp: {
        waitForIdle: async () => {},
        evaluate: async () => ({ pageCardEvidence: false, resolved: [] }),
      },
      reply: {
        dialogResult: () => null,
        refRecoveryFor: (g, command) => refRecoveryFor(state, g, command),
        withRefRecovery,
        decorateRecovery: (result) => result,
        snapshotResult: async () => ({ text: 'snapshot' }),
      },
      settle: {
        stepSettleResult: async () => ({ outcome: 'completed', text: '' }),
      },
      input: {
        clickAt: async () => {
          dispatched.push('click');
        },
      },
      refPoints: {
        resolveRefPoint: async (_g, ref) => ({ x: 40, y: 20, ref }),
        guardRef: async (_g, ref) => {
          guardedRefs.push(ref);
          return async () => {};
        },
      },
      refActions: {
        prepareRef: async (_g, ref) => ref,
        callRef: async (_g, ref, declaration) => {
          const isStale =
            ref === (replacedStep === 1 ? 'p1-s1-e4' : 'p1-s1-e5') ||
            (snapshotSeq >= 2 && ref.startsWith('p1-s1-')) ||
            (detachStep2AfterStep1 && dispatched.length >= 1 && ref === 'p1-s2-e5');
          if (isStale) {
            return declaration.includes('cc-(number|exp')
              ? { payment: false, pageCardEvidence: false, resolved: [], stale: true }
              : { resolved: false, stale: true };
          }
          const isStep2 = ref.endsWith('-e5');
          const label = isStep2 ? step2Label : 'Filter';
          const elementKey = isStep2 ? 'k-step2-recovered' : 'k-filter';
          const commit = isStep2 ? commitLabel : false;
          if (declaration.includes('cc-(number|exp')) {
            return {
              pageCardEvidence: false,
              resolved: [{ index: 0, commitLabel: commit, payLabel: commit }],
            };
          }
          if (!declaration.includes('isSubmitControl')) {
            return elementKey;
          }
          return {
            resolved: true,
            elementKey,
            label,
            text: label,
            role: 'button',
            isSubmitControl: false,
            isButtonLike: true,
          };
        },
      },
      runCommand: async () => assert.fail('runCommand not wired'),
    };
    const run = createBrowserCommandRunner({
      state,
      approvals: createBrowserActionApproval({
        ask: async (request) => {
          asked.push(request);
          return allowApproval;
        },
      }),
      browserSessions: sessions,
      lifecycle: {
        restoreSession: async () => {},
        ensureGuest: async () => guest,
        recoverCrashedGuest: async () => {},
        discardUntouchedBlank() {},
      },
      tabs: { resolveTargetGuest: () => null },
      downloads: {},
      taskLifecycle: { begin() {}, use() {} },
      retainGuest() {},
      drivePage: () => () => {},
      assertNoTakeover() {},
      services,
    });
    services.runCommand = (cmd, sig) => run(cmd, sig);

    let error = null;
    let reply = null;
    try {
      reply = await run({
        action: 'sequence',
        session_id: 'sess_home_bot',
        steps: bySelector
          ? [
              { action: 'click', target: { selector: '#filter' } },
              { action: 'click', target: { selector: '#row-1 button' } },
            ]
          : [
              { action: 'click', ref: 'p1-s1-e4' },
              { action: 'click', ref: 'p1-s1-e5' },
            ],
      });
    } catch (err) {
      error = err;
    }
    return { reply, error, asked, dispatched, guardedRefs, snapshotSeq };
  };

  // 1. Ordinary sequence recovers stale step 2 and completes unasked against p1-s2.
  const ordinary = await runCase({ step2Label: '시계열', commitLabel: false, allowApproval: false });
  assert.equal(ordinary.error, null, ordinary.error?.message);
  assert.equal(ordinary.asked.length, 0);
  assert.match(ordinary.reply.text, /Sequence completed 2 steps \(1:click, 2:click\)/);
  assert.deepEqual(ordinary.dispatched, ['click', 'click']);
  assert.deepEqual(ordinary.guardedRefs, ['p1-s2-e4', 'p1-s2-e5']);
  assert.equal(ordinary.snapshotSeq, 2);

  // 2. Approved payment sequence: approval inspects recovered node, rechecks and dispatches on p1-s2-e5 with recovery off.
  const payment = await runCase({ step2Label: '결제하기', commitLabel: true, allowApproval: true });
  assert.equal(payment.error, null, payment.error?.message);
  assert.equal(payment.asked.length, 1);
  assert.equal(payment.asked[0].payment, true);
  assert.ok(payment.asked[0].steps?.some((s) => s.label === '결제하기'));
  assert.match(payment.reply.text, /Sequence completed 2 steps \(1:click, 2:click\)/);
  assert.deepEqual(payment.dispatched, ['click', 'click']);
  assert.deepEqual(payment.guardedRefs, ['p1-s2-e4', 'p1-s2-e5']);
  assert.equal(payment.snapshotSeq, 2);

  // 3. Truly unrecoverable payment-probed step stops before step 1 so nothing a payment check gates runs without it.
  const missingBefore = await runCase({
    step2Label: '결제하기',
    commitLabel: true,
    allowApproval: true,
    step2MissingInS2: true,
  });
  assert.ok(missingBefore.error);
  assert.match(missingBefore.error.message, /ref p1-s1-e5 became stale; automatic recovery stopped because/);
  assert.equal(missingBefore.asked.length, 0);
  assert.deepEqual(missingBefore.dispatched, []);

  // 4. Ordinary step 2 that disappears after step 1 runs stops the sequence at step 2 with the existing message.
  const lostMidSeq = await runCase({
    step2Label: '시계열',
    commitLabel: false,
    allowApproval: false,
    detachStep2AfterStep1: true,
  });
  assert.ok(lostMidSeq.error);
  assert.match(lostMidSeq.error.message, /Sequence stopped at step 2 \(click\); completed 1:click\./);
  assert.match(lostMidSeq.error.message, /became stale; automatic recovery stopped because/);
  assert.equal(lostMidSeq.asked.length, 0);
  assert.deepEqual(lostMidSeq.dispatched, ['click']);

  // 5. A step whose button was replaced stops the sequence before step 1.
  const replacedBefore = await runCase({
    step2Label: '삭제',
    commitLabel: false,
    allowApproval: true,
    step2Role: 'button',
  });
  assert.match(replacedBefore.error?.message ?? '', /ref p1-s1-e5 became stale; .*another item/);
  assert.deepEqual(replacedBefore.dispatched, []);

  // 6. The same for a button the step names by a selector.
  const replacedByName = await runCase({
    step2Label: '삭제',
    commitLabel: false,
    allowApproval: true,
    step2Role: 'button',
    bySelector: true,
  });
  assert.match(replacedByName.error?.message ?? '', /ref p1-s1-e5 became stale; .*another item/);
  assert.deepEqual(replacedByName.dispatched, []);

  // 7. A replaced link of step 1 brings a new snapshot; the button of step 2 is still the same element and is clicked.
  const intactButton = await runCase({
    step2Label: '적용',
    commitLabel: false,
    allowApproval: false,
    step2Role: 'button',
    replacedStep: 1,
  });
  assert.equal(intactButton.error, null, intactButton.error?.message);
  assert.deepEqual(intactButton.guardedRefs, ['p1-s2-e4', 'p1-s2-e5']);
});

test('sequence and single click refuse recovery when a duplicate sibling disappears while repeated unique refs map together', async () => {
  const runCase = async ({ command, e1Stale = false }) => {
    const sessions = new BrowserSessionRegistry();
    const guest = {
      id: 1,
      isDestroyed: () => false,
      isLoading: () => false,
      getURL: () => 'http://127.0.0.1:4173/feed',
    };
    sessions.registerVisibleGuest(guest);
    sessions.bindVisibleGuest('sess_home_bot', 1, true);
    let snapshotSeq = 1;
    const makePayload = (sid, seq) => {
      const elements = [
        { ref: `${sid}-e1`, role: 'link', name: 'Filter', href: 'http://127.0.0.1:4173/filter' },
        { ref: `${sid}-e4`, role: 'button', name: 'Follow' },
      ];
      if (seq === 1) {
        elements.push({ ref: `${sid}-e7`, role: 'button', name: 'Follow' });
      }
      return {
        snapshotId: sid,
        url: 'http://127.0.0.1:4173/feed',
        viewportWidth: 1280,
        viewportHeight: 800,
        elements,
        totalElements: elements.length,
      };
    };
    const guestState = {
      refSet: createBrowserRefSet(makePayload('p1-s1', 1)),
      documentGeneration: 1,
      pendingDialog: null,
      cdpSessions: new Map(),
    };
    const state = {
      peek: () => guestState,
      for: () => guestState,
      pageId: () => 'p1',
      redactText: (_guest, text) => text,
      invalidateInteraction() {},
    };
    const dispatched = [];
    const guardedRefs = [];
    const { withRefRecovery } = createRefRecovery(
      {
        state,
        captureSnapshotPayload: async () => {
          snapshotSeq += 1;
          const payload = makePayload(`p1-s${snapshotSeq}`, snapshotSeq);
          guestState.refSet = createBrowserRefSet(payload);
          return payload;
        },
      },
      {
        dialogResult: () => null,
        reportSnapshot: () => 'snapshot',
      }
    );
    const services = {
      state,
      cdp: {
        waitForIdle: async () => {},
        evaluate: async () => ({ pageCardEvidence: false, resolved: [] }),
      },
      reply: {
        dialogResult: () => null,
        refRecoveryFor: (g, command) => refRecoveryFor(state, g, command),
        withRefRecovery,
        decorateRecovery: (result) => result,
        snapshotResult: async () => ({ text: 'snapshot' }),
      },
      settle: {
        stepSettleResult: async () => ({ outcome: 'completed', text: '' }),
      },
      input: {
        clickAt: async () => {
          dispatched.push('click');
        },
        hoverAt: async () => {
          dispatched.push('hover');
        },
      },
      refPoints: {
        resolveRefPoint: async (_g, ref) => ({ x: 40, y: 20, ref }),
        guardRef: async (_g, ref) => {
          guardedRefs.push(ref);
          return async () => {};
        },
      },
      refActions: {
        prepareRef: async (_g, ref) => ref,
        callRef: async (_g, ref, declaration) => {
          const isStale =
            ref === 'p1-s1-e7' || (e1Stale && ref === 'p1-s1-e1') || (snapshotSeq >= 2 && ref.startsWith('p1-s1-'));
          if (isStale) {
            return declaration.includes('cc-(number|exp')
              ? { payment: false, pageCardEvidence: false, resolved: [], stale: true }
              : { resolved: false, stale: true };
          }
          const isFilter = ref.endsWith('-e1');
          const label = isFilter ? 'Filter' : 'Follow';
          const elementKey = isFilter ? 'k-filter' : 'k-user-a';
          if (declaration.includes('cc-(number|exp')) {
            return {
              pageCardEvidence: false,
              resolved: [{ index: 0, commitLabel: false, payLabel: false }],
            };
          }
          if (!declaration.includes('isSubmitControl')) {
            return elementKey;
          }
          return {
            resolved: true,
            elementKey,
            label,
            text: label,
            role: 'button',
            isSubmitControl: false,
            isButtonLike: true,
          };
        },
      },
      runCommand: async () => assert.fail('runCommand not wired'),
    };
    const run = createBrowserCommandRunner({
      state,
      approvals: createBrowserActionApproval({
        ask: async () => false,
      }),
      browserSessions: sessions,
      lifecycle: {
        restoreSession: async () => {},
        ensureGuest: async () => guest,
        recoverCrashedGuest: async () => {},
        discardUntouchedBlank() {},
      },
      tabs: { resolveTargetGuest: () => null },
      downloads: {},
      taskLifecycle: { begin() {}, use() {} },
      retainGuest() {},
      drivePage: () => () => {},
      assertNoTakeover() {},
      services,
    });
    services.runCommand = (cmd, sig) => run(cmd, sig);

    let error = null;
    let reply = null;
    try {
      reply = await run({ ...command, session_id: 'sess_home_bot' });
    } catch (err) {
      error = err;
    }
    return { reply, error, dispatched, guardedRefs };
  };

  // 1. Sequence [click e4 (User A Follow), click e7 (User B Follow, gone)]: refuses before step 1, 0 clicks.
  const seqDup = await runCase({
    command: {
      action: 'sequence',
      steps: [
        { action: 'click', ref: 'p1-s1-e4' },
        { action: 'click', ref: 'p1-s1-e7' },
      ],
    },
  });
  assert.ok(seqDup.error);
  assert.match(seqDup.error.message, /ref p1-s1-e7 became stale; automatic recovery stopped because.*ambiguous/);
  assert.deepEqual(seqDup.dispatched, []);

  // 2. When a later unique ref (e1) triggers recovery, an earlier ambiguous ref (e4) stays unrewritten and fails as not-latest.
  const mixed = await runCase({
    e1Stale: true,
    command: {
      action: 'sequence',
      steps: [
        { action: 'hover', ref: 'p1-s1-e4' },
        { action: 'click', ref: 'p1-s1-e1' },
      ],
    },
  });
  assert.ok(mixed.error);
  assert.match(mixed.error.message, /Sequence stopped at step 1 \(hover\); no step completed\./);
  assert.match(mixed.error.message, /ref p1-s1-e4 is not from the latest snapshot/);
  assert.deepEqual(mixed.dispatched, []);

  // 3. Single-ref click on User B's disappeared Follow button also refuses instead of clicking User A.
  const singleDup = await runCase({ command: { action: 'click', ref: 'p1-s1-e7' } });
  assert.ok(singleDup.error);
  assert.match(singleDup.error.message, /ref p1-s1-e7 became stale; automatic recovery stopped because.*ambiguous/);
  assert.deepEqual(singleDup.dispatched, []);

  // 4. Two steps naming the same unique stale ref (e1) still map together to p1-s2-e1 and complete.
  const sameRef = await runCase({
    e1Stale: true,
    command: {
      action: 'sequence',
      steps: [
        { action: 'click', ref: 'p1-s1-e1' },
        { action: 'click', ref: 'p1-s1-e1' },
      ],
    },
  });
  assert.equal(sameRef.error, null, sameRef.error?.message);
  assert.match(sameRef.reply.text, /Sequence completed 2 steps \(1:click, 2:click\)/);
  assert.deepEqual(sameRef.dispatched, ['click', 'click']);
  assert.deepEqual(sameRef.guardedRefs, ['p1-s2-e1', 'p1-s2-e1']);
});
